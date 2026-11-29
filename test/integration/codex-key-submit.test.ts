import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { IPty } from 'node-pty';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { Session } from '../../src/core/session.js';
import { api, eventually, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';

const line = 'x'.repeat(329);
const windowMs = 329 * 3;
const clear = '\x1b[2J\x1b[H';
const idle = clear + '› \x1b[2mAsk Codex to do anything\x1b[0m';
// At 80 columns Codex uses 77 cells per row, with a two-cell indent.
const draft = (body: string) => clear + '› ' + body.match(/.{1,77}/g)!.join('\r\n  ') +
  '\x1b[s\r\n\r\n  ? for shortcuts\x1b[u';
const picker = clear + '? Select a template: (Use arrow keys)\r\n> minimal\r\n  full';
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let td: TestDaemon;
let session: Session;

beforeAll(async () => { td = await startTestDaemon(); });
afterEach(async () => {
  vi.restoreAllMocks();
  await session['renderer'].dispose();
});
afterAll(async () => { await td.stop(); });

async function composer(agent = 'codex', ignoreEnters = 0) {
  const writes: { data: string; at: number }[] = [];
  let turns = 0;
  let typedAt = 0;
  let body = '';
  let output!: (data: string) => void;
  const pty = {
    pid: 0, cols: 80, rows: 24, process: agent, handleFlowControl: false,
    onData(listener) { output = listener; return { dispose() {} }; },
    onExit() { return { dispose() {} }; },
    write(data: string) {
      const at = Date.now();
      writes.push({ data, at });
      if (data && !data.includes('\r') && !data.includes('\x1b')) {
        typedAt = at;
        body += data;
        output(draft(body));
      } else if (data === '\r' && (agent !== 'codex' || at - typedAt >= windowMs)) {
        if (ignoreEnters > 0) ignoreEnters--;
        else {
          turns++;
          body = '';
          output(idle);
        }
      }
    },
    resize() {}, clear() {}, kill() {}, pause() {}, resume() {},
  } satisfies IPty;
  session = new Session('s1', { command: process.execPath, shell: false, agent, cols: 80, rows: 24 },
    { platform: 'linux', spawn: () => pty });
  vi.spyOn(td.daemon['manager'], 'get').mockReturnValue(session);
  const audit = vi.spyOn(td.daemon['audit'], 'record');
  output(idle);
  await session['renderer'].flush();
  return { writes, audit, paint: output, turns: () => turns };
}

const type = (submit: 'off' | 'on' = 'off', data = line) => api(td.port, td.token, '/sessions/s1/input',
  { body: { data }, headers: { 'x-shellpuppet-submit': submit } });
const key = (name = 'enter') => api(td.port, td.token, '/sessions/s1/key', { body: { key: name } });

it('submits once when a separate Enter follows a five-row Codex draft by 200 ms', async () => {
  const f = await composer();
  await type();
  await pause(200);
  const result = await key();
  expect(f.turns()).toBe(1);
  expect(f.writes.map(w => w.data)).toEqual([line, '\r']);
  expect(f.writes[1]!.at - f.writes[0]!.at).toBeGreaterThanOrEqual(windowMs);
  expect(result.body).toEqual({ ok: true, key: 'enter' });
  expect(f.audit.mock.calls.find(call => call[1] === 'key')?.[3]).toEqual({ key: 'enter' });
});

it('writes a late Enter immediately as an ordinary key', async () => {
  const f = await composer();
  await type();
  await pause(windowMs + 100);
  const askedAt = Date.now();
  const result = await key();
  expect(f.writes[1]!.at - askedAt).toBeLessThan(windowMs / 2);
  expect(result.body).toEqual({ ok: true, key: 'enter' });
  expect(f.turns()).toBe(1);
});

it.each([['claude', 'enter', '\r'], ['codex', 'up', '\x1b[A'], ['codex', 'ctrl+m', '\r']])(
  'keeps %s %s immediate with its ordinary key result', async (agent, name, bytes) => {
    const f = await composer(agent);
    await type();
    const askedAt = Date.now();
    expect((await key(name)).body).toEqual({ ok: true, key: name });
    expect(f.writes.map(w => w.data)).toEqual([line, bytes]);
    expect(f.writes[1]!.at - askedAt).toBeLessThan(windowMs / 2);
  });

it('returns after writing an ignored Enter once, even if the draft is still visible', async () => {
  const f = await composer('codex', 1);
  await type();
  const result = await key();
  expect(Date.now() - f.writes[1]!.at).toBeLessThan(700); // Codex's confirmation wait is 800 ms.
  expect(f.writes.map(w => w.data)).toEqual([line, '\r']);
  expect(result.body).toEqual({ ok: true, key: 'enter' });
});

it.each([['picker', picker, 'prompt'], ['replacement draft', draft('recalled draft'), 'line-not-seen'],
  ['stall', '', 'stalled']])('withholds Enter when a %s takes over during the wait', async (change, frame, reason) => {
  const f = await composer();
  await type();
  const version = session.nudgeQueuedInputVersion();
  const result = key();
  await eventually(() => session.nudgeQueuedInputVersion() > version, 2000, 5);
  if (change === 'stall') vi.spyOn(session, 'getStalled').mockReturnValue({
    reason: 'server-lost', description: 'The server disconnected.', since: new Date().toISOString(),
  });
  else f.paint(frame);
  expect((await result).body).toEqual({ ok: false, key: 'enter', outcome: 'not-sent', reason });
  expect(f.writes.map(w => w.data)).toEqual([line]);
  expect(f.audit.mock.calls.find(call => call[1] === 'key')?.[3]).toEqual({ key: 'enter', outcome: 'not-sent', reason });
});

it('lets a later arrow through during the paste window and cancels the delayed Enter', async () => {
  const f = await composer();
  await type();
  const version = session.nudgeQueuedInputVersion();
  const result = key();
  await eventually(() => session.nudgeQueuedInputVersion() > version, 2000, 5);
  await key('right');
  expect((await result).body).toMatchObject({ outcome: 'not-sent', reason: 'other-input-arrived' });
  expect(f.writes.map(w => w.data)).toEqual([line, '\x1b[C']);
  expect(f.writes[1]!.at - f.writes[0]!.at).toBeLessThan(windowMs);
});

it('caps the wait for a long paste at 1,500 ms', async () => {
  const f = await composer();
  const long = 'z'.repeat(1000); // Uncapped, this paste would wait 3,000 ms.
  await type('off', long);
  const requested = Date.now();
  await key();
  const elapsed = f.writes.find(w => w.data === '\r')!.at - requested;
  expect(elapsed).toBeGreaterThanOrEqual(1490);
  expect(elapsed).toBeLessThan(2000);
});

it('writes one Enter for consecutive typing and lets a terminal focus report through', async () => {
  const f = await composer('codex', 1);
  await type('off', 'first');
  await session['renderer'].flush();
  await type();
  const version = session.nudgeQueuedInputVersion();
  const result = key();
  await eventually(() => session.nudgeQueuedInputVersion() > version, 2000, 5);
  await type('off', '\x1b[I');
  expect((await result).body).toEqual({ ok: true, key: 'enter' });
  expect(f.writes.map(w => w.data)).toEqual(['first', line, '\x1b[I', '\r']);
});

it('keeps combined Codex submission timing and its guarded retry', async () => {
  const f = await composer('codex', 1);
  const result = await type('on');
  expect(f.turns()).toBe(1);
  expect(f.writes.map(w => w.data)).toEqual([line, '\r', '\r']);
  expect(f.writes[1]!.at - f.writes[0]!.at).toBeGreaterThanOrEqual(windowMs);
  expect(result.body).toMatchObject({ submitted: true, submitRetried: true, outcome: 'unconfirmed' });
});

it('reports a withheld key and its reason through the CLI and MCP', async () => {
  const f = await composer();
  const env = { ...process.env, SHELLPUPPET_HOME: td.home };
  await type('off', 'x'.repeat(4000));
  f.paint(picker);
  await expect(promisify(execFile)(process.execPath, [join(repoRoot, 'dist/cli/index.js'), 'key', 's1', 'enter'], { env }))
    .rejects.toMatchObject({ code: 1, stdout: 'Key not sent (prompt).\n' });
  const client = new Client({ name: 'codex-key-test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(repoRoot, 'dist/mcp/index.js')], env, stderr: 'pipe',
    }));
    await type();
    f.paint(picker);
    const result = await client.callTool({ name: 'terminal_key', arguments: { session: 's1', key: 'enter' } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, key: 'enter', outcome: 'not-sent', reason: 'prompt' });
    expect(result.content).toEqual([{ type: 'text', text: 'Key not sent (prompt).' }]);
  } finally { await client.close(); }
});
