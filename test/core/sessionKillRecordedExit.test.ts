/**
 * Once node-pty has recorded a program's exit, the pid is already free:
 * the native exit thread closes the process handle before it records the
 * code, and the session's own exit follows about a second later. A tree
 * kill in that gap walks a pid Windows may have given to another process.
 * The other case here is the fail-safe: where node-pty records no code at
 * all, an exit that carries none counts as the program's end, so no pid is
 * walked on its word alone.
 */

import { spawn } from 'node:child_process';
import type { IPty } from 'node-pty';
import { describe, expect, it } from 'vitest';
import type { Logger } from '../../src/core/types.js';
import { readLinuxThreadCount } from '../../src/core/linuxProcess.js';
import { Session } from '../../src/core/session.js';
import type { TreeKiller } from '../../src/core/session.js';
import { releaseFailedStarts } from '../../src/core/windowsPtyStart.js';

type ExitListener = (event: { exitCode: number; signal?: number }) => void;

class FakePty implements IPty {
  readonly cols = 80;
  readonly rows = 24;
  readonly process = 'true';
  handleFlowControl = false;
  /** What `recordedExitCode` reads. Set when node-pty has seen the program end. */
  _agent?: { exitCode?: number; _inSocket?: { destroy(): void }; _conoutSocketWorker?: { dispose(): void } };
  readonly exitListeners: ExitListener[] = [];

  constructor(readonly pid: number) {}
  onData(): { dispose(): void } {
    return { dispose(): void {} };
  }
  onExit(listener: ExitListener): { dispose(): void } {
    this.exitListeners.push(listener);
    return { dispose(): void {} };
  }
  resize(): void {}
  clear(): void {}
  write(): void {}
  kill(): void {}
  pause(): void {}
  resume(): void {}
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A program that stays up until the test ends it. */
function stayingProgram(): { pid: number; stop: () => void } {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 500)'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error('the child did not start');
  return {
    pid,
    stop: (): void => {
      try {
        process.kill(pid);
      } catch {
        // Already gone.
      }
    },
  };
}

const ignore = (): void => undefined;
const quiet: Logger = { debug: ignore, info: ignore, warn: ignore, error: ignore };

