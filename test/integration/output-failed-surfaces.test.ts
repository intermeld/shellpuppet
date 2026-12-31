/**
 * Every surface of a session whose output failed, read after node-pty has
 * recorded the code of the program the session ended
 * (a later viewer's identity frame and replayed notice, a refused keystroke,
 * the 409 on input, key and resize, snapshot, wait, list); and normal exits,
 * which still report their own code everywhere. The `programEnded` fail-safe
 * for a node-pty that records no code is covered in
 * `test/core/sessionKillRecordedExit.test.ts`.
 */

import { execFile, type ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type * as net from 'node:net';
import { basename, join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionManager } from '../../src/core/manager.js';
import { compilePolicy } from '../../src/core/policy.js';
import type { Session } from '../../src/core/session.js';
import { howSessionEnded, listedState } from '../../src/core/types.js';
import type { Logger } from '../../src/core/types.js';
import { registerTools } from '../../src/mcp/tools.js';
import { syntheticPty } from '../fixtures/syntheticPty.js';
import { api, connectWs, eventually, interactiveShell, outsideSessionEnv, processAlive, repoRoot, startTestDaemon } from './helpers.js';
import type { TestDaemon } from './helpers.js';

const managers: SessionManager[] = [];
const daemons: TestDaemon[] = [];
afterEach(async () => {
  while (managers.length > 0) await managers.pop()?.killAll();
  while (daemons.length > 0) await daemons.pop()?.stop();
});

type Agent = { outSocket?: net.Socket; exitCode?: number };
function agentOf(session: Session): Agent {
  const agent = (session as unknown as { pty: { _agent?: Agent } }).pty._agent;
  if (agent === undefined) throw new Error('no Windows agent on this terminal');
  return agent;
}

function sessionOf(td: TestDaemon, id: string): Session {
  const session = (td.daemon as unknown as { manager: SessionManager }).manager.get(id);
  if (session === undefined) throw new Error(`no session ${id}`);
  return session;
}

function failOutput(session: Session): void {
  const output = agentOf(session).outSocket;
  if (output === undefined) throw new Error('no output socket');
  output.destroy(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', errno: -4077, syscall: 'read' }));
}

const ignore = (): void => undefined;
const quiet: Logger = { debug: ignore, info: ignore, warn: ignore, error: ignore };

function readCli(td: TestDaemon, id: string, action: string): Promise<{ stdout: string; stderr: string }> {
  const args = [join(repoRoot, 'dist', 'cli', 'index.js'), action === 'snapshot' ? 'snap' : action];
  if (action !== 'list') args.push(id);
  if (action === 'wait') args.push('--text', 'absent');
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { env: outsideSessionEnv(td.home), windowsHide: true },
      (error, stdout, stderr) => {
        if (error && error.code !== 3) reject(new Error(error.message, { cause: error }));
        else resolve({ stdout, stderr });
      });
  });
}

function syntheticSession(td: TestDaemon, platform: 'linux' | 'win32' = 'linux') {
  const pty = syntheticPty(platform);
  const manager = td.daemon['manager'];
  Object.assign(manager['sessionDeps'], pty.deps);
  const session = manager.create({ command: process.execPath, agent: 'muse' });
  return { id: session.id, session, ...pty };
}

function mcpReads(td: TestDaemon, id: string) {
  type Tool = (args: object, context: { signal: AbortSignal }) => Promise<{ content: { text: string }[] }>;
  const tools = new Map<string, Tool>();
  const close = registerTools({ registerTool(name: string, _spec: unknown, handler: Tool) {
    tools.set(name, handler);
  } } as unknown as McpServer, { home: td.home, autoStart: false });
  async function read(action: string) {
    const args = action === 'wait' ? { session: id, text: 'absent' } : { session: id };
    const reply = await tools.get('terminal_' + action)!(args, new AbortController());
    return reply.content[0]?.text;
  }
  return { read, close };
}

it('refuses HTTP input and keys while the Windows exit code is pending', async () => {
  const td = await startTestDaemon();
  daemons.push(td);
  const { id, session, end, record, writes } = syntheticSession(td, 'win32');
  const ended = new Promise<number | null>(resolve => session.onExit(resolve));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    end();
    await vi.advanceTimersByTimeAsync(10);
    for (const [action, body] of [['input', { data: 'x' }], ['key', { key: 'enter' }]] as const) {
      const refusal = await api(td.port, td.token, `/sessions/${id}/${action}`, { body });
      expect.soft(refusal.status, action).toBe(409);
      expect.soft(refusal.body['error'], action).toBe(
        `Session ${id} is ending and no longer accepts input or geometry changes.`);
    }
    expect(session.exited).toBe(false);
    expect(writes).toEqual([]);
  } finally {
    record(0);
    await vi.advanceTimersByTimeAsync(100);
    vi.useRealTimers();
  }
  expect(await ended).toBe(0);
});

