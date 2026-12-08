import type { ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { basename } from 'node:path';

import * as fs from 'node:fs';
import type { IPty } from 'node-pty';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as consoleHosts from '../../src/core/windowsConsoleHost.js';
import { releaseFailedStarts } from '../../src/core/windowsPtyStart.js';
import { SessionManager } from '../../src/core/manager.js';
import { compilePolicy } from '../../src/core/policy.js';
import { auditLogPath, createAuditor } from '../../src/daemon/audit.js';
import { api, makeTempHome, removeTempHome, startTestDaemon, type TestDaemon } from '../integration/helpers.js';
import type { Logger } from '../../src/core/types.js';

type Exit = (event: { exitCode: number }) => void;

class StartPty implements IPty {
  pid: number;
  readonly cols = 80;
  readonly rows = 24;
  readonly process = 'cmd.exe';
  handleFlowControl = false;
  kills = 0;
  private exit?: Exit;
  private errors: ((error: Error) => void)[] = [];
  readonly _agent = { onError: (listener: (error: Error) => void): void => { this.errors.push(listener); } };

  constructor(pid: number, error?: string, pidDelayMs = 0) {
    this.pid = pid;
    if (pidDelayMs > 0) {
      this.pid = 0;
      setTimeout(() => { this.pid = pid; }, pidDelayMs);
    }
    if (error !== undefined) setTimeout(() => {
      // The terminal's own agent listener publishes the exit before ours hears the error.
      this.exit?.({ exitCode: -1 });
      for (const listener of this.errors) listener(new Error(error));
    }, 0);
  }
  onData(): { dispose(): void } { return { dispose(): void {} }; }
  onExit(listener: Exit): { dispose(): void } { this.exit = listener; return { dispose(): void {} }; }
  resize(): void {}
  clear(): void {}
  write(): void {}
  kill(): void { this.kills++; this.pid = 0; }
  pause(): void {}
  resume(): void {}
}

function harness(errors: (string | undefined)[], options: {
  secondPidDelayMs?: number;
  onSecondSpawn?: () => void;
  hostEnded?: boolean;
  hostQueue?: consoleHosts.ConsoleHostQueue;
  agent?: Record<string, unknown>;
  onHostQueue?: (settle: (ended: boolean) => void) => void;
} = {}) {
  const ptys: StartPty[] = [];
  const queued: string[] = [];
  const warnings: { message: string; meta?: Record<string, unknown> }[] = [];
  const noop = (): void => undefined;
  const logger: Logger = {
    debug: noop, info: noop, error: noop,
    warn: (message, meta) => { warnings.push({ message, meta }); },
  };
  const manager = new SessionManager(compilePolicy(undefined), logger, {
    platform: 'win32',
    treeKiller: () => Promise.resolve(null),
    spawn: () => {
      const error = errors[ptys.length];
      const pty = new StartPty(error === undefined ? 12345 : 0, error,
        ptys.length === 1 ? options.secondPidDelayMs : 0);
      Object.assign(pty._agent, options.agent);
      ptys.push(pty);
      if (ptys.length === 2) options.onSecondSpawn?.();
      return pty;
    },
    queueConsoleHostEnd: (item) => {
      queued.push(item.id);
      if (options.hostQueue) return options.hostQueue.push(item);
      const settle = item.onSettled;
      if (options.onHostQueue !== undefined) options.onHostQueue((ended) => settle?.(ended));
      else settle?.(options.hostEnded ?? true);
    },
    registerConsoleHostWindow: noop,
  });
  return { manager, ptys, queued, warnings };
}

const timeout = 'Timed out waiting for ConPTY output worker';

const cancelledAgent = {
  _failPtyConnection: () => undefined,
  _pendingPtyInfo: undefined,
  innerPid: 0,
  exitCode: -1,
};
const workerFailure = 'the ConPTY output worker never connected, so node-pty never created the program';
const timedOutList = Object.assign(new Error('private query details'), { killed: true });

/** Observe the private daemon's first Windows ACL reader without recording its reply. */
async function startRetryDaemon(): Promise<TestDaemon> {
  const home = makeTempHome('shellpuppet-retry-');
  const began = performance.now();
  const elapsed = () => Math.round(performance.now() - began);
  let requested: number | undefined;
  let spawned: number | undefined;
  let firstReply: number | undefined;
  const children = channel('child_process');
  const observe = (message: unknown) => {
    const child = (message as { process: ChildProcess }).process;
    const at = elapsed();
    child.once('spawn', () => {
      if (requested !== undefined || basename(child.spawnfile).toLowerCase() !== 'powershell.exe') return;
      requested = at;
      spawned = elapsed();
      child.stdout?.once('data', () => { firstReply = elapsed(); });
    });
  };
  children.subscribe(observe);
  try {
    return await startTestDaemon({ home, audit: createAuditor(home, { captureContent: true }) });
  } catch (error) {
    removeTempHome(home);
    const mark = (ms?: number) => ms === undefined ? 'unobserved' : `${String(ms)} ms`;
    throw new Error(`Daemon setup failed after ${mark(elapsed())}. From setup entry, ACL reader requested ${mark(requested)}, ` +
      `spawned ${mark(spawned)}, first permission reply ${mark(firstReply)}. ConPTY start was not reached. ${String(error)}`, { cause: error });
  } finally {
    children.unsubscribe(observe);
  }
}

describe('ConPTY start failure advice', () => {
  let daemon: TestDaemon;
  beforeAll(async () => { daemon = await startRetryDaemon(); }, 60_000);
  afterAll(async () => { await daemon?.stop(); }, 60_000);

  it.each([
    ['timed out', cancelledAgent, 'console host query timed out'],
    ['still pending', cancelledAgent, 'console host query still pending'],
    ['missing cancellation method', { ...cancelledAgent, _failPtyConnection: undefined }, null],
    ['connection still armed', { ...cancelledAgent, _pendingPtyInfo: {} }, null],
    ['program already created', { ...cancelledAgent, innerPid: 12345 }, null],
    ['ordinary list failure', cancelledAgent, null],
  ] as const)('reports the caller error and audit for %s', async (state, agent, reason) => {
    expect(releaseFailedStarts()).toBe(true);
    let finishList!: () => void;
    const outstanding = new Promise<[]>(resolve => { finishList = () => resolve([]); });
    const list = vi.fn().mockRejectedValue(state === 'ordinary list failure'
      ? new Error('console host query timed out') : timedOutList);
    // Release a broken start that waits for background cleanup before replying.
    let guard: ReturnType<typeof setTimeout> | undefined;
    if (state === 'still pending') list.mockImplementationOnce(() => {
      guard = setTimeout(finishList, 5_000);
      return outstanding;
    });
    const queue = consoleHosts.createConsoleHostQueue({ parentPid: 4000, coalesceMs: 1, list, endProcess: vi.fn() });
    const { manager, ptys } = harness([timeout], { hostQueue: queue, agent });
    const file = auditLogPath(daemon.home);
    const offset = fs.existsSync(file) ? fs.statSync(file).size : 0;
    (daemon.daemon as unknown as { manager: SessionManager }).manager = manager;
    try {
      const response = await api(daemon.port, daemon.token, '/sessions', {
        body: { command: 'cmd.exe', args: ['private-argument'], env: { PRIVATE: 'private-value' }, openViewer: false },
      });
      expect.soft(response.status).toBe(500);
      const original = `Failed to start session: Error: ${workerFailure}`;
      if (reason === null) expect.soft(response.body['error']).toBe(original);
      else expect.soft(response.body['error']).toBe(`${original}. Retry the session start.`);
      finishList();
      await queue.whenSettled();
      expect.soft(ptys.map(pty => pty.kills)).toEqual([1]);
      expect.soft(manager.size()).toBe(0);
      const entries = fs.existsSync(file) ? fs.readFileSync(file).subarray(offset).toString('utf8').trim().split('\n').filter(Boolean)
        .map(line => JSON.parse(line) as { session?: string }) : [];
      expect(entries.filter(entry => entry.session === 's1')).toEqual(reason === null ? [] : [{
        time: expect.any(String) as string, actor: 'daemon', action: 'conpty-start-retryable', session: 's1', meta: { reason },
      }]);
    } finally {
      clearTimeout(guard);
      finishList();
      await queue.whenSettled();
    }
  }, 25_000);

  it('reads cancellation evidence only after verifying the node-pty version', async () => {
    vi.resetModules();
    const native = await import('../../src/core/windowsPtyStart.js');
    const terminal = { _agent: cancelledAgent };
    expect(native.wrapIfKnownVersion('1.2.0', () => { throw new Error('unexpected agent load'); })).toBe(false);
    expect(native.conptyConnectionCancelled(terminal)).toBe(false);
    expect(native.releaseFailedStarts()).toBe(true);
    expect(native.conptyConnectionCancelled(terminal)).toBe(true);
  });
});

describe('ConPTY start retry', () => {
  it('retries one pre-program timeout under the same session id and cleans the first attempt', async () => {
    const { manager, ptys, queued, warnings } = harness([timeout, undefined]);
    const first = manager.create({ command: 'cmd.exe', shell: true });
    const result = await manager.finishStart(first, { command: 'cmd.exe', shell: true });
    expect(ptys).toHaveLength(2);
    expect(ptys[0]?.kills).toBe(1);
    expect(queued).toEqual([first.id]);
    expect(manager.size()).toBe(1);
    expect(result.id).toBe(first.id);
    expect(manager.get(first.id)).toBe(result);
    expect(warnings).toEqual([{ message: 'session ConPTY start retry', meta: { id: first.id, delayMs: 100 } }]);
    await manager.kill(first.id);
  });

  it('reports a second timeout once and leaves no session', async () => {
    const { manager, ptys, queued, warnings } = harness([timeout, timeout]);
    const first = manager.create({ command: 'cmd.exe', shell: true });
    await expect(manager.finishStart(first, { command: 'cmd.exe', shell: true })).rejects.toThrow('ConPTY output worker never connected');
    expect(ptys).toHaveLength(2);
    expect(ptys.map((pty) => pty.kills)).toEqual([1, 1]);
    expect(queued).toEqual([first.id, first.id]);
    expect(manager.size()).toBe(0);
    expect(warnings).toHaveLength(1);
  });

  it('does not retry another pre-program failure', async () => {
    const { manager, ptys, queued, warnings } = harness(['The output worker failed']);
    const first = manager.create({ command: 'cmd.exe', shell: true });
    await expect(manager.finishStart(first, { command: 'cmd.exe', shell: true })).rejects.toThrow('The output worker failed');
    expect(ptys).toHaveLength(1);
    expect(ptys[0]?.kills).toBe(1);
    expect(queued).toEqual([first.id]);
    expect(manager.size()).toBe(0);
    expect(warnings).toHaveLength(0);
  });

  for (const [name, cancel] of [
    ['kill', (manager: SessionManager, id: string) => manager.kill(id)],
    ['killAll', (manager: SessionManager) => manager.killAll()],
  ] as const) {
    it(`fails a start cancelled by ${name} while the second pid is pending`, async () => {
      let secondSpawned: () => void = () => undefined;
      const entered = new Promise<void>((resolve) => { secondSpawned = resolve; });
      const { manager, ptys } = harness([timeout, undefined], {
        secondPidDelayMs: 300, onSecondSpawn: secondSpawned,
      });
      const first = manager.create({ command: 'cmd.exe', shell: true });
      const starting = manager.finishStart(first, { command: 'cmd.exe', shell: true });
      const failed = expect(starting).rejects.toThrow();
      await entered;
      const stopping = cancel(manager, first.id);
      await failed;
      await stopping;
      expect(manager.size()).toBe(0);
      expect(ptys[1]?.kills).toBe(1);
      expect(ptys[1]?.pid).toBe(0);
    }, 15_000);
  }

  it('fails a start when daemon stop begins while the second pid is pending', async () => {
    let secondSpawned: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => { secondSpawned = resolve; });
    const { manager, ptys } = harness([timeout, undefined], {
      secondPidDelayMs: 300, onSecondSpawn: secondSpawned,
    });
    const fixture = await startRetryDaemon();
    const { daemon } = fixture;
    (daemon as unknown as { manager: SessionManager }).manager = manager;
    try {
      const first = manager.create({ command: 'cmd.exe', shell: true });
      const failed = expect(manager.finishStart(first, { command: 'cmd.exe', shell: true })).rejects.toThrow();
      await entered;
      const stopping = daemon.stop();
      await failed;
      await stopping;
      expect(manager.size()).toBe(0);
      expect(ptys[1]?.kills).toBe(1);
      expect(ptys[1]?.pid).toBe(0);
    } finally {
      await fixture.stop();
    }
  }, 60_000);

  it.each(['kill', 'killAll', 'reapExited'] as const)('releases the retry reservation as soon as %s begins', async action => {
    let settleHost: (ended: boolean) => void = () => undefined;
    let hostQueued: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => { hostQueued = resolve; });
    const { manager, ptys } = harness([timeout, undefined], {
      onHostQueue: (settle) => { settleHost = settle; hostQueued(); },
    });
    const first = manager.create({ command: 'cmd.exe', shell: true });
    const released = vi.fn();
    const failed = expect(manager.finishStart(first, { command: 'cmd.exe', shell: true }, released)).rejects.toThrow();
    await entered;
    while (ptys[0]?.kills !== 1) await new Promise((resolve) => setTimeout(resolve, 1));
    const killing = action === 'kill' ? manager.kill(first.id) : action === 'killAll' ? manager.killAll() : manager.reapExited(0);
    try {
      expect(released).toHaveBeenCalledOnce();
      await failed;
    } finally {
      settleHost(true);
      await killing;
      await failed;
    }
    expect(released).toHaveBeenCalledOnce();
    expect(ptys).toHaveLength(1);
    expect(manager.size()).toBe(0);
  });

  it('does not retry when the failed attempt\'s console host was not ended', async () => {
    const { manager, ptys } = harness([timeout, undefined], { hostEnded: false });
    const first = manager.create({ command: 'cmd.exe', shell: true });
    await expect(manager.finishStart(first, { command: 'cmd.exe', shell: true })).rejects.toThrow('ConPTY output worker never connected');
    expect(ptys).toHaveLength(1);
    expect(manager.size()).toBe(0);
  });

  it('reports a terminal start failure without waiting for unrelated console host cleanup', async () => {
    let waited!: (value: string) => void;
    const waiting = new Promise<string>(resolve => { waited = resolve; });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const queue = vi.spyOn(consoleHosts, 'whenConsoleHostBatchSettled').mockImplementation(() => {
      waited('unrelated cleanup');
      return blocked;
    });
    const { manager } = harness([timeout, undefined], { hostEnded: false });
    const options = { command: 'cmd.exe', shell: true };
    const finished = manager.finishStart(manager.create(options), options)
      .then(() => 'unexpected success', (err: Error) => err.message);
    try {
      expect(await Promise.race([finished, waiting])).toContain('ConPTY output worker never connected');
    } finally {
      release();
      await finished;
      queue.mockRestore();
    }
  });

  it.each([
    ['The output worker failed', 'The output worker failed'],
    [timeout, 'ConPTY output worker never connected'],
  ])('releases a terminal failure before disposal finishes for %s', async (error, message) => {
    const { manager } = harness([error, undefined], { hostEnded: false });
    const options = { command: 'cmd.exe', shell: true };
    const first = manager.create(options);
    let entered!: () => void;
    const disposing = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const originalKill = first.kill.bind(first);
    vi.spyOn(first, 'kill').mockImplementation(async () => { entered(); await blocked; await originalKill(); });
    const failed = vi.fn();
    const result = expect(manager.finishStart(first, options, failed)).rejects.toThrow(message);
    try {
      await disposing;
      expect(failed).toHaveBeenCalledOnce();
    } finally {
      release();
      await result;
    }
  });

  it('waits past node-pty\'s worker disposal bound before the retry spawn', async () => {
    let secondAt = 0;
    const { manager } = harness([timeout, undefined], { onSecondSpawn: () => { secondAt = Date.now(); } });
    const first = manager.create({ command: 'cmd.exe', shell: true });
    const began = Date.now();
    await manager.finishStart(first, { command: 'cmd.exe', shell: true });
    expect(secondAt - began).toBeGreaterThanOrEqual(1_100);
    await manager.kill(first.id);
  });
});
