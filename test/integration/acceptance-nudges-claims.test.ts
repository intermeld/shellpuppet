import { mkdirSync, renameSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';
import WebSocket from 'ws';
import { peers, station, type Proof } from './acceptance-nudges.js';
import { repoRoot } from './helpers.js';

const hint = 'Claim the name again, using --replace if it is still held.';
const reclaim = /invalid-claim|claim the name again|--replace/i;
const denied = 'Session launch permission required.';
const parentRefusal = 'A start from an agent needs a live parent session. Supply --parent SESSION or start from inside that session.';
type Station = Awaited<ReturnType<typeof station>>;

async function upgrade(s: Station, headers: Proof) {
  const ws = new WebSocket('ws://127.0.0.1:' + s.port + '/events?token=' + s.token, { headers, handshakeTimeout: 3000 });
  return new Promise<{ status: number; hint?: string | string[] }>((resolve, reject) => {
    ws.once('open', () => { ws.close(); resolve({ status: 101 }); });
    ws.once('unexpected-response', (_request, response) => {
      response.resume();
      const result = { status: response.statusCode!, hint: response.headers['x-shellpuppet-hint'] };
      resolve(result);
      ws.terminate();
    });
    ws.on('error', reject);
  });
}

async function withMcp(s: Station, test: (client: Client) => Promise<void>) {
  const env: Record<string, string> = { SHELLPUPPET_HOME: s.home };
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.toUpperCase().startsWith('SHELLPUPPET_')) env[key] = value;
  }
  const client = new Client({ name: 'acceptance', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [join(repoRoot, 'dist/mcp/index.js')], env, stderr: 'pipe' }));
    await test(client);
  } finally { await client.close(); }
}

it.each([true, false])('7. distinguishes live and invalid proofs on HTTP and events with messaging enabled=%s', async enabled => {
  const s = await station();
  await s.paint();
  const ordinary = await s.claim('ordinary');
  const marked = { ...s.sender, 'x-shellpuppet-inside-session': '1' };
  const invalid = { ...s.sender, 'x-shellpuppet-claim-secret': 'incorrect-synthetic-proof' };
  if (!enabled) await s.revise({ ...peers, enabled: false });
  expect.soft((await s.environment())['messagingEnabled'], 'effective switch').toBe(enabled);
  for (const path of ['/launcher/launch', '/launcher/previous']) {
    const starting = path === '/launcher/launch';
    const call = (headers: Proof) => s.request(path, { headers, body: starting ? { profile: 'unknown' } : undefined });
    for (const headers of [ordinary, marked]) {
      const result = await call(headers);
      const error = starting && headers === marked ? parentRefusal : denied;
      expect.soft(result).toMatchObject({ status: 403, body: { error } });
      expect.soft(JSON.stringify(result.body), path + ' with live proof').not.toMatch(reclaim);
    }
    const valid = await call(s.sender);
    // At normal admission, the granted caller reaches profile/snapshot
    // validation. A refusal while off must still recognise the proof.
    const validationStatus = starting ? 400 : 409;
    expect.soft(enabled ? [validationStatus] : [403, validationStatus]).toContain(valid.status);
    expect.soft(JSON.stringify(valid.body)).not.toMatch(reclaim);
    expect.soft(await call(invalid)).toMatchObject({ status: 403,
      body: { error: starting ? parentRefusal : denied, code: 'invalid-claim', hint } });
  }
  const mismatch = await s.request('/messages/claims/' + ordinary['x-shellpuppet-claim'], {
    method: 'DELETE', headers: s.sender,
  });
  expect.soft(mismatch.status).toBe(403);
  expect.soft(JSON.stringify(mismatch.body), 'release of another name with a live proof').not.toMatch(reclaim);
  expect.soft(await s.request('/messages/inbox', { headers: invalid })).toMatchObject({
    status: 403, body: { code: 'invalid-claim', hint },
  });
  for (const headers of [s.sender, marked, ordinary]) {
    const result = await upgrade(s, headers);
    expect.soft(enabled ? [101] : [101, 403]).toContain(result.status);
    expect.soft(result.hint ?? '').not.toMatch(reclaim);
  }
  expect(await upgrade(s, invalid)).toEqual({ status: 403, hint });
});

it.each([true, false])('7. MCP keeps a live proof after refusal and gives the recovery hint for an invalid proof, enabled=%s',
  async enabled => {
    const s = await station();
    await s.paint();
    await withMcp(s, async client => {
      const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
      expect((await call('session_claim', { name: 'desk', replace: true })).isError).toBeFalsy();
      // Make a second MCP holder genuinely stale before switching off.
      await withMcp(s, async staleClient => {
        expect((await staleClient.callTool({ name: 'session_claim', arguments: { name: 'stale', replace: true } })).isError).toBeFalsy();
        expect((await s.request('/messages/claims', { body: { name: 'stale', replace: true } })).status).toBe(201);
        if (!enabled) await s.revise({ ...peers, enabled: false });
        expect.soft((await s.environment())['messagingEnabled']).toBe(enabled);
        const stale = await staleClient.callTool({ name: 'session_inbox', arguments: {} });
        expect.soft(stale.isError).toBe(true);
        expect.soft(JSON.stringify(stale.content)).toContain(hint);
        const ordinary = await call('session_send', { to: 'recipient', text: 'refused' });
        expect.soft(ordinary.isError).toBe(true);
        expect.soft(JSON.stringify(ordinary.content)).toContain(enabled ? 'not allowed by messaging.allow' : 'Messaging is off.');
        expect.soft(JSON.stringify(ordinary.content)).not.toMatch(reclaim);
        if (!enabled) await s.revise(peers);
        // Confirm it is still the same claim using a launch that requires desk's grant.
        const validation = await call('terminal_start', { profile: 'unknown' });
        expect(validation.isError).toBe(true);
        expect(JSON.stringify(validation.content)).toContain('No such launch profile');
        expect((await call('session_release')).content).toEqual([{ type: 'text', text: 'Claim released.' }]);
      });
    });
  });

it('7. MCP retains its live proof after a temporary release failure and can retry', async () => {
  const s = await station();
  await s.paint();
  await withMcp(s, async client => {
    const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
    expect((await call('session_claim', { name: 'desk' })).isError).toBeFalsy();
    // Make the private launch-claim store temporarily unwritable, including
    // on Windows and under elevated test runners. Assertions use MCP replies.
    const file = join(s.home, 'launcher-claims.json');
    renameSync(file, file + '.saved');
    try {
      mkdirSync(file);
      try {
        const result = await call('session_release');
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).not.toMatch(reclaim);
      } finally { rmdirSync(file); }
    } finally { renameSync(file + '.saved', file); }
    expect((await call('session_release')).content).toEqual([{ type: 'text', text: 'Claim released.' }]);
    expect((await s.request('/messages/claims', { body: { name: 'desk' } })).status).toBe(201);
  });
});