it.each([0, 3])('adds no exit line to CLI reads or MCP wait and result when the exit code is %i', async code => {
  const td = await startTestDaemon();
  daemons.push(td);
  const { id, end } = syntheticSession(td);
  end(code);
  expect((await readCli(td, id, 'list')).stdout).toContain(`exited(${String(code)})`);
  for (const action of ['snap', 'result', 'wait']) {
    const { stderr } = await readCli(td, id, action);
    expect.soft(stderr, action).not.toContain('Session exited');
  }
  const { read, close } = mcpReads(td, id);
  try {
    const wait = await read('wait');
    const result = await read('result');
    expect(wait).toContain('Did NOT match: exited');
    expect(result).toContain('No result:');
    expect.soft(wait).not.toContain('Session exited');
    expect.soft(result).not.toContain('Session exited');
  } finally { await close(); }
});

it('distinguishes an unknown exit code from failed output on every read and on both viewer paths', async () => {
  const td = await startTestDaemon();
  daemons.push(td);
  const { id, end } = syntheticSession(td);
  const watching = await connectWs(td.port, id, td.token);
  const status = { exitCode: null, exitCodeUnknown: true };
  const notice = '[session ended: exit code unknown]';
  try {
    await watching.waitForControl(c => c['type'] === 'identity');
    end();
    expect(await watching.waitForControl(c => c['type'] === 'exited')).toMatchObject(status);
    await watching.waitForData(notice);
  } finally { watching.close(); }
  const late = await connectWs(td.port, id, td.token);
  try {
    expect(await late.waitForControl(c => c['type'] === 'identity')).toMatchObject(status);
    await late.waitForData(notice);
    late.ws.send('x');
    expect(await late.waitForControl(c => c['type'] === 'input-refused')).toMatchObject(status);
  } finally { late.close(); }
  const path = `/sessions/${id}`;
  for (const action of ['snapshot', 'result', 'wait?text=absent', 'wait?text=absent&hideReasoning=true']) {
    const response = await api(td.port, td.token, `${path}/${action}`);
    expect(response.body).toMatchObject({ ...status, exited: true });
  }
  const listed = await api(td.port, td.token, '/sessions');
  expect(listed.body['sessions']).toMatchObject([{ id, exited: true, ...status }]);
  for (const action of ['input', 'key', 'resize']) {
    const refusal = await api(td.port, td.token, `${path}/${action}`, { body: {} });
    expect(refusal.status).toBe(409);
    expect(refusal.body['error']).toContain('has ended (exit code unknown)');
  }

  const { read, close } = mcpReads(td, id);
  try {
    for (const action of ['list', 'snapshot', 'wait', 'result']) {
      expect(await read(action)).toContain('exit code unknown');
      const result = await readCli(td, id, action);
      expect(action === 'list' ? result.stdout : result.stderr).toContain('exit code unknown');
      if (action !== 'list') expect(result.stdout).not.toContain('exit code unknown');
    }
  } finally { await close(); }
});