describe('a kill once node-pty has recorded the program end', () => {
  it('reads the kernel thread count from injected status content', () => {
    const count = (status: string) => readLinuxThreadCount(42, path => {
      expect(path).toBe('/proc/42/status');
      return status;
    });
    expect(count('Name:\ttest\nThreads:\t3\n')).toBe(3);
    expect(count('Threads:\t1')).toBe(1);
    expect(count('Threads:\t0')).toBe(0);
    expect(count('Name:\ttest')).toBeNull();
    expect(count('Threads:\tunknown')).toBeNull();
    expect(count('Threads:\t1 extra')).toBeNull();
    expect(count('Threads:\t9007199254740993')).toBeNull();
    expect(readLinuxThreadCount(42, () => { throw new Error('unreadable'); })).toBeNull();
  });

  it('keeps a zombie leader live when status reports worker threads', async () => {
    const pty = new FakePty(process.pid);
    pty._agent = { exitCode: 0 };
    const session = new Session('linux-workers', { command: process.execPath, shell: false },
      { platform: 'linux', logger: quiet, spawn: () => pty });
    try {
      const internal = session as unknown as { processAlive: (pid: number, originalTick: string,
        linuxIdentity: { state: string; startTick: string }, readThreads: () => number | null) => boolean };
      const probe = (state: string, status: string | null) =>
        internal.processAlive(process.pid, '123', { state, startTick: '123' }, () => {
          if (status === null) return null;
          return readLinuxThreadCount(process.pid, () => status);
        });
      expect(probe('Z', 'Name:\ttest\nThreads:\t3\n')).toBe(true);
      expect(probe('Z', 'Threads:\t1')).toBe(false);
      expect(probe('Z', 'Name:\ttest')).toBe(true);
      expect(probe('Z', 'Threads:\tunknown')).toBe(true);
      expect(probe('Z', null)).toBe(true);
      expect(probe('X', 'Threads:\t3')).toBe(true);
      expect(probe('X', 'Threads:\t1')).toBe(false);
      expect(internal.processAlive(process.pid, '123', { state: 'Z', startTick: '456' }, () => 3))
        .toBe(false);
    } finally {
      await session.kill();
    }
  });

  it('does not call a Linux zombie or a recycled pid a surviving root', async () => {
    const pty = new FakePty(process.pid);
    pty._agent = { exitCode: 0 };
    const session = new Session('linux-probe', { command: process.execPath, shell: false },
      { platform: 'linux', logger: quiet, spawn: () => pty });
    try {
      const internal = session as unknown as { processAlive: (pid: number, originalTick: string,
        linuxIdentity: { state: string; startTick: string }, readThreads: () => number) => boolean };
      const probe = (state: string, startTick: string) =>
        internal.processAlive(process.pid, '123', { state, startTick }, () => 1);
      expect(probe('Z', '123')).toBe(false);
      expect(probe('X', '123')).toBe(false);
      expect(probe('R', '456')).toBe(false);
      expect(probe('R', '123')).toBe(true);
    } finally {
      await session.kill();
    }
  });

  it('does not walk the pid, which is already free to be given out', async () => {
    expect(releaseFailedStarts()).toBe(true);
    const program = stayingProgram();
    const started = Date.now();
    while (!alive(program.pid)) {
      if (Date.now() - started > 5_000) throw new Error('the child did not stay up');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const walked: number[][] = [];
    const errors: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn() {},
      error(message) {
        errors.push(message);
      },
    };
    const treeKiller: TreeKiller = (pids) => {
      walked.push([...pids]);
      return Promise.resolve(null);
    };
    const pty = new FakePty(program.pid);
    pty._agent = { exitCode: 0 };
    const session = new Session(
      'recorded',
      { command: 'cmd.exe', shell: true },
      {
        platform: 'win32',
        logger,
        spawn: () => pty,
        queueConsoleHostEnd: () => undefined,
        registerConsoleHostWindow: () => undefined,
        treeKiller,
      },
    );

    try {
      expect(session.programEnded).toBe(true);
      await session.kill();
      // A dead stand-in pid is not alive, so the tree walk is skipped whether
      // or not the program-ended guard exists. This pid is live: removing the
      // guard calls the tree killer with it.
      expect(walked).toEqual([]);
      expect(errors.some((message) => message.includes('SURVIVED'))).toBe(false);
      expect(alive(program.pid)).toBe(true);
    } finally {
      program.stop();
    }
  });

  it('finishes the tree walk before releasing either pipe after an output failure', async () => {
    expect(releaseFailedStarts()).toBe(true);
    const program = stayingProgram();
    const pty = new FakePty(program.pid);
    const events: string[] = [];
    const roots: number[] = [];
    pty._agent = {
      _inSocket: { destroy: () => { events.push('input closed'); } },
      _conoutSocketWorker: { dispose: () => { events.push('output disposed'); } },
    };
    let entered!: () => void;
    let finish!: () => void;
    const walking = new Promise<void>(resolve => { entered = resolve; });
    const walked = new Promise<void>(resolve => { finish = resolve; });
    const session = new Session('broken-output', { command: 'cmd.exe', shell: true }, {
      platform: 'win32', logger: quiet, spawn: () => pty,
      registerConsoleHostWindow: ignore, queueConsoleHostEnd: () => { events.push('check queued'); },
      treeKiller: async pids => {
        roots.push(...pids);
        entered();
        await walked;
        events.push('tree walked');
        return null;
      },
    });
    try {
      pty.exitListeners[0]?.({ exitCode: undefined as unknown as number });
      await walking;
      expect(roots).toEqual([program.pid]);
      expect(events).toEqual([]);
      const stopping = session.kill();
      finish();
      await stopping;
      expect(events).toEqual(['tree walked', 'input closed', 'output disposed', 'check queued']);
    } finally {
      finish();
      await session.kill();
      program.stop();
    }
  });

  it('retries the original pipes after a kill even if the recorded pid now belongs to a neighbour', async () => {
    expect(releaseFailedStarts()).toBe(true);
    const events: string[] = [];
    const pty = new FakePty(process.pid);
    const streams = (name: string) => ({
      exitCode: 0,
      _inSocket: { destroy() { events.push(`${name} input`); } },
      _conoutSocketWorker: {
        dispose() { events.push(`${name} drain`); },
        _worker: { on() {}, terminate() { events.push(`${name} stop`); return Promise.resolve(0); } },
      },
    });
    pty._agent = streams('ended');
    let retry: (() => void) | undefined;
    const session = new Session('ended', { command: 'cmd.exe' }, {
      platform: 'win32', spawn: () => pty, registerConsoleHostWindow: ignore,
      queueConsoleHostEnd: item => { retry = item.retryRelease; },
      treeKiller: () => { throw new Error('the program has ended'); },
    });
    await session.kill();
    expect(events).toEqual(['ended input', 'ended drain']);
    pty._agent = streams('neighbour');
    retry?.();
    expect(events).toEqual(['ended input', 'ended drain', 'ended input', 'ended stop']);
  });

  it('walks no pid on the word of an exit with no code, where node-pty records none', async () => {
    expect(releaseFailedStarts()).toBe(true);
    const program = stayingProgram();
    const started = Date.now();
    while (!alive(program.pid)) {
      if (Date.now() - started > 5_000) throw new Error('the child did not stay up');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const walked: number[][] = [];
    const treeKiller: TreeKiller = (pids) => {
      walked.push([...pids]);
      return Promise.resolve(null);
    };
    // No `_agent`: as with a node-pty this wrapper does not know, nothing
    // records a code, so an exit with no code is the program's end.
    const pty = new FakePty(program.pid);
    const session = new Session(
      'unrecorded',
      { command: 'cmd.exe', shell: true },
      {
        platform: 'win32',
        logger: quiet,
        spawn: () => pty,
        queueConsoleHostEnd: () => undefined,
        registerConsoleHostWindow: () => undefined,
        treeKiller,
      },
    );
    pty.exitListeners[0]?.({ exitCode: undefined as unknown as number, signal: undefined });

    try {
      expect(session.exited).toBe(true);
      expect(session.exitCode).toBeNull();
      expect(session.programEnded).toBe(true);
      await session.kill();
      expect(walked).toEqual([]);
      expect(alive(program.pid)).toBe(true);
    } finally {
      program.stop();
    }
  });
});
