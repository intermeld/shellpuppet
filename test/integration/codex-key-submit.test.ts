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
const draft = clear + '› ' + line.match(/.{1,77}/g)!.join('\r\n  ') +
  '\x1b[s\r\n\r\n  ? for shortcuts\x1b[u';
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
  let output!: (data: string) => void;
  const pty = {
    pid: 0, cols: 80, rows: 24, process: agent, handleFlowControl: false,
    onData(listener) { output = listener; return { dispose() {} }; },
    onExit() { return { dispose() {} }; },
    write(data: string) {
      const at = Date.now();
      writes.push({ data, at });
      if (data === line) {
        typedAt = at;
        output(draft);
      } else if (data === '\r' && (agent !== 'codex' || at - typedAt >= windowMs)) {
        if (ignoreEnters > 0) ignoreEnters--;
        else {
          turns++;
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
  return { writes, audit, turns: () => turns };
}

const type = (submit: 'off' | 'on' = 'off') => api(td.port, td.token, '/sessions/s1/input',
  { body: { data: line }, headers: { 'x-shellpuppet-submit': submit } });
const key = (name = 'enter') => api(td.port, td.token, '/sessions/s1/key', { body: { key: name } });

it('submits once when a separate Enter follows a five-row Codex draft by 200 ms', async () => {
  const f = await composer();
  await type();
  await pause(200);
  const result = await key();
  expect(f.turns()).toBe(1);
  expect(f.writes.map(w => w.data)).toEqual([line, '\r']);
  expect(f.writes[1]!.at - f.writes[0]!.at).toBeGreaterThanOrEqual(windowMs);
  expect(result.body).toMatchObject({ submitted: true, outcome: 'submitted' });
  expect(f.audit.mock.calls.find(call => call[1] === 'key')?.[3]).toMatchObject({ key: 'enter', outcome: 'submitted' });
});

it('writes a late Enter immediately and then confirms the submission', async () => {
  const f = await composer();
  await type();
  await pause(windowMs + 100);
  const askedAt = Date.now();
  const result = await key();
  expect(f.writes[1]!.at - askedAt).toBeLessThan(windowMs / 2);
  expect(result.body).toMatchObject({ submitted: true, outcome: 'submitted' });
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

it.each([1, 2])('retries Enter once when the composer ignores %i submit keys', async ignored => {
  const f = await composer('codex', ignored);
  await type();
  const result = await key();
  const outcome = ignored === 1 ? 'submitted' : 'unconfirmed';
  expect(f.writes.map(w => w.data)).toEqual([line, '\r', '\r']);
  expect(f.writes[2]!.at - f.writes[1]!.at).toBeGreaterThanOrEqual(windowMs);
  expect(result.body).toMatchObject({ outcome, submitted: ignored === 1, submitRetried: true });
  expect(f.audit.mock.calls.find(call => call[1] === 'key')?.[3]).toMatchObject({ key: 'enter', outcome });
  expect(f.turns()).toBe(ignored === 1 ? 1 : 0);
});

it('leaves a replacement draft alone when the first Enter has no confirmation', async () => {
  const f = await composer('codex', 1);
  await type();
  const result = key();
  await eventually(() => f.writes.length === 2);
  await session['renderer'].write(clear + '› a different draft');
  expect((await result).body).toMatchObject({ key: 'enter', outcome: 'unconfirmed' });
  expect(f.writes.map(w => w.data)).toEqual([line, '\r']);
  expect(session.getScreen()).toContain('a different draft');
});

it('keeps combined Codex submission timing and its guarded retry', async () => {
  const f = await composer('codex', 1);
  const result = await type('on');
  expect(f.turns()).toBe(1);
  expect(f.writes.map(w => w.data)).toEqual([line, '\r', '\r']);
  expect(f.writes[1]!.at - f.writes[0]!.at).toBeGreaterThanOrEqual(windowMs);
  expect(result.body).toMatchObject({ submitted: true, submitRetried: true, outcome: 'unconfirmed' });
});

it('shows the key outcome in the CLI and in the MCP text and structured result', async () => {
  const f = await composer();
  const env = { ...process.env, SHELLPUPPET_HOME: td.home };
  await type();
  const cli = await promisify(execFile)(process.execPath, [join(repoRoot, 'dist/cli/index.js'), 'key', 's1', 'enter'], { env });
  expect(cli.stdout).toContain('Submit outcome: submitted.');
  const client = new Client({ name: 'codex-key-test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(repoRoot, 'dist/mcp/index.js')], env, stderr: 'pipe',
    }));
    await type();
    const result = await client.callTool({ name: 'terminal_key', arguments: { session: 's1', key: 'enter' } });
    expect(result.structuredContent).toMatchObject({ key: 'enter', submitted: true, outcome: 'submitted' });
    expect(result.content).toEqual([{ type: 'text', text: 'Sent enter. Submit outcome: submitted.' }]);
    expect(f.turns()).toBe(2);
  } finally { await client.close(); }
});