describe.skipIf(process.platform !== 'win32')('a session whose output failed', () => {
  it('ends a detached child with taskkill alone, without a helper program', async () => {
    // Exclude the independent console-host check after the walk.
    const manager = new SessionManager(compilePolicy(undefined), quiet, {
      registerConsoleHostWindow: ignore, queueConsoleHostEnd: ignore,
    });
    managers.push(manager);
    // The child also has its own backstop if the tree walk regresses.
    const script = [
      "const child = require('node:child_process').spawn(process.execPath,",
      "  ['-e', 'setTimeout(() => {}, 90000)'], { detached: true, windowsHide: true, stdio: 'ignore' });",
      "console.log('detached=' + child.pid + '.');",
    ].join('\n');
    const session = manager.create({ command: process.execPath, args: ['-e', script], shell: false });
    const child = () => /detached=(\d+)\./.exec(session.getScreen())?.[1];
    await eventually(() => child() !== undefined);
    const pid = Number(child());
    expect(processAlive(pid)).toBe(true);
    const ended = new Promise<number | null>(resolve => session.onExit(resolve));
    const spawned: ChildProcess[] = [];
    const capture = (message: unknown) => { spawned.push((message as { process: ChildProcess }).process); };
    subscribe('child_process', capture);
    try {
      failOutput(session);
      expect(await ended).toBeNull();
      await session.kill();
    } finally { unsubscribe('child_process', capture); }
    expect(listedState(session.summary())).toBe('ended(output failed)');
    await eventually(() => !processAlive(pid));
    expect(spawned.map(child => basename(child.spawnfile).toLowerCase())).toEqual(['taskkill']);
    expect(spawned[0]?.spawnargs.slice(1)).toEqual(['/T', '/F', '/PID', String(session.pid)]);
  });

  it('reads the same on every surface after node-pty has recorded the code', async () => {
    const td = await startTestDaemon();
    daemons.push(td);
    const started = await api(td.port, td.token, '/sessions', { body: { ...interactiveShell(), cols: 80, rows: 24 } });
    expect(started.status).toBe(200);
    const id = String(started.body['id']);
    const session = sessionOf(td, id);
    await eventually(() => session.getScreen().trim() !== '');

    failOutput(session);
    await eventually(() => session.exited, 10_000);
    await eventually(() => !processAlive(session.pid), 30_000);
    await eventually(() => agentOf(session).exitCode !== undefined, 30_000);
    expect(session.programEnded).toBe(true);

    // A viewer that joins only now.
    const late = await connectWs(td.port, id, td.token);
    try {
      const identity = await late.waitForControl((c) => c['type'] === 'identity');
      expect(identity).toMatchObject({ exited: true, exitCode: null });
      await late.waitForData('[session ended: its output failed]', 5_000);
      expect(late.received()).not.toContain('[process exited');
      late.ws.send('typed-after-the-end');
      const refused = await late.waitForControl((c) => c['type'] === 'input-refused');
      expect(refused).toMatchObject({ reason: 'exited', exitCode: null });
    } finally {
      late.close();
    }

    const ended = `Session ${id} has ended (its output failed) and no longer accepts input or geometry changes.`;
    const input = await api(td.port, td.token, `/sessions/${id}/input`, { body: { data: 'x' } });
    const key = await api(td.port, td.token, `/sessions/${id}/key`, { body: { key: 'enter' } });
    const resize = await api(td.port, td.token, `/sessions/${id}/resize`, { body: { cols: 100, rows: 30 } });
    for (const refusal of [input, key, resize]) {
      expect(refusal.status).toBe(409);
      expect(refusal.body['error']).toBe(ended);
    }

    const snapshot = await api(td.port, td.token, `/sessions/${id}/snapshot`, { method: 'GET' });
    expect(snapshot.body).toMatchObject({ exited: true, exitCode: null });
    expect(howSessionEnded(snapshot.body['exitCode'] as number | null)).toBe('its output failed');

    const waited = await api(td.port, td.token, `/sessions/${id}/wait?text=never-on-screen&timeout=2000`, {
      method: 'GET',
    });
    expect(waited.body).toMatchObject({ matched: false, reason: 'exited', exited: true, exitCode: null });

    const listed = await api(td.port, td.token, '/sessions', { method: 'GET' });
    const summary = (listed.body['sessions'] as Array<{ id: string; exited: boolean; exitCode: number | null }>).find(
      (s) => s.id === id,
    );
    expect(summary).toMatchObject({ exited: true, exitCode: null });
    expect(listedState(summary as { exited: boolean; exitCode: number | null })).toBe('ended(output failed)');
    expect(session.summary().exitCode).toBeNull();
    expect((await session.snapshot()).exitCode).toBeNull();
  }, 120_000);
});

describe.skipIf(process.platform !== 'win32')('a program that exits by itself or is killed', () => {
  it('reports its own code on every surface', async () => {
    const td = await startTestDaemon();
    daemons.push(td);
    const started = await api(td.port, td.token, '/sessions', {
      body: { command: process.execPath, args: ['-e', 'setTimeout(() => process.exit(3), 1500)'], shell: false },
    });
    expect(started.status).toBe(200);
    const id = String(started.body['id']);
    const session = sessionOf(td, id);
    const watcher = await connectWs(td.port, id, td.token);
    try {
      const exited = await watcher.waitForControl((c) => c['type'] === 'exited', 20_000);
      expect(exited['exitCode']).toBe(3);
      await watcher.waitForData('[process exited: 3]', 5_000);
    } finally {
      watcher.close();
    }
    expect(session.exitCode).toBe(3);
    expect(session.programEnded).toBe(true);
    const late = await connectWs(td.port, id, td.token);
    try {
      const identity = await late.waitForControl((c) => c['type'] === 'identity');
      expect(identity).toMatchObject({ exited: true, exitCode: 3 });
      await late.waitForData('[process exited: 3]', 5_000);
    } finally {
      late.close();
    }
    const input = await api(td.port, td.token, `/sessions/${id}/input`, { body: { data: 'x' } });
    expect(input.status).toBe(409);
    expect(input.body['error']).toBe(
      `Session ${id} has exited (code 3) and no longer accepts input or geometry changes.`,
    );
    const listed = await api(td.port, td.token, '/sessions', { method: 'GET' });
    const summary = (listed.body['sessions'] as Array<{ id: string; exited: boolean; exitCode: number | null }>).find(
      (s) => s.id === id,
    );
    expect(listedState(summary as { exited: boolean; exitCode: number | null })).toBe('exited(3)');
  }, 60_000);

  it('reports the code of a program killed from outside', async () => {
    const manager = new SessionManager(compilePolicy(undefined), quiet);
    managers.push(manager);
    const session = manager.create({ ...interactiveShell(), cols: 80, rows: 24 });
    await eventually(() => session.getScreen().trim() !== '');
    const reported = new Promise<number | null>((resolve) => session.onExit(resolve));
    process.kill(session.pid);
    const code = await reported;
    expect(code).not.toBeNull();
    expect(session.exitCode).toBe(code);
    expect(session.programEnded).toBe(true);
    expect(listedState(session.summary())).toBe(`exited(${String(code)})`);
  }, 60_000);
});
