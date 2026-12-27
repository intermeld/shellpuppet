/**
 * Which console host belongs to a session once it has ended. A stand-in
 * lists processes. No real process is started here.
 * `test/integration/console-host.test.ts` drives the same decisions against
 * a daemon and real console hosts.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  CONSOLE_HOST_COALESCE_MS,
  CONSOLE_HOST_QUERY_TIMEOUT_MS,
  CONSOLE_HOST_SWEEP_MS,
  TRACK_WINDOWS_CONSOLE_HOST,
  createConsoleHostQueue,
  endConsoleHostProcesses,
  listConsoleHosts,
  queryFailureReason,
  queueConsoleHostEnd,
  registerConsoleHostWindow,
} from '../../src/core/windowsConsoleHost.js';
import type { ConsoleHostProcess, QueuedConsoleHost, SpawnWindow } from '../../src/core/windowsConsoleHost.js';

/** What the stand-in for `execFile` last saw. No PowerShell is started. */
const listed = vi.hoisted(() => ({
  timeout: undefined as number | undefined,
  stdout: '',
  endScripts: [] as string[],
  endCommandLengths: [] as number[],
  replyToEnd: undefined as undefined | ((pids: string[], reply: (stdout: string) => void, timeout?: number) => void),
}));

vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => {
    const commandArgs = args[1] as string[];
    const options = args[2] as { timeout?: number } | undefined;
    const callback = args[3] as (error: Error | null, stdout: string) => void;
    const script = commandArgs.join('\n');
    if (script.includes('$proc.Kill()')) {
      listed.endScripts.push(script);
      // Windows quotes arguments containing whitespace and escapes embedded
      // quotes and the backslashes next to them. Include argv[0] and the NUL.
      const command = [String(args[0]), ...commandArgs].map(arg => /[\s"]/.test(arg)
        ? '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/u, '$1$1') + '"' : arg).join(' ');
      listed.endCommandLengths.push(command.length + 1);
      const pids = [...script.matchAll(/\$targetId = (\d+)/g)].map(match => match[1]!);
      if (listed.replyToEnd) listed.replyToEnd(pids, stdout => callback(null, stdout), options?.timeout);
      else callback(null, pids.map(pid => `${pid} 0`).join('\n'));
      return { unref(): void {} };
    }
    listed.timeout = options?.timeout;
    callback(null, listed.stdout);
    return { unref(): void {} };
  },
}));

const daemon = 4000;

function host(overrides: Partial<ConsoleHostProcess> = {}): ConsoleHostProcess {
  return {
    pid: 50,
    parentPid: daemon,
    name: 'conhost.exe',
    creationTime: 1_000,
    ...overrides,
  };
}

const window: SpawnWindow = { t0: 1_000, t1: 1_100 };

function queueTwoEndCommands() {
  const hosts = Array.from({ length: 31 }, (_, i) => host({ pid: i + 1, creationTime: 100 * i }));
  const list = vi.fn(() => Promise.resolve(hosts));
  const settled = vi.fn();
  const queue = createConsoleHostQueue({ parentPid: daemon, coalesceMs: 1, list,
    endBatch: (entries, deadline) => endConsoleHostProcesses(entries.map(entry => entry.host), deadline) });
  for (const h of hosts) queue.push({ id: String(h.pid), window: { t0: h.creationTime, t1: h.creationTime },
    log: vi.fn(), onSettled: settled });
  return { queue, list, settled };
}

function reasonText(meta: Record<string, unknown>): string {
  const reason = meta['reason'];
  return typeof reason === 'string' ? reason : '';
}

