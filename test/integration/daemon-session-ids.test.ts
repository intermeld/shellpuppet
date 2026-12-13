import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import { NULL_LOGGER } from '../../src/core/types.js';
import { registerTools } from '../../src/mcp/tools.js';
import { api, interactiveShell, makeTempHome, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';

async function startSession(td: TestDaemon): Promise<string> {
  const response = await api(td.port, td.token, '/sessions', {
    body: { ...interactiveShell(), cwd: td.home, openViewer: false },
  });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return String(response.body.id);
}

it('continues counting across daemon runs and concurrent starts on the same home', async () => {
  const warn = vi.fn();
  let td = await startTestDaemon({ logger: { ...NULL_LOGGER, warn } });
  try {
    expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/both session-sequence/i));
    expect(await startSession(td)).toBe('s1');
    await td.daemon.stop();
    td = await startTestDaemon({ home: td.home });
    expect((await Promise.all([startSession(td), startSession(td)])).sort()).toEqual(['s2', 's3']);
  } finally { await td.stop(); }
}, 180_000);

it.each([
  { record: undefined, name: 's74', audit: 's41', next: 's75' },
  { record: '{', name: 's19', audit: 's82', next: 's83' },
  { record: '5', name: 's12', audit: 's48', next: 's13' },
])('uses the snapshot and consults the audit only without a valid copy (record $record)', async ({ record, name, audit, next }) => {
  const home = makeTempHome();
  if (record !== undefined) writeFileSync(join(home, 'session-sequence.json'), record);
  writeFileSync(join(home, 'previous-sessions.json'), JSON.stringify({ version: 1, sessions: [{ name, resumeId: 's999' }] }));
  writeFileSync(join(home, 'audit.log.1'), JSON.stringify({ session: audit, action: 'start' }) + '\n');
  writeFileSync(join(home, 'audit.log'), JSON.stringify({ session: 's2', action: 'type', meta: { data: 's999' } }) + '\n');
  const td = await startTestDaemon({ home });
  try { expect(await startSession(td)).toBe(next); } finally { await td.stop(); }
}, 120_000);

it('refuses an earlier id on delete and leaves the replacement session running', async () => {
  let td = await startTestDaemon();
  try {
    const old = await startSession(td);
    await td.daemon.stop();
    td = await startTestDaemon({ home: td.home });
    const current = await startSession(td);
    const message = `Session ${old} belonged to an earlier daemon run and has ended.`;
    const result = await api(td.port, td.token, '/sessions/' + old, { method: 'DELETE' });
    expect.soft(result).toEqual({ status: 404, body: { error: message } });
    expect(await api(td.port, td.token, '/sessions/wait?prompt=true&now=true&session=' + old))
      .toEqual({ status: 404, body: { error: message } });
    await expect(promisify(execFile)(process.execPath, [join(repoRoot, 'dist/cli/index.js'), 'kill', old], {
      env: { ...process.env, SHELLPUPPET_HOME: td.home }, windowsHide: true,
    })).rejects.toMatchObject({ stderr: expect.stringContaining(message) as unknown });
    const server = new McpServer({ name: 'test', version: '1' });
    const release = registerTools(server, { home: td.home, autoStart: false });
    const client = new Client({ name: 'test', version: '1' });
    try {
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(b);
      await client.connect(a);
      const reply = await client.callTool({ name: 'terminal_kill', arguments: { session: old } });
      expect(reply).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining(message) as unknown }] });
    } finally { await client.close(); await server.close(); await release(); }
    expect.soft(td.daemon.liveSessions).toBe(1);
    expect((await api(td.port, td.token, '/sessions/s999')).body.error).toBe('No such session: s999');
    await api(td.port, td.token, '/sessions/' + current, { method: 'DELETE' });
    expect((await api(td.port, td.token, '/sessions/' + current)).body.error).toBe('No such session: ' + current);
  } finally { await td.stop(); }
}, 180_000);

it('keeps an issued number if the record is lost before any audit or snapshot', async () => {
  let td = await startTestDaemon();
  try {
    const issued = await startSession(td);
    const record = join(td.home, 'session-sequence.json');
    expect(JSON.parse(readFileSync(record, 'utf8'))).toBe(Number(issued.slice(1)));
    await td.daemon.stop();
    unlinkSync(record);
    td = await startTestDaemon({ home: td.home });
    expect(await startSession(td)).toBe('s2');
  } finally { await td.stop(); }
}, 180_000);

it('identifies a directory in place of an audit rotation and retries after the history is restored', async () => {
  const home = makeTempHome();
  const rotation = join(home, 'audit.log.1');
  mkdirSync(rotation);
  writeFileSync(join(rotation, 'history'), '{"session":"s73"}\n');
  const td = await startTestDaemon({ home });
  try {
    const response = await api(td.port, td.token, '/sessions', { body: { ...interactiveShell(), cwd: home } });
    expect(response.status).toBe(503);
    expect(response.body.error).toMatch(/audit\.log\.1.*ordinary file/i);
    expect(response.body.error).toMatch(/restore.*audit/i);
    expect(td.daemon.liveSessions).toBe(0);
    const preserved = join(home, 'saved-directory');
    renameSync(rotation, preserved);
    renameSync(join(preserved, 'history'), rotation);
    expect(await startSession(td)).toBe('s74');
  } finally { await td.stop(); }
}, 120_000);

it('names the read-only backup and resumes after write access is restored', async () => {
  const td = await startTestDaemon();
  const backup = join(td.home, 'session-sequence.backup.json');
  try {
    expect(await startSession(td)).toBe('s1');
    chmodSync(backup, 0o400);
    let response;
    try {
      response = await api(td.port, td.token, '/sessions', { body: { ...interactiveShell(), cwd: td.home } });
    } finally { chmodSync(backup, 0o600); }
    expect(response.status).toBe(503);
    expect(response.body.error).toMatch(/session-sequence\.backup\.json.*read-only/i);
    expect(response.body.error).toMatch(/restore write access/i);
    expect(td.daemon.liveSessions).toBe(1);
    const next = await startSession(td);
    expect(Number(next.slice(1))).toBeGreaterThan(1);
  } finally { await td.stop(); }
}, 180_000);

it('keeps a lost daemon-owner refusal distinct during recovery and reservation', async () => {
  const home = makeTempHome();
  const primary = join(home, 'session-sequence.json');
  mkdirSync(primary);
  const td = await startTestDaemon({ home });
  const startWithoutOwnership = async () => {
    const held = vi.spyOn(td.daemon['homeOwner']!, 'held').mockReturnValue(false);
    try {
      const result = await api(td.port, td.token, '/sessions', { body: { command: process.execPath, openViewer: false } });
      expect(result).toEqual({ status: 409, body: { error: 'This daemon no longer owns the discovery record.' } });
    } finally { held.mockRestore(); }
  };
  try {
    await startWithoutOwnership();
    expect(td.daemon.liveSessions).toBe(0);
    renameSync(primary, join(home, 'saved-directory'));
    expect(await startSession(td)).toBe('s1');
    await startWithoutOwnership();
    expect(td.daemon.liveSessions).toBe(1);
    expect(JSON.parse(readFileSync(primary, 'utf8'))).toBe(1);
  } finally { await td.stop(); }
}, 120_000);
