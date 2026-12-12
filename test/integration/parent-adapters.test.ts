import { execFile } from 'node:child_process';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createAuditor } from '../../src/daemon/audit.js';
import { maxParentAuditFailuresPerActor } from '../../src/daemon/parentTransfers.js';
import { registerTools } from '../../src/mcp/tools.js';
import { api, eventually, makeTempHome, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';

const home = makeTempHome(), finished = join(home, 'finished');
let td: TestDaemon, first: string, next: string, child: string;
const options = { home, audit: createAuditor(home), messaging: { enabled: true, allow: ['parent-child'] },
  launchProfiles: { profiles: [], problems: [], sessionLaunch: ['outside'] } } satisfies Parameters<typeof startTestDaemon>[0];
const start = async (headers?: Record<string, string>) => {
  const result = await api(td.port, td.token, '/sessions', { headers, body: { command: process.execPath, shell: false, openViewer: false,
    cwd: home, args: ['-e', "setInterval(()=>{if(require('fs').existsSync(process.argv[1]))process.exit(0)},100)", finished] } });
  expect(result.status).toBe(200);
  return String(result.body.id);
};
const identity = (id: string) => ({ SHELLPUPPET_SESSION: id, SHELLPUPPET_DAEMON_INSTANCE: td.daemon['instanceId'],
  SHELLPUPPET_SESSION_TOKEN: td.daemon['manager']['identities'].get(id)!.token });
const proof = (id: string) => ({ 'x-shellpuppet-session': id, 'x-shellpuppet-session-token': identity(id).SHELLPUPPET_SESSION_TOKEN });

type AuditFailure = {
  status: number; error: string; hint: string; requestId: string; instanceId: string; expectedParentRevision: number;
};

// Leave the final slot for an unkeyed adapter call, then restore the real audit before its retry.
async function atAuditLimit<T>(actor: string, session: string, parent: string | undefined, lastAttempt: () => Promise<T>) {
  const route = '/sessions/' + session + (parent === undefined ? '/adopt' : '/reassign');
  const fault = vi.spyOn(td.daemon['audit'], 'recordRequired').mockImplementation(() => { throw new Error('Audit unavailable.'); });
  try {
    for (let i = 1; i < maxParentAuditFailuresPerActor; i++) {
      expect((await api(td.port, td.token, route, { headers: proof(actor), body: { parent } })).status).toBe(503);
    }
    return await lastAttempt();
  } finally { fault.mockRestore(); }
}

const outsideEnv = () => {
  const env = { ...process.env, SHELLPUPPET_HOME: home } as NodeJS.ProcessEnv;
  for (const key of ['SHELLPUPPET_SESSION', 'SHELLPUPPET_SESSION_TOKEN', 'SHELLPUPPET_DAEMON_INSTANCE', 'SHELLPUPPET_CLAIM']) delete env[key];
  return env;
};
const runCli = (env: NodeJS.ProcessEnv, ...args: string[]) => promisify(execFile)(process.execPath,
  [join(repoRoot, 'dist/cli/index.js'), ...args], { env, windowsHide: true, timeout: 60000 });
const connectMcp = async (claim?: string) => {
  const shim = new McpServer({ name: 'test', version: '1' });
  const release = registerTools(shim, { home, autoStart: false, claim });
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await shim.connect(b);
  await client.connect(a);
  return { client, close: async () => { await client.close(); await shim.close(); await release(); } };
};
beforeAll(async () => {
  td = await startTestDaemon(options);
  first = await start(); next = await start(); child = await start();
}, 90000);
afterAll(async () => {
  writeFileSync(finished, '');
  if (td) {
    try { await eventually(() => td.daemon.liveSessions === 0, 30000); } finally { await td.stop(); }
  }
}, 90000);

it('uses both adapters as the verified parent and replays their original observation', async () => {
  const instanceId = td.daemon['instanceId'];
  const cli = (id: string, ...args: string[]) => runCli({ ...outsideEnv(), ...identity(id) }, ...args);
  vi.stubEnv('SHELLPUPPET_CLAIM', undefined);
  for (const [key, value] of Object.entries(identity(first))) vi.stubEnv(key, value);
  const { client, close } = await connectMcp();
  try {
    const accepted = (await cli(first, 'adopt', child, '--json')).stdout;
    const adoptedChild = JSON.parse(accepted) as { requestId: string };
    expect(adoptedChild).toMatchObject({ session: child, parent: first, parentRevision: 2, beforeRevision: 1 });
    expect((await cli(first, 'adopt', child, '--request-id', adoptedChild.requestId, '--instance', instanceId,
      '--expected-parent-revision', '1', '--json')).stdout).toBe(accepted);
    const move = () => client.callTool({ name: 'terminal_reassign', arguments: {
      session: child, parent: next, requestId: 'mcp-move', instanceId, expectedParentRevision: 2,
    } });
    const moved = await move();
    expect(moved.isError).not.toBe(true);
    expect(await move()).toEqual(moved);
    expect((await cli(first, 'list')).stdout.split('\n').find(line => line.startsWith(child + ' '))).toContain('parent:' + next);
    const listed = JSON.stringify((await client.callTool({ name: 'terminal_list', arguments: {} })).content);
    expect(listed).toMatch(new RegExp(child + '  [^\\n]*?parent:' + next));
    const args = ['reassign', child, '--parent', first, '--instance', instanceId, '--expected-parent-revision', '3', '--json'];
    await expect(cli(first, ...args)).rejects.toThrow(/current parent/);
    expect((await cli(next, ...args.filter(arg => arg !== '--json'))).stdout).toContain('revision:3 -> 4');
    const adopted = await client.callTool({ name: 'terminal_adopt', arguments: { session: next } });
    expect(adopted.isError).not.toBe(true);
    expect(td.daemon['manager'].get(next)?.parent).toBe(first);
  } finally { await close(); vi.unstubAllEnvs(); }
}, 120000);

it('refuses an outside CLI caller with only the bearer, including a claimed owner flag', async () => {
  const args = ['reassign', child, '--parent', next];
  const before = td.daemon['manager'].get(child)!.summary();
  const box = td.daemon['mailbox'];
  const mail = () => box.log({ participantId: child }).map(entry => entry.id);
  const priorMail = mail();
  const transferAudit = () => readFileSync(join(home, 'audit.log'), 'utf8').split('\n').filter(line => /"parent-(reassigned|adopted|notice)"/.test(line));
  const priorAudit = transferAudit();
  await expect(runCli(outsideEnv(), ...args, '--owner')).rejects.toThrow(/Usage:|Unknown/i);
  await expect(runCli(outsideEnv(), ...args)).rejects.toThrow(/verified participant|current parent/i);
  expect(td.daemon['manager'].get(child)!.summary()).toMatchObject({ parent: before.parent, parentRevision: before.parentRevision });
  expect(transferAudit()).toEqual(priorAudit);
  expect(mail()).toEqual(priorMail);
}, 90000);

it('refuses incomplete and stale CLI and MCP retries across private daemon replacement', async () => {
  const claim = await api(td.port, td.token, '/messages/claims', { body: { name: 'outside' } });
  expect(claim.status).toBe(201);
  const proof = { 'x-shellpuppet-claim': String(claim.body.claimId), 'x-shellpuppet-claim-secret': String(claim.body.secret) };
  const inherited = proof['x-shellpuppet-claim'] + ':' + proof['x-shellpuppet-claim-secret'];
  const cliChild = await start(proof), mcpChild = await start(proof);
  const originalInstance = td.daemon['instanceId'];
  const cli = (explicit = true) => runCli({ ...outsideEnv(), SHELLPUPPET_CLAIM: inherited }, 'reassign', cliChild, '--parent', first,
    '--request-id', 'outside-cli', ...(explicit ? ['--instance', originalInstance, '--expected-parent-revision', '1'] : []));
  const mcp = (client: Client, explicit = true) => client.callTool({ name: 'terminal_reassign',
    arguments: { session: mcpChild, parent: first, requestId: 'outside-mcp',
      ...(explicit ? { instanceId: originalInstance, expectedParentRevision: 1 } : {}) } });
  for (const key of ['SHELLPUPPET_SESSION', 'SHELLPUPPET_SESSION_TOKEN', 'SHELLPUPPET_DAEMON_INSTANCE']) vi.stubEnv(key, undefined);
  try {
    expect((await cli()).stdout).toContain('revision:1 -> 2');
    const adapter = await connectMcp(inherited);
    try { expect((await mcp(adapter.client)).isError).not.toBe(true); } finally { await adapter.close(); }
    writeFileSync(finished, '');
    await eventually(() => td.daemon.liveSessions === 0, 30000);
    await td.daemon.stop();
    unlinkSync(finished);
    td = await startTestDaemon(options);
    expect(td.daemon['instanceId']).not.toBe(originalInstance);
    expect((await api(td.port, td.token, '/messages/inbox', { headers: proof })).status).toBe(200);
    const replacementParent = await start();
    const replacementChildren = [await start(proof), await start(proof)];
    expect(Number(replacementParent.slice(1))).toBeGreaterThan(Number(mcpChild.slice(1)));
    const before = readFileSync(join(home, 'audit.log'), 'utf8').length;
    const requests: { path: string; expected: string | string[] | undefined }[] = [];
    td.daemon['server'].on('request', req => {
      if (req.url?.includes('parent-observation') || req.url?.endsWith('/reassign')) {
        requests.push({ path: req.url, expected: req.headers['x-shellpuppet-expected-instance'] });
      }
    });
    const replacement = await connectMcp(inherited);
    try {
      await expect(cli(false)).rejects.toThrow(/instance.*revision/i);
      const incomplete = await mcp(replacement.client, false);
      expect(incomplete.isError).toBe(true);
      expect(JSON.stringify(incomplete.content)).toMatch(/instance.*revision/i);
      expect(requests).toEqual([]);
      await expect(cli()).rejects.toThrow(`Session ${cliChild} belonged to an earlier daemon run and has ended.`);
      const reply = await mcp(replacement.client);
      expect(reply.isError).toBe(true);
      expect(JSON.stringify(reply.content)).toContain(`Session ${mcpChild} belonged to an earlier daemon run and has ended.`);
    } finally { await replacement.close(); }
    expect(requests).toEqual([cliChild, mcpChild].map(id => ({ path: '/sessions/' + id + '/reassign', expected: originalInstance })));
    for (const id of replacementChildren) expect(td.daemon['manager'].get(id)).toMatchObject({ parent: claim.body.claimId, parentRevision: 1 });
    expect(readFileSync(join(home, 'audit.log'), 'utf8').slice(before)).not.toMatch(/parent-reassigned|parent-notice/);
    expect(td.daemon['mailbox'].inbox(replacementParent)).toEqual([]);
  } finally { vi.unstubAllEnvs(); }
}, 180000);

it('recovers a CLI adoption at the audit limit with the flags and JSON fields it prints', async () => {
  const actor = await start(), session = await start();
  const cli = (...args: string[]) => runCli({ ...outsideEnv(), ...identity(actor) }, 'adopt', session, ...args);
  const failed = async (...args: string[]) => {
    try { await cli(...args); } catch (error) {
      expect(error).toMatchObject({ code: 1 });
      return error as { stdout: string; stderr: string };
    }
    throw new Error('Expected the CLI to report a failed adoption.');
  };
  const retry = await atAuditLimit(actor, session, undefined, async () => {
    const plain = await failed();
    expect(plain.stderr).toContain('error (503): Could not write the parent change audit record.');
    const hint = plain.stderr.trim().split(/\r?\n/).at(-1)!;
    const prefix = 'Retry the same command with ';
    expect(hint.startsWith(prefix)).toBe(true);
    const flags = hint.slice(prefix.length).split(' ');
    expect(flags).toEqual(['--request-id', expect.stringMatching(/^[\w.-]+$/), '--instance', td.daemon['instanceId'],
      '--expected-parent-revision', '1']);
    const json = await failed(...flags, '--json');
    const result = JSON.parse(json.stdout) as AuditFailure;
    expect(result).toMatchObject({ status: 503, error: 'Could not write the parent change audit record.',
      requestId: flags[1], instanceId: flags[3], expectedParentRevision: 1, hint });
    return result;
  });

  expect((await failed()).stderr).toContain('error (429)');
  expect(td.daemon['manager'].get(session)?.parentRevision).toBe(1);
  const args = ['--request-id', retry.requestId, '--instance', retry.instanceId,
    '--expected-parent-revision', String(retry.expectedParentRevision), '--json'];
  const accepted = (await cli(...args)).stdout;
  expect(JSON.parse(accepted)).toMatchObject({ session, parent: actor, requestId: retry.requestId, beforeRevision: 1, parentRevision: 2 });
  expect((await cli(...args)).stdout).toBe(accepted);
}, 120000);

it('recovers an MCP reassignment at the audit limit with the fields returned by the tool', async () => {
  const actor = await start(), session = await start(proof(actor)), parent = await start();
  const args = { session, parent };
  for (const [key, value] of Object.entries(identity(actor))) vi.stubEnv(key, value);
  vi.stubEnv('SHELLPUPPET_CLAIM', undefined);
  const { client, close } = await connectMcp();
  const move = (retry = {}) => client.callTool({ name: 'terminal_reassign', arguments: { ...args, ...retry } });
  try {
    const failure = await atAuditLimit(actor, session, parent, () => move());
    expect(failure.isError).toBe(true);
    const result = failure.structuredContent as AuditFailure;
    expect(result).toMatchObject({ status: 503, error: 'Could not write the parent change audit record.',
      requestId: expect.stringMatching(/^[\w.-]+$/) as string, instanceId: td.daemon['instanceId'], expectedParentRevision: 1 });
    const { requestId, instanceId, expectedParentRevision } = result;
    const retry = { requestId, instanceId, expectedParentRevision };
    expect(result.hint).toBe('Retry the same tool call with ' + JSON.stringify(retry));
    expect(failure.content).toEqual([{ type: 'text', text: 'error (503): ' + result.error + '\n' + result.hint }]);

    const fresh = await move();
    expect(fresh.isError).toBe(true);
    expect(JSON.stringify(fresh.content)).toMatch(/audit retry limit/i);
    expect(td.daemon['manager'].get(session)).toMatchObject({ parent: actor, parentRevision: 1 });
    const accepted = await move(retry);
    expect(accepted.isError).not.toBe(true);
    expect(td.daemon['manager'].get(session)).toMatchObject({ parent, parentRevision: 2 });
    expect(await move(retry)).toEqual(accepted);
  } finally { await close(); vi.unstubAllEnvs(); }
}, 120000);