describe('createConsoleHostQueue', () => {
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  it('retries only the ended terminal, then counts a remaining host until a later list clears it', async () => {
    vi.useFakeTimers();
    try {
      const list = vi.fn(() => Promise.resolve([host({ name: 'OpenConsole.exe' })]));
      const endProcess = vi.fn();
      const queue = createConsoleHostQueue({ parentPid: daemon, coalesceMs: 1, observeOnly: true, list, endProcess });
      const retryRelease = vi.fn();
      const settled = vi.fn();
      const other = vi.fn();
      queue.push({ id: 'ended', window, log: vi.fn(), retryRelease, onSettled: settled });
      queue.push({ id: 'gone', window: { t0: 2000, t1: 2010 }, log: vi.fn(), retryRelease: other });
      await vi.advanceTimersByTimeAsync(3);
      expect(retryRelease.mock.calls).toEqual([[], []]);
      expect(other).not.toHaveBeenCalled();
      expect(settled.mock.calls).toEqual([[false]]);
      expect(queue.pendingCount).toBe(1);
      await vi.advanceTimersByTimeAsync(CONSOLE_HOST_SWEEP_MS);
      expect(queue.pendingCount).toBe(1);
      list.mockResolvedValue([]);
      await vi.advanceTimersByTimeAsync(CONSOLE_HOST_SWEEP_MS);
      expect(queue.pendingCount).toBe(0);
      expect(retryRelease).toHaveBeenCalledTimes(2);
      expect(settled).toHaveBeenCalledTimes(1);
      expect(endProcess).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('settles two registrations with the same session id against their own windows', async () => {
    vi.useFakeTimers();
    try {
      const list = vi.fn(() => Promise.resolve([host({ pid: 90, creationTime: 2_005 })]));
      const endProcess = vi.fn();
      const queue = createConsoleHostQueue({ parentPid: daemon, coalesceMs: 1, list, endProcess });
      const oldLog = vi.fn();
      const newLog = vi.fn();
      queue.push({ id: 's1', window, log: oldLog });
      queue.push({ id: 's1', window: { t0: 2_000, t1: 2_010 }, log: newLog });
      await vi.advanceTimersByTimeAsync(1);
      expect(list).toHaveBeenCalledOnce();
      expect(oldLog).toHaveBeenCalledWith('info', 'console host not ended',
        { id: 's1', reason: 'no console host was found in the session window' });
      expect(endProcess).toHaveBeenCalledExactlyOnceWith(90, expect.objectContaining({ pid: 90 }));
      expect(newLog).toHaveBeenCalledWith('info', 'console host ended', { id: 's1', pid: 90 });
      expect(queue.pendingCount).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('protects a live neighbour with the same session id as a pending release', async () => {
    vi.useFakeTimers();
    try {
      const endProcess = vi.fn();
      const log = vi.fn();
      const queue = createConsoleHostQueue({ parentPid: daemon, coalesceMs: 1, endProcess,
        list: () => Promise.resolve([host({ creationTime: window.t1 })]),
        knownWindows: () => [{ id: 's1', window: { t0: window.t1 + 2, t1: window.t1 + 12 } }],
      });
      queue.push({ id: 's1', window, log });
      await vi.advanceTimersByTimeAsync(3);
      expect(endProcess).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'console host not ended',
        { id: 's1', pid: 50, reason: 'host near another session window' });
    } finally { vi.useRealTimers(); }
  });

  it('refuses one host shared by two releases with the same id and spawn interval', async () => {
    vi.useFakeTimers();
    try {
      const endProcess = vi.fn();
      const log = vi.fn();
      const queue = createConsoleHostQueue({ parentPid: daemon, coalesceMs: 1, endProcess,
        list: () => Promise.resolve([host()]) });
      queue.push({ id: 's1', window, log });
      queue.push({ id: 's1', window, log });
      await vi.advanceTimersByTimeAsync(3);
      expect(endProcess).not.toHaveBeenCalled();
      expect(log.mock.calls).toEqual(Array<unknown>(2).fill(['warn', 'console host not ended',
        { id: 's1', reason: 'console host belongs to more than one session window' }]));
      expect(queue.pendingCount).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.skipIf(!TRACK_WINDOWS_CONSOLE_HOST)('keeps a replacement registration guarded after the old s1 completes', async () => {
    vi.useFakeTimers();
    const replacement = { t0: 3_010, t1: 3_020 };
    try {
      listed.stdout = '';
      listed.endScripts = [];
      registerConsoleHostWindow('s1', window);
      queueConsoleHostEnd({ id: 's1', window, log: vi.fn(),
        onQuery: () => registerConsoleHostWindow('s1', replacement) });
      await vi.advanceTimersByTimeAsync(CONSOLE_HOST_COALESCE_MS);
      const neighbour = { t0: 3_000, t1: 3_005 };
      const log = vi.fn();
      registerConsoleHostWindow('s2', neighbour);
      listed.stdout = `91 ${String(process.pid)} conhost.exe 3004`;
      queueConsoleHostEnd({ id: 's2', window: neighbour, log });
      await vi.advanceTimersByTimeAsync(3 * CONSOLE_HOST_COALESCE_MS);
      expect(log).toHaveBeenCalledWith('warn', 'console host release unconfirmed',
        { id: 's2', pid: 91, reason: 'host near another session window' });
      expect(listed.endScripts).toEqual([]);
    } finally {
      listed.stdout = '';
      queueConsoleHostEnd({ id: 's1', window: replacement, log: vi.fn() });
      await vi.advanceTimersByTimeAsync(CONSOLE_HOST_COALESCE_MS);
      vi.useRealTimers();
    }
  });

  it('ends only the first host for the touching CI spawn windows', async () => {
    const ended: number[] = [];
    const queue = createConsoleHostQueue({
      parentPid: daemon,
      coalesceMs: 1,
      knownWindows: () => [{ id: 's2', window: { t0: 1_793_499_218_821, t1: 1_793_499_218_842 } }],
      list: () => Promise.resolve([
        host({ pid: 10176, creationTime: 1_793_499_218_803 }),
        host({ pid: 7436, creationTime: 1_793_499_218_824 }),
      ]),
      endProcess: (pid) => { ended.push(pid); },
    });
    // The second s1 start ended at 8821; s2 began at 8821 and remains live.
    queue.push({ id: 's1', window: { t0: 1_793_499_218_797, t1: 1_793_499_218_821 }, log: () => undefined });
    await queue.whenSettled();
    expect(ended).toEqual([10176]);
  });

  it('resolves overlapping windows after one host is claimed', async () => {
    const ended: number[] = [];
    const queue = createConsoleHostQueue({
      parentPid: daemon,
      coalesceMs: 1,
      list: () => Promise.resolve([
        host({ pid: 101, creationTime: 1_020 }),
        host({ pid: 102, creationTime: 1_050 }),
      ]),
      endProcess: (pid) => { ended.push(pid); },
    });
    queue.push({ id: 'a', window: { t0: 1_000, t1: 1_040 }, log: () => undefined });
    queue.push({ id: 'b', window: { t0: 1_010, t1: 1_060 }, log: () => undefined });
    await queue.whenSettled();
    expect(ended).toEqual([101, 102]);
  });

  it('leaves a host shared by two genuinely ambiguous windows alone', async () => {
    const ended: number[] = [];
    const warned: string[] = [];
    const queue = createConsoleHostQueue({
      parentPid: daemon,
      coalesceMs: 1,
      list: () => Promise.resolve([host({ pid: 103, creationTime: 1_020 })]),
      endProcess: (pid) => { ended.push(pid); },
    });
    const log: QueuedConsoleHost['log'] = (_level, _message, meta) => { warned.push(String(meta['reason'])); };
    queue.push({ id: 'a', window: { t0: 1_000, t1: 1_040 }, log });
    queue.push({ id: 'b', window: { t0: 1_010, t1: 1_050 }, log });
    await queue.whenSettled();
    expect(ended).toEqual([]);
    expect(warned).toEqual(Array<string>(2).fill('console host belongs to more than one session window'));
  });

  it('protects a live session at a shared window boundary', async () => {
    const ended: number[] = [];
    const queue = createConsoleHostQueue({
      parentPid: daemon,
      coalesceMs: 1,
      knownWindows: () => [{ id: 'live', window: { t0: 1_020, t1: 1_050 } }],
      list: () => Promise.resolve([host({ pid: 104, creationTime: 1_020 })]),
      endProcess: (pid) => { ended.push(pid); },
    });
    queue.push({ id: 'ended', window: { t0: 1_000, t1: 1_020 }, log: () => undefined });
    await queue.whenSettled();
    expect(ended).toEqual([]);
  });

  it('uses a claimed live host to resolve an ended session', async () => {
    const ended: number[] = [];
    const queue = createConsoleHostQueue({
      parentPid: daemon,
      coalesceMs: 1,
      knownWindows: () => [{ id: 'live', window: { t0: 1_010, t1: 1_030 } }],
      list: () => Promise.resolve([
        host({ pid: 105, creationTime: 1_020 }),
        host({ pid: 106, creationTime: 1_050 }),
      ]),
      endProcess: (pid) => { ended.push(pid); },
    });
    queue.push({ id: 'ended', window: { t0: 1_000, t1: 1_060 }, log: () => undefined });
    await queue.whenSettled();
    expect(ended).toEqual([106]);
  });

  it('leaves a host alone when the overlapping windows have no one-to-one assignment', async () => {
    const ended: number[] = [];
    const queue = createConsoleHostQueue({
      parentPid: daemon,
      coalesceMs: 1,
      knownWindows: () => [
        { id: 'live-a', window: { t0: 1_010, t1: 1_060 } },
        { id: 'live-b', window: { t0: 1_050, t1: 1_060 } },
      ],
      list: () => Promise.resolve([
        host({ pid: 107, creationTime: 1_020 }),
        host({ pid: 108, creationTime: 1_050 }),
      ]),
      endProcess: (pid) => { ended.push(pid); },
    });
    queue.push({ id: 'ended', window: { t0: 1_000, t1: 1_030 }, log: () => undefined });
    await queue.whenSettled();
    expect(ended).toEqual([]);
  });

  it('ends a forced host even when another shared host has no clear owner', async () => {
    const ended: number[] = [];
    const queue = createConsoleHostQueue({
      parentPid: daemon,
      coalesceMs: 1,
      knownWindows: () => [
        { id: 'live-a', window: { t0: 1_000, t1: 1_030 } },
        { id: 'live-b', window: { t0: 1_010, t1: 1_030 } },
      ],
      list: () => Promise.resolve([
        host({ pid: 109, creationTime: 1_020 }),
        host({ pid: 110, creationTime: 1_050 }),
      ]),
      endProcess: (pid) => { ended.push(pid); },
    });
    queue.push({ id: 'ended', window: { t0: 1_000, t1: 1_060 }, log: () => undefined });
    await queue.whenSettled();
    expect(ended).toEqual([110]);
  });

  it('ends the one host in the window', async () => {
    const ended: number[] = [];
    const queue = createConsoleHostQueue({
      parentPid: daemon,
      coalesceMs: 20,
      list: () => Promise.resolve([host({ pid: 80, creationTime: 1_040 })]),
      endProcess: (pid) => {
        ended.push(pid);
      },
    });
    queue.push({ id: 's', window, log: () => undefined });
    await pause(80);
    expect(ended).toEqual([80]);
  });

  it('ends nothing when the window holds no host, two hosts, the wrong parent or the wrong name', async () => {
    const ended: number[] = [];
    const logs: string[] = [];
    const queue = createConsoleHostQueue({
      parentPid: daemon,
      coalesceMs: 20,
      list: () =>
        Promise.resolve([
          host({ pid: 81, creationTime: 10 }),
          host({ pid: 82, creationTime: 1_010 }),
          host({ pid: 83, creationTime: 1_020 }),
          host({ pid: 84, parentPid: 9, creationTime: 1_040 }),
          host({ pid: 85, name: 'cmd.exe', creationTime: 1_040 }),
          host({ pid: 86, creationTime: window.t1 + 1 }),
        ]),
      endProcess: (pid) => {
        ended.push(pid);
      },
    });
    const item = (id: string): QueuedConsoleHost => ({
      id,
      window,
      log: (_level, _message, meta) => {
        logs.push(reasonText(meta));
      },
    });
    queue.push(item('none-and-two'));
    await queue.whenSettled();
    expect(ended).toEqual([]);
    expect(logs).toEqual(['2 console hosts were created in the session window']);
  });

  it('ends nothing when lists fail or time out, and logs each prompt attempt', async () => {
    const ended: number[] = [];
    const reasons: string[] = [];
    let calls = 0;
    const queue = createConsoleHostQueue({
      parentPid: daemon,
      coalesceMs: 20,
      list: () => {
        calls += 1;
        const timeout = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' });
        return Promise.reject(calls === 1 ? new Error('snapshot failed') : timeout);
      },
      endProcess: (pid) => {
        ended.push(pid);
      },
    });
    const log = (_level: 'info' | 'warn', _message: string, meta: Record<string, unknown>): void => {
      reasons.push(reasonText(meta));
    };
    queue.push({ id: 's1', window, log });
    await queue.whenSettled();
    queue.push({ id: 's2', window, log });
    await queue.whenSettled();
    expect(ended).toEqual([]);
    expect(calls).toBe(6);
    expect(reasons[0]).toMatch(/snapshot failed/);
    expect(reasons[4]).toBe('console host query timed out');
    expect(reasons).toHaveLength(6);
  });

  it('releases every deferred host with one lookup after three timeouts', async () => {
    vi.useFakeTimers();
    try {
      const hosts = Array.from({ length: 48 }, (_, i) => host({ pid: i + 1, creationTime: 1_000 * i }));
      const timeout = Object.assign(new Error('list failed'), { killed: true });
      const list = vi.fn<() => Promise<ConsoleHostProcess[]>>().mockRejectedValue(timeout);
      const endBatch = vi.fn((items: readonly { pid: number }[]) =>
        Promise.resolve(items.map(({ pid }) => ({ pid, error: null }))));
      const resolved = vi.fn();
      const settled = vi.fn();
      const queue = createConsoleHostQueue({ parentPid: daemon, coalesceMs: 1, list, endBatch, resolved });
      for (const entry of hosts) {
        queue.push({ id: String(entry.pid), window: { t0: entry.creationTime, t1: entry.creationTime },
          log: vi.fn(), onSettled: settled });
      }
      await vi.advanceTimersByTimeAsync(3);
      expect(list).toHaveBeenCalledTimes(3);
      expect(settled.mock.calls).toEqual(hosts.map(() => [false]));
      expect(resolved).not.toHaveBeenCalled();
      list.mockResolvedValue(hosts);
      await vi.advanceTimersByTimeAsync(119_999);
      expect(endBatch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(list).toHaveBeenCalledTimes(4);
      expect(endBatch.mock.calls.flatMap(([items]) => items)).toEqual(hosts.map(h => ({ pid: h.pid, host: h })));
      expect(resolved).toHaveBeenCalledTimes(hosts.length);
      expect(settled).toHaveBeenCalledTimes(hosts.length);
      expect(queue.pendingCount).toBe(0);
      await vi.advanceTimersByTimeAsync(240_000);
      expect(list).toHaveBeenCalledTimes(4);
    } finally { vi.useRealTimers(); }
  });

  it('refuses a deferred host near a live window and warns once', async () => {
    vi.useFakeTimers();
    try {
      const list = vi.fn<() => Promise<ConsoleHostProcess[]>>().mockRejectedValue(new Error('busy'));
      const endProcess = vi.fn();
      const log = vi.fn();
      const queue = createConsoleHostQueue({
        parentPid: daemon, coalesceMs: 1, list, endProcess,
        knownWindows: () => [{ id: 'live', window: { t0: 1_105, t1: 1_150 } }],
      });
      queue.push({ id: 'ended', window, log });
      await vi.advanceTimersByTimeAsync(3);
      list.mockResolvedValue([host({ creationTime: window.t1 })]);
      await vi.advanceTimersByTimeAsync(360_000);
      expect(list).toHaveBeenCalledTimes(4);
      expect(log).toHaveBeenCalledWith('warn', 'console host not ended',
        { id: 'ended', pid: 50, reason: 'host near another session window' });
      expect(log).toHaveBeenCalledTimes(4);
      expect(endProcess).not.toHaveBeenCalled();
      expect(queue.pendingCount).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('uses one lookup for a backlog and fits each checked end on a Windows command line', async () => {
    vi.useFakeTimers();
    try {
      // The largest Windows PID has ten digits. Exercise the helper with
      // an even wider integer timestamp than Windows can supply.
      const hosts = Array.from({ length: 61 }, (_, i) =>
        host({ pid: 4_294_967_295 - i, creationTime: -8_640_000_000_000_000 + i * 100 }));
      const list = vi.fn<() => Promise<ConsoleHostProcess[]>>().mockRejectedValue(new Error('busy'));
      const queue = createConsoleHostQueue({ parentPid: daemon, coalesceMs: 1, list,
        endBatch: entries => endConsoleHostProcesses(entries.map(({ host: h }) => h)),
      });
      const ended = vi.fn();
      for (const h of hosts) queue.push({ id: String(h.pid),
        window: { t0: h.creationTime, t1: h.creationTime }, log: ended });
      await vi.advanceTimersByTimeAsync(3);
      listed.endCommandLengths = [];
      list.mockResolvedValue(hosts);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(list).toHaveBeenCalledTimes(4);
      expect(Math.max(...listed.endCommandLengths)).toBeLessThanOrEqual(32_767);
      expect(listed.endCommandLengths.length).toBeGreaterThan(1);
      expect(ended.mock.calls.filter(([, message]) => message === 'console host ended')).toHaveLength(hosts.length);
      expect(queue.pendingCount).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('settles the first command and retries its failure while the last command is outstanding', async () => {
    vi.useFakeTimers();
    try {
      let finishLast!: () => void;
      const commands: string[][] = [];
      listed.replyToEnd = (pids, reply) => {
        commands.push(pids);
        if (pids.length === 30) reply(pids.map((pid, i) => pid + (i === 0 ? ' 1 busy' : ' 0')).join('\n'));
        else if (pids[0] === '31') finishLast = () => reply('31 0');
        else reply('1 0');
      };
      const { queue, list, settled } = queueTwoEndCommands();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledTimes(29);
      expect(queue.pendingCount).toBe(2);
      const stop = queue.sweepOnStop(Date.now() + 5_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(list).toHaveBeenCalledTimes(2);
      expect(commands.map(pids => pids.length)).toEqual([30, 1, 1]);
      expect(queue.pendingCount).toBe(1);
      finishLast();
      await stop;
      expect(settled.mock.calls).toEqual(Array<unknown>(31).fill([true]));
      expect(queue.pendingCount).toBe(0);
    } finally { listed.replyToEnd = undefined; vi.useRealTimers(); }
  });

  it.each([4, 5, 6])('checks the active stop budget when an older command finishes after %i ms', async elapsed => {
    vi.useFakeTimers();
    try {
      let finishFirst!: () => void;
      const timeouts: (number | undefined)[] = [];
      listed.replyToEnd = (pids, reply, timeout) => {
        timeouts.push(timeout);
        const finish = () => reply(pids.map(pid => pid + ' 0').join('\n'));
        if (pids.length === 30) finishFirst = finish;
        else finish();
      };
      const { queue, settled } = queueTwoEndCommands();
      await vi.advanceTimersByTimeAsync(1);
      const stopped = queue.sweepOnStop(Date.now() + 5);
      await vi.advanceTimersByTimeAsync(elapsed);
      finishFirst();
      await stopped;
      await queue.whenSettled();
      expect(timeouts).toEqual(elapsed < 5 ? [20_000, 1] : [20_000]);
      expect(queue.pendingCount).toBe(elapsed < 5 ? 0 : 1);
      expect(settled.mock.calls.filter(([ok]) => ok)).toHaveLength(elapsed < 5 ? 31 : 30);
    } finally { listed.replyToEnd = undefined; vi.useRealTimers(); }
  });

  it('counts coalescing, in-flight and deferred releases until their own ends finish', async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const list = vi.fn(() => Promise.resolve([host()]));
      const endProcess = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('busy'));
      const queue = createConsoleHostQueue({ parentPid: daemon, coalesceMs: 1, list, endProcess });
      queue.push({ id: 's1', window, log: vi.fn() });
      expect(queue.pendingCount).toBe(1);
      await vi.advanceTimersByTimeAsync(3);
      expect(queue.pendingCount).toBe(1);
      // Each failed sweep waits another full interval for the same release.
      await vi.advanceTimersByTimeAsync(240_000);
      expect(endProcess).toHaveBeenCalledTimes(5);
      expect(queue.pendingCount).toBe(1);
      endProcess.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(queue.pendingCount).toBe(1);
      finish();
      await queue.whenSettled();
      expect(queue.pendingCount).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('stops waiting for an in-flight lookup at the deadline and starts no late sweep', async () => {
    vi.useFakeTimers();
    try {
      let fail!: (error: Error) => void;
      const list = vi.fn(() => new Promise<ConsoleHostProcess[]>((_resolve, reject) => { fail = reject; }));
      const queue = createConsoleHostQueue({ parentPid: daemon, coalesceMs: 1, list, endProcess: vi.fn() });
      queue.push({ id: 's1', window, log: vi.fn() });
      await vi.advanceTimersByTimeAsync(1);
      const stopped = vi.fn();
      const done = queue.sweepOnStop(Date.now() + 37).then(stopped);
      await vi.advanceTimersByTimeAsync(36);
      expect(stopped).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await done;
      fail(new Error('late failure'));
      await vi.advanceTimersByTimeAsync(240_000);
      expect(list).toHaveBeenCalledTimes(1);
      expect(queue.pendingCount).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it.each(['complete', 'expire'])('schedules the first successor release when the outgoing sweep can %s', async outcome => {
    vi.useFakeTimers();
    try {
      let reply!: (hosts: ConsoleHostProcess[]) => void;
      const list = vi.fn<() => Promise<ConsoleHostProcess[]>>().mockResolvedValue([])
        .mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
      const queue = createConsoleHostQueue({ parentPid: daemon, list, endProcess: vi.fn(), coalesceMs: 1 });
      queue.push({ id: 's1', window, log: vi.fn() });
      const stopped = queue.sweepOnStop(Date.now() + 5);
      const settled = vi.fn();
      queue.push({ id: 's1', window: { ...window }, log: vi.fn(), onSettled: settled });
      if (outcome === 'expire') await vi.advanceTimersByTimeAsync(5);
      reply([]);
      await stopped;
      expect(list).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await queue.whenSettled();
      expect(settled).toHaveBeenCalledExactlyOnceWith(true);
      expect(list).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('joins overlapping final sweeps and wakes both waiters at the earliest deadline', async () => {
    vi.useFakeTimers();
    try {
      let reply!: (hosts: ConsoleHostProcess[]) => void;
      const list = vi.fn(() => new Promise<ConsoleHostProcess[]>(resolve => { reply = resolve; }));
      const endProcess = vi.fn();
      const queue = createConsoleHostQueue({ parentPid: daemon, list, endProcess });
      const start = Date.now();
      queue.push({ id: 's1', window, log: vi.fn() });
      const returned = vi.fn();
      const first = queue.sweepOnStop(start + 50).then(returned);
      await vi.advanceTimersByTimeAsync(2);
      const second = queue.sweepOnStop(start + 10).then(returned);
      await vi.advanceTimersByTimeAsync(7);
      expect(returned).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(returned).toHaveBeenCalledTimes(2);
      reply([host()]);
      await Promise.all([first, second, queue.whenSettled()]);
      expect(list).toHaveBeenCalledOnce();
      expect(endProcess).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('leaves a ready release pending when stop has already spent its budget', async () => {
    vi.useFakeTimers();
    try {
      const list = vi.fn(() => Promise.resolve([host()]));
      const endProcess = vi.fn();
      const queue = createConsoleHostQueue({ parentPid: daemon, list, endProcess });
      queue.push({ id: 's1', window, log: vi.fn() });
      await queue.sweepOnStop(Date.now());
      await vi.advanceTimersByTimeAsync(240_000);
      expect(list).not.toHaveBeenCalled();
      expect(endProcess).not.toHaveBeenCalled();
      expect(queue.pendingCount).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it('uses the remaining time for a failed end while another end in its batch is blocked', async () => {
    vi.useFakeTimers();
    try {
      let fail!: (error: Error) => void;
      let unblock!: () => void;
      const endProcess = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
        .mockImplementationOnce(() => new Promise(resolve => { unblock = resolve; }));
      const hosts = [host({ pid: 71 }), host({ pid: 72, creationTime: 2_000 })];
      const list = vi.fn(() => Promise.resolve(hosts));
      const queue = createConsoleHostQueue({ parentPid: daemon, coalesceMs: 1, list, endProcess });
      queue.push({ id: 'a', window, log: vi.fn() });
      queue.push({ id: 'b', window: { t0: 2_000, t1: 2_010 }, log: vi.fn() });
      await vi.advanceTimersByTimeAsync(1);
      const stopped = queue.sweepOnStop(Date.now() + 100);
      fail(new Error('busy'));
      await vi.advanceTimersByTimeAsync(100);
      await stopped;
      expect(list).toHaveBeenCalledTimes(2);
      expect(queue.pendingCount).toBe(1);
      unblock();
      await queue.whenSettled();
      expect(queue.pendingCount).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('gives a final lookup the remaining time and starts no end from a late answer', async () => {
    vi.useFakeTimers();
    try {
      let reply!: (hosts: ConsoleHostProcess[]) => void;
      const list = vi.fn(() => new Promise<ConsoleHostProcess[]>(resolve => { reply = resolve; }));
      const endProcess = vi.fn();
      const queue = createConsoleHostQueue({ parentPid: daemon, list, endProcess });
      queue.push({ id: 's1', window, log: vi.fn() });
      const stopped = queue.sweepOnStop(Date.now() + 23);
      await vi.advanceTimersByTimeAsync(23);
      await stopped;
      reply([host()]);
      await queue.whenSettled();
      expect(list).toHaveBeenCalledExactlyOnceWith(daemon, 23);
      expect(endProcess).not.toHaveBeenCalled();
      expect(queue.pendingCount).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it('includes a lookup that failed during stop in the final sweep', async () => {
    vi.useFakeTimers();
    try {
      let fail!: (error: Error) => void;
      const list = vi.fn<() => Promise<ConsoleHostProcess[]>>().mockResolvedValue([host()])
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
      const endProcess = vi.fn();
      const queue = createConsoleHostQueue({ parentPid: daemon, coalesceMs: 1, list, endProcess });
      queue.push({ id: 's1', window, log: vi.fn() });
      await vi.advanceTimersByTimeAsync(1);
      const stopped = queue.sweepOnStop(Date.now() + 100);
      fail(new Error('busy'));
      await stopped;
      await vi.advanceTimersByTimeAsync(240_000);
      expect(list).toHaveBeenCalledTimes(2);
      expect(endProcess).toHaveBeenCalledOnce();
      expect(queue.pendingCount).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each(['lookup', 'end'] as const)('shares the final lookup with a late %s failure while another release is ready', async stage => {
    vi.useFakeTimers();
    try {
      let fail!: (error: Error) => void;
      const blocked = new Promise<never>((_resolve, reject) => { fail = reject; });
      const hosts = [host({ pid: 71 }), host({ pid: 72, creationTime: 2_000 })];
      const list = vi.fn<() => Promise<ConsoleHostProcess[]>>().mockResolvedValue(hosts);
      const endProcess = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
      if (stage === 'lookup') list.mockReturnValueOnce(blocked);
      else endProcess.mockReturnValueOnce(blocked);
      const queue = createConsoleHostQueue({ parentPid: daemon, coalesceMs: 1, list, endProcess });
      const first = vi.fn();
      const second = vi.fn();
      queue.push({ id: 'a', window, log: first });
      await vi.advanceTimersByTimeAsync(1);
      queue.push({ id: 'b', window: { t0: 2_000, t1: 2_010 }, log: second });
      const stopped = queue.sweepOnStop(Date.now() + 5_000);
      await vi.advanceTimersByTimeAsync(1);
      expect(second).toHaveBeenCalledWith('info', 'console host ended', { id: 'b', pid: 72 });
      expect(queue.pendingCount).toBe(1);
      fail(new Error('busy'));
      await stopped;
      expect(first).toHaveBeenCalledWith('info', 'console host ended', { id: 'a', pid: 71 });
      expect(list).toHaveBeenCalledTimes(2);
      expect(queue.pendingCount).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('lists once for several sessions ended together, and ends each session host', async () => {
    let calls = 0;
    const ended: number[] = [];
    const queue = createConsoleHostQueue({
      parentPid: daemon,
      coalesceMs: 40,
      list: () => {
        calls += 1;
        return Promise.resolve([
          host({ pid: 91, creationTime: 1_050 }),
          host({ pid: 92, creationTime: 2_050 }),
        ]);
      },
      endProcess: (pid) => {
        ended.push(pid);
      },
    });
    queue.push({ id: 'a', window, log: () => undefined });
    queue.push({ id: 'b', window: { t0: 2_000, t1: 2_100 }, log: () => undefined });
    await pause(120);
    expect(calls).toBe(1);
    expect(ended).toEqual([91, 92]);
  });

  it('uses the production window, coalescing and timeout', async () => {
    expect(CONSOLE_HOST_COALESCE_MS).toBe(300);
    expect(CONSOLE_HOST_QUERY_TIMEOUT_MS).toBe(45_000);

    listed.timeout = undefined;
    listed.stdout = '';
    await listConsoleHosts(daemon);
    expect(listed.timeout).toBe(CONSOLE_HOST_QUERY_TIMEOUT_MS);

    // No coalescing is passed in, so the default above is used. The daemon's
    // own queue is driven the same way where it is switched on.
    vi.useFakeTimers();
    const kills = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const ended: number[] = [];
      const queue = createConsoleHostQueue({
        parentPid: daemon,
        list: () =>
          Promise.resolve([
            host({ pid: 70, creationTime: window.t1 }),
            host({ pid: 71, creationTime: window.t1 + 1 }),
          ]),
        endProcess: (pid) => {
          ended.push(pid);
        },
      });
      queue.push({ id: 'defaults', window, log: () => undefined });
      await vi.advanceTimersByTimeAsync(CONSOLE_HOST_COALESCE_MS - 1);
      expect(ended).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(ended).toEqual([70]);

      if (TRACK_WINDOWS_CONSOLE_HOST) {
        const edge = window.t1;
        listed.timeout = undefined;
        listed.stdout = [
          `70 ${String(process.pid)} conhost.exe ${String(edge)}`,
          `71 ${String(process.pid)} conhost.exe ${String(edge + 1)}`,
        ].join('\n');
        kills.mockClear();
        listed.endScripts = [];
        queueConsoleHostEnd({ id: 'daemon', window, log: () => undefined });
        await vi.advanceTimersByTimeAsync(CONSOLE_HOST_COALESCE_MS - 1);
        expect(listed.timeout).toBeUndefined();
        expect(kills).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(listed.timeout).toBe(CONSOLE_HOST_QUERY_TIMEOUT_MS);
        // Even a console host created exactly at the edge can belong to
        // another process. The daemon may only observe it.
        expect(kills).not.toHaveBeenCalled();
        expect(listed.endScripts).toEqual([]);
        listed.stdout = '';
        await vi.advanceTimersByTimeAsync(CONSOLE_HOST_COALESCE_MS);

        const other: SpawnWindow = { t0: 2_000, t1: 2_100 };
        listed.stdout = [
          `70 ${String(process.pid)} conhost.exe ${String(edge)}`,
          `71 ${String(process.pid)} conhost.exe ${String(other.t1)}`,
        ].join('\n');
        listed.endScripts = [];
        const first = vi.fn();
        const second = vi.fn();
        queueConsoleHostEnd({ id: 'batch-a', window, log: () => undefined, onSettled: first });
        queueConsoleHostEnd({ id: 'batch-b', window: other, log: () => undefined, onSettled: second });
        await vi.advanceTimersByTimeAsync(3 * CONSOLE_HOST_COALESCE_MS);
        expect(first).toHaveBeenCalledWith(false);
        expect(second).toHaveBeenCalledWith(false);
        expect(listed.endScripts).toEqual([]);
        expect(kills).not.toHaveBeenCalled();
      }
    } finally {
      kills.mockRestore();
      vi.useRealTimers();
    }
  });

  it('treats a killed child or a signal as a timeout, and a message as a failure', () => {
    const killed = Object.assign(new Error('Command failed'), { killed: true });
    expect(queryFailureReason(killed)).toBe('console host query timed out');

    const signalled = Object.assign(new Error('Command failed'), { signal: 'SIGTERM' });
    expect(queryFailureReason(signalled)).toBe('console host query timed out');

    expect(queryFailureReason(new Error('the helper timed out'))).toBe(
      'console host query failed: the helper timed out',
    );
  });

  it('resolves when the batch has listed and ended, and not before', async () => {
    let resolveList: (hosts: readonly ConsoleHostProcess[]) => void = () => undefined;
    const ended: number[] = [];
    const queue = createConsoleHostQueue({
      parentPid: daemon,
      coalesceMs: 20,
      list: () =>
        new Promise((resolve) => {
          resolveList = resolve;
        }),
      endProcess: (pid) => {
        ended.push(pid);
      },
    });
    queue.push({ id: 's', window, log: () => undefined });
    let settled = false;
    const done = queue.whenSettled().then(() => {
      settled = true;
    });
    await pause(50);
    expect(settled).toBe(false);
    expect(ended).toEqual([]);
    resolveList([host({ pid: 80, creationTime: 1_040 })]);
    await done;
    expect(settled).toBe(true);
    expect(ended).toEqual([80]);
  });

  it('waits for both batches when their process lists overlap', async () => {
    vi.useFakeTimers();
    const finish: Array<(hosts: readonly ConsoleHostProcess[]) => void> = [];
    const ended: number[] = [];
    try {
      const queue = createConsoleHostQueue({
        parentPid: daemon,
        coalesceMs: 20,
        list: () => new Promise((resolve) => { finish.push(resolve); }),
        endProcess: (pid) => { ended.push(pid); },
      });
      queue.push({ id: 'first', window, log: () => undefined });
      await vi.advanceTimersByTimeAsync(20);
      queue.push({ id: 'second', window: { t0: 2_000, t1: 2_100 }, log: () => undefined });
      await vi.advanceTimersByTimeAsync(20);
      expect(finish).toHaveLength(2);

      let settled = false;
      const done = queue.whenSettled().then(() => { settled = true; });
      finish[0]?.([host({ pid: 80, creationTime: 1_040 })]);
      await vi.advanceTimersByTimeAsync(0);
      expect(ended).toEqual([80]);
      expect(settled).toBe(false);

      finish[1]?.([host({ pid: 81, creationTime: 2_040 })]);
      await done;
      expect(ended).toEqual([80, 81]);
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles only after an asynchronous end has finished', async () => {
    vi.useFakeTimers();
    let release: () => void = () => undefined;
    const ended: number[] = [];
    try {
      const queue = createConsoleHostQueue({
        parentPid: daemon,
        coalesceMs: 10,
        list: () => Promise.resolve([host({ pid: 80, creationTime: 1_040 })]),
        endProcess: (pid) => new Promise<void>((resolve) => {
          ended.push(pid);
          release = resolve;
        }),
      });
      queue.push({ id: 's', window, log: () => undefined });
      await vi.advanceTimersByTimeAsync(10);
      expect(ended).toEqual([80]);
      let settled = false;
      const done = queue.whenSettled().then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      release();
      await done;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
