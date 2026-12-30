import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { IPty } from 'node-pty';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { Session } from '../../src/core/session.js';
import { api, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';

const line = 'x'.repeat(329);
const windowMs = 1_200;
const immediateLimit = line.length * 3 / 2;
const clear = '\x1b[2J\x1b[H';
const idle = clear + '› \x1b[2mAsk Codex to do anything\x1b[0m';
// At 80 columns Codex uses 77 cells per row, with a two-cell indent.
const draft = (body: string) => clear + '› ' + body.match(/.{1,77}/g)!.join('\r\n  ') +
  '\x1b[s\r\n\r\n  ? for shortcuts\x1b[u';
const picker = clear + '? Select a template: (Use arrow keys)\r\n> minimal\r\n  full';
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
        typedAt = performance.now();
        body += data;
        output(draft(body));
      } else if (data === '\r' && (agent !== 'codex' || performance.now() - typedAt >= windowMs)) {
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

const warning = "Enter may be absorbed by the agent's paste window. Type with submit instead.";

it('writes Enter immediately inside the paste window and warns about the ignored key', async () => {
  const f = await composer();
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  await type();
  const result = await key();
  expect(f.writes.map(w => w.data)).toEqual([line, '\r']);
  expect(f.turns()).toBe(0);
  expect(result.body).toEqual({ ok: true, key: 'enter', warning });
  expect(f.audit.mock.calls.find(call => call[1] === 'key')?.[3]).toEqual({ key: 'enter' });
});

it('writes a late Enter immediately as an ordinary key', async () => {
  const f = await composer();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
  await type();
  clock.mockReturnValue(1000 + windowMs);
  const askedAt = Date.now();
  const result = await key();
  expect(f.writes[1]!.at - askedAt).toBeLessThan(immediateLimit);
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
    expect(f.writes[1]!.at - askedAt).toBeLessThan(immediateLimit);
  });

it('keeps modified navigation keys in CSI form in application cursor mode and audits the requested names', async () => {
  const f = await composer();
  f.paint('\x1b[?1h' + picker);
  await session['renderer'].flush();
  const names = ['shift+left', 'alt+up', 'ctrl+right', 'shift+home', 'alt+end', 'ctrl+pageup', ' Alt+PageDown '];
  for (const name of names) expect((await key(name)).body).toEqual({ ok: true, key: name });
  const invalid = await key('shift+unknown');
  expect(invalid.status).toBe(400);
  for (const name of names) expect(invalid.body['error']).toContain(name.trim().toLowerCase());
  expect(f.writes.map(w => w.data)).toEqual(['\x1b[1;2D', '\x1b[1;3A', '\x1b[1;5C',
    '\x1b[1;2H', '\x1b[1;3F', '\x1b[5;5~', '\x1b[6;3~']);
  expect(f.audit.mock.calls.filter(call => call[1] === 'key').map(call => call[3])).toEqual(names.map(key => ({ key })));
});

it('protects a viewer draft from modified navigation keys just as it does from plain arrows', async () => {
  const f = await composer();
  await session.write('personal', { humanInput: true });
  await session['renderer'].flush();
  for (const name of ['left', 'shift+left', 'ctrl+down', 'alt+right', 'shift+home', 'alt+end', 'ctrl+pagedown']) {
    const result = await key(name);
    expect(result.status).toBe(409);
    const held = { outcome: 'withheld', reason: 'draft', acceptedChars: 0 };
    expect(result.body).toMatchObject(held);
    expect(f.audit.mock.calls.at(-1)?.[3]).toMatchObject({ key: name, ...held });
  }
  expect(f.writes.map(w => w.data)).toEqual(['personal']);
});

it('keeps an agent key behind a message that is being submitted', async () => {
  const f = await composer();
  const sending = type('on');
  await vi.waitFor(() => expect(f.writes.map(w => w.data)).toEqual([line]));
  expect((await key('up')).body).toEqual({ ok: true, key: 'up' });
  await sending;
  expect(f.writes.map(w => String(w.data))).toEqual([line, '\r', '\x1b[A']);
  expect(f.turns()).toBe(1);
});

it('writes Enter to the current field even when a picker is on screen', async () => {
  const f = await composer();
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  await type();
  f.paint(picker);
  await session['renderer'].flush();
  expect((await key()).body).toEqual({ ok: true, key: 'enter', warning });
  expect(f.writes.map(w => w.data)).toEqual([line, '\r']);
});

it('keeps the longer paste window when a short suffix is appended', async () => {
  const f = await composer();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
  const long = 'x'.repeat(500);
  await type('off', long);
  clock.mockReturnValue(1010);
  await type('off', 'z');
  clock.mockReturnValue(2300);
  expect((await key()).body).toEqual({ ok: true, key: 'enter', warning });
  expect(f.writes.map(w => w.data)).toEqual([long, 'z', '\r']);
});

it('writes Enter in queue order with an empty input request behind it', async () => {
  const f = await composer();
  await type();
  // Enqueue both operations before either gets its input slot.
  const enter = session.writeEnter();
  const empty = session.writeWithResult('', { submitMode: 'off' });
  await Promise.all([enter, empty]);
  expect(f.writes.filter(w => w.data).map(w => w.data)).toEqual([line, '\r']);
});

it('writes and completes an in-window Enter before paste or confirmation timers can fire', async () => {
  const f = await composer();
  const now = performance.now();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(now);
  await type();
  await session['renderer'].flush();
  const screen = vi.spyOn(session, 'getScreen');
  const viewport = vi.spyOn(session['renderer'], 'styledLines');
  const enter = session.writeEnter();
  try {
    // From this promise continuation, Node drains the queued write's promise
    // jobs before the nextTick callback, and runs both before dispatching timers.
    const beforeTimers = new Promise<void>(resolve => process.nextTick(resolve));
    expect(await Promise.race([enter, beforeTimers])).toBe(warning);
    expect(f.writes.map(w => w.data)).toEqual([line, '\r']);
    expect(screen).not.toHaveBeenCalled();
    expect(viewport).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
    await enter;
  }
});

it('preserves the warning across a terminal focus report', async () => {
  const f = await composer();
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  await type();
  await type('off', '\x1b[I');
  expect((await key()).body).toEqual({ ok: true, key: 'enter', warning });
  expect(f.writes.map(w => w.data)).toEqual([line, '\x1b[I', '\r']);
});

it('keeps combined Codex submission timing without repeating Enter', async () => {
  const f = await composer('codex', 1);
  const result = await type('on');
  expect(f.turns()).toBe(0);
  expect(f.writes.map(w => w.data)).toEqual([line, '\r']);
  expect(f.writes[1]!.at - f.writes[0]!.at).toBeGreaterThanOrEqual(windowMs);
  expect(result.body).toMatchObject({ bytes: line.length + 1, outcome: 'unconfirmed' });
  expect(result.body).not.toHaveProperty('submitRetried');
});

it('returns the paste warning and sends modified arrows through both the CLI and MCP', async () => {
  const f = await composer();
  const env = { ...process.env, SHELLPUPPET_HOME: td.home };
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [join(repoRoot, 'dist/cli/index.js'), ...args], { env });
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
  await type();
  const json = await cli('key', 's1', 'enter', '--json');
  expect(JSON.parse(json.stdout)).toEqual({ ok: true, key: 'enter', warning });
  await type();
  expect((await cli('key', 's1', 'enter')).stdout).toContain(warning);
  const client = new Client({ name: 'codex-key-test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(repoRoot, 'dist/mcp/index.js')], env, stderr: 'pipe',
    }));
    const enter = () => client.callTool({ name: 'terminal_key', arguments: { session: 's1', key: 'enter' } });
    await type();
    const result = await enter();
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ ok: true, key: 'enter', warning });
    expect(result.content).toEqual([{ type: 'text', text: 'WARNING: ' + warning + '\n\nSent enter.' }]);
    await type();
    clock.mockReturnValue(3000);
    expect((await enter()).content).toEqual([{ type: 'text', text: 'Sent enter.' }]);
    expect((await cli('key', 's1', 'enter')).stdout.trim()).toBe('sent enter');
    expect((await cli('key', 's1', 'ctrl+left')).stdout.trim()).toBe('sent ctrl+left');
    const arrow = await client.callTool({ name: 'terminal_key', arguments: { session: 's1', key: 'shift+left' } });
    expect(arrow.content).toEqual([{ type: 'text', text: 'Sent shift+left.' }]);
    expect(f.writes.slice(-2).map(w => w.data)).toEqual(['\x1b[1;5D', '\x1b[1;2D']);
    expect((await cli('key', 's1', 'ctrl+home')).stdout.trim()).toBe('sent ctrl+home');
    const page = await client.callTool({ name: 'terminal_key', arguments: { session: 's1', key: 'alt+pageup' } });
    expect(page.content).toEqual([{ type: 'text', text: 'Sent alt+pageup.' }]);
    expect(f.writes.slice(-2).map(w => w.data)).toEqual(['\x1b[1;5H', '\x1b[5;3~']);
    expect((await cli('key', '--help')).stdout).toContain('shift+pagedown');
    const tool = (await client.listTools()).tools.find(t => t.name === 'terminal_key');
    expect(tool?.description).toContain('shift+pagedown');
  } finally { await client.close(); }
});
