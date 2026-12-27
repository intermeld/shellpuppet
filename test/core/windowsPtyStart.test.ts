/**
 * A Windows start that fails part-way releases what node-pty had built: the
 * deferred program creation is cancelled, the output worker, both sockets and
 * the pseudoconsole are ended. These drive the wrapper with a stand-in for
 * node-pty's agent module; `test/integration/failed-start.test.ts` drives the
 * real one. The rest cover what the same wrapper decides and listens to: the
 * list of pids node-pty's kill ends, which is empty and found with no helper
 * started (and in `test/integration/kill-reused-pid.test.ts` with real
 * terminals), a resize that arrives after the program has ended (and in
 * `test/integration/resize-before-first-output.test.ts` with a real one), a
 * live terminal's streams and the exit code node-pty records.
 */

import type { ChildProcess } from 'node:child_process';
import { channel, subscribe, unsubscribe } from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { releaseFailedStarts, wrapIfKnownVersion, wrapWindowsPtyAgent } from '../../src/core/windowsPtyStart.js';
import type { AgentModule, HalfBuiltAgent } from '../../src/core/windowsPtyStart.js';

type StandInAgent = HalfBuiltAgent & { started?: true; describe(): string };

/** Where the stand-in's start fails, as node-pty's can: or not at all. */
type FailAt = 'input pipe' | 'nowhere';

/**
 * A stand-in agent module whose constructor sets node-pty's fields in
 * node-pty's order, failing where told. The connection timer is real and
 * short, so a test can tell whether the release cleared it, and the half-built
 * agent is captured so its deferred connection can be read afterwards.
 */
function standInModule(failAt: FailAt): { module: AgentModule; events: string[]; built: () => StandInAgent | null } {
  const events: string[] = [];
  const built: StandInAgent[] = [];
  function WindowsPtyAgent(this: StandInAgent): void {
    built.push(this);
    this._useConptyDll = false;
    this._ptyNative = { kill: (pty, dll) => events.push(`native kill ${String(pty)} ${String(dll)}`) };
    this._pty = 7;
    this._outSocket = {
      on: (event) => events.push(`output socket listens for ${event}`),
      destroy: () => events.push('output socket destroyed'),
    };
    this._conoutSocketWorker = {
      _worker: {
        on: (event) => events.push(`worker listens for ${event}`),
        terminate: () => events.push('worker terminated'),
      },
    };
    this._pendingPtyInfo = { pty: this._pty };
    this._connectionTimeout = setTimeout(() => events.push('connection timer fired'), 25);
    if (failAt === 'input pipe') throw new Error("EPERM: operation not permitted, open '\\\\.\\pipe\\conpty-1-in'");
    this._inSocket = { destroy: () => events.push('input socket destroyed') };
    this.started = true;
  }
  (WindowsPtyAgent.prototype as { describe(): string }).describe = function describe(): string {
    return 'agent';
  };
  return { module: { WindowsPtyAgent } as unknown as AgentModule, events, built: () => built[0] ?? null };
}

function construct(module: AgentModule): StandInAgent {
  const Agent = module.WindowsPtyAgent as unknown as new () => StandInAgent;
  return new Agent();
}

describe('wrapWindowsPtyAgent', () => {
  it('releases the worker, its socket and the pseudoconsole when the input pipe cannot be opened', async () => {
    const standIn = standInModule('input pipe');
    wrapWindowsPtyAgent(standIn.module);

    expect(() => construct(standIn.module)).toThrow('EPERM');
    expect(standIn.events).toEqual([
      'worker listens for error',
      'worker terminated',
      'output socket listens for error',
      'output socket destroyed',
      'native kill 7 false',
    ]);
    // The deferred connection is cancelled, so a worker that became ready now
    // could not run it; the timer it armed is cleared, which the short real
    // timer above would prove by firing.
    expect(standIn.built()?._pendingPtyInfo).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(standIn.events).not.toContain('connection timer fired');
  });

  it('leaves a start that succeeds as node-pty built it', () => {
    const standIn = standInModule('nowhere');
    const prototype = standIn.module.WindowsPtyAgent.prototype;
    wrapWindowsPtyAgent(standIn.module);

    const agent = construct(standIn.module);
    expect(agent.started).toBe(true);
    expect(agent.describe()).toBe('agent');
    // The module still reports node-pty's own prototype, as it did before.
    expect(standIn.module.WindowsPtyAgent.prototype).toBe(prototype);
    expect(agent).toBeInstanceOf(standIn.module.WindowsPtyAgent);
    expect(standIn.events).toEqual([]);
    expect(agent._pendingPtyInfo).toEqual({ pty: 7 });
  });

  it('replaces the list of pids a kill ends with an empty one', async () => {
    const { module } = standInModule('nowhere');
    const prototype = module.WindowsPtyAgent.prototype;
    // node-pty's own lists a console by the program's pid, or returns that pid.
    const nodePtys = (): Promise<number[]> => Promise.resolve([42]);
    prototype._getConsoleProcessList = nodePtys;
    wrapWindowsPtyAgent(module);

    expect(prototype._getConsoleProcessList).not.toBe(nodePtys);
    expect(await prototype._getConsoleProcessList()).toEqual([]);
  });

  it('wraps a module once', () => {
    const { module } = standInModule('nowhere');
    wrapWindowsPtyAgent(module);
    const first = module.WindowsPtyAgent;
    wrapWindowsPtyAgent(module);
    expect(module.WindowsPtyAgent).toBe(first);
  });
});

describe('wrapIfKnownVersion', () => {
  it('leaves another node-pty version alone, without loading its module', () => {
    const { module } = standInModule('input pipe');
    const original = module.WindowsPtyAgent;
    let loaded = false;

    const result = wrapIfKnownVersion('1.2.0-beta.17', () => {
      loaded = true;
      return module;
    });

    expect(result).toBe(false);
    expect(loaded).toBe(false);
    expect(module.WindowsPtyAgent).toBe(original);
  });
});

describe('releaseFailedStarts', () => {
  it('wraps the installed node-pty, the version it was written against', () => {
    // Fails when node-pty changes version: read the new windowsPtyAgent.js and
    // check the fields the wrapper releases before moving the pin.
    expect(releaseFailedStarts()).toBe(true);
  });

  it('finishes a normal exit after the last output even if a client keeps the DLL host open', async () => {
    expect(releaseFailedStarts()).toBe(true);
    const require = createRequire(import.meta.url);
    const { WindowsPtyAgent } = require('node-pty/lib/windowsPtyAgent.js') as {
      WindowsPtyAgent: { prototype: { _$onProcessExit(this: unknown, code: number): void } };
    };
    const destroy = vi.fn();
    const output = Object.assign(new EventEmitter(), { destroy, allowHalfOpen: false });
    const agent = { _useConptyDll: true, _outSocket: output, _exitCode: undefined };
    vi.useFakeTimers();
    try {
      WindowsPtyAgent.prototype._$onProcessExit.call(agent, 7);
      expect(agent._exitCode).toBe(7);
      expect(output.allowHalfOpen).toBe(true);
      await vi.advanceTimersByTimeAsync(900);
      output.emit('data', 'last line');
      await vi.advanceTimersByTimeAsync(999);
      expect(destroy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(destroy).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});

describe("the list of pids node-pty's kill ends", () => {
  it('is empty, and no helper is forked to find it', async () => {
    expect(releaseFailedStarts()).toBe(true);
    const require = createRequire(import.meta.url);
    const { WindowsPtyAgent } = require('node-pty/lib/windowsPtyAgent.js') as {
      WindowsPtyAgent: { prototype: { _getConsoleProcessList(this: { _innerPid: number }): Promise<number[]> } };
    };
    // Node publishes every child process as it is constructed; node-pty's own
    // method forks its helper inside the call.
    const children: ChildProcess[] = [];
    const capture = (message: unknown): void => {
      children.push((message as { process: ChildProcess }).process);
    };
    subscribe('child_process', capture);
    let listed: Promise<number[]>;
    try {
      listed = WindowsPtyAgent.prototype._getConsoleProcessList.call({ _innerPid: 4321 });
    } finally {
      unsubscribe('child_process', capture);
    }

    expect(children).toEqual([]);
    await expect(listed).resolves.toEqual([]);
    expect(channel('child_process').hasSubscribers).toBe(false);
  });
});

type ResizingAgent = {
  _exitCode?: number;
  _pty?: number;
  _ptyNative?: { resize(pty: number, cols: number, rows: number): void };
};

/** node-pty 1.2.0-beta.18's agent resize, as `lib/windowsPtyAgent.js` has it, recording what reaches the native module. */
function standInResizeModule(): { module: AgentModule; calls: string[] } {
  const calls: string[] = [];
  function WindowsPtyAgent(): void {
    // The tests below call the prototype on agents built field by field.
  }
  (WindowsPtyAgent.prototype as { resize(this: ResizingAgent, cols: number, rows: number): void }).resize = function resize(
    this: ResizingAgent,
    cols: number,
    rows: number,
  ): void {
    if (this._exitCode !== undefined) throw new Error('Cannot resize a pty that has already exited');
    calls.push(`resize pseudoconsole ${String(this._pty)} to ${String(cols)}x${String(rows)}`);
  };
  return { module: { WindowsPtyAgent }, calls };
}

function resizeOn(module: AgentModule, agent: ResizingAgent, cols: number, rows: number): void {
  const { resize } = module.WindowsPtyAgent.prototype;
  if (resize === undefined) throw new Error('the stand-in agent has no resize');
  resize.call(agent, cols, rows);
}

describe('a resize of a terminal whose program node-pty has seen end', () => {
  it('is dropped rather than thrown, and every other resize reaches the terminal', () => {
    const { module, calls } = standInResizeModule();
    wrapWindowsPtyAgent(module);

    expect(() => resizeOn(module, { _pty: 7, _exitCode: 3 }, 100, 30)).not.toThrow();
    resizeOn(module, { _pty: 8 }, 100, 30);
    expect(calls).toEqual(['resize pseudoconsole 8 to 100x30']);
  });

  it("is dropped by the installed node-pty's agent once wrapped", () => {
    // node-pty runs a resize asked for before the terminal's first output from
    // that output's 'data' handler, where a throw reaches no caller.
    expect(releaseFailedStarts()).toBe(true);
    const require = createRequire(import.meta.url);
    const { WindowsPtyAgent } = require('node-pty/lib/windowsPtyAgent.js') as {
      WindowsPtyAgent: { prototype: { resize(this: unknown, cols: number, rows: number): void } };
    };
    const calls: string[] = [];
    const native = {
      resize: (pty: number, cols: number, rows: number): void => {
        calls.push(`native resize ${String(pty)} to ${String(cols)}x${String(rows)}`);
      },
    };
    const ended = { _useConptyDll: false, _pty: 7, _exitCode: 3, _ptyNative: native };
    const live = { _useConptyDll: false, _pty: 8, _ptyNative: native };

    expect(() => WindowsPtyAgent.prototype.resize.call(ended, 100, 30)).not.toThrow();
    WindowsPtyAgent.prototype.resize.call(live, 100, 30);
    expect(calls).toEqual(['native resize 8 to 100x30']);
  });

  // Exit code 0, the commonest, is recorded as `_exitCode: 0`: a guard that
  // tested the code's truth rather than its presence would let node-pty throw.
  it('is dropped when the program ended with code 0', () => {
    const { module, calls } = standInResizeModule();
    wrapWindowsPtyAgent(module);

    expect(() => resizeOn(module, { _pty: 1, _exitCode: 0 }, 100, 30)).not.toThrow();
    expect(calls).toEqual([]);
  });

  it("is dropped by the installed node-pty's agent when the program ended with code 0", () => {
    expect(releaseFailedStarts()).toBe(true);
    const require = createRequire(import.meta.url);
    const { WindowsPtyAgent } = require('node-pty/lib/windowsPtyAgent.js') as {
      WindowsPtyAgent: { prototype: { resize(this: unknown, cols: number, rows: number): void } };
    };
    const calls: string[] = [];
    const native = { resize: (pty: number): void => void calls.push(`native resize ${String(pty)}`) };
    const ended = { _useConptyDll: false, _pty: 9, _exitCode: 0, _ptyNative: native };

    expect(() => WindowsPtyAgent.prototype.resize.call(ended, 100, 30)).not.toThrow();
    expect(calls).toEqual([]);
  });
});

/** A stand-in live terminal: its input socket, output worker and output socket. */
function standInTerminal(): { pty: unknown; sources: EventEmitter[] } {
  const input = new EventEmitter();
  const worker = new EventEmitter();
  const output = new EventEmitter();
  const pty = {
    // node-pty's terminal puts an 'error' listener on its output socket.
    on: (event: string, listener: (error: Error) => void): void => {
      output.on(event, listener);
    },
    _agent: { inSocket: input, _conoutSocketWorker: { _worker: worker } },
  };
  return { pty, sources: [input, worker, output] };
}

describe('listenForTerminalErrors', () => {
  it('attaches nothing while node-pty is not wrapped', async () => {
    // A fresh copy of the module, which has wrapped nothing yet.
    vi.resetModules();
    const fresh = await import('../../src/core/windowsPtyStart.js');
    const { pty, sources } = standInTerminal();

    expect(fresh.listenForTerminalErrors(pty, () => undefined)).toBe(false);
    expect(sources.map((source) => source.listenerCount('error'))).toEqual([0, 0, 0]);

    // The same terminal is listened to on all three once the wrapper is in
    // place, so it is the gate that kept it apart above.
    expect(fresh.releaseFailedStarts()).toBe(true);
    expect(fresh.listenForTerminalErrors(pty, () => undefined)).toBe(true);
    expect(sources.map((source) => source.listenerCount('error'))).toEqual([1, 1, 1]);
  });
});

describe('recordedExitCode', () => {
  it("reads the exit code node-pty records for a terminal's program, only while it is wrapped", async () => {
    // A fresh copy of the module, which has wrapped nothing yet.
    vi.resetModules();
    const fresh = await import('../../src/core/windowsPtyStart.js');
    const ended = { _agent: { exitCode: 3 } };

    expect(fresh.recordedExitCode(ended)).toBeUndefined();
    expect(fresh.releaseFailedStarts()).toBe(true);
    expect(fresh.recordedExitCode(ended)).toBe(3);
    // node-pty's agent reports no code while the program runs.
    expect(fresh.recordedExitCode({ _agent: {} })).toBeUndefined();
  });
});

describe('canReadExitCode', () => {
  it('holds only for a terminal of the wrapped node-pty', async () => {
    // A fresh copy of the module, which has wrapped nothing yet.
    vi.resetModules();
    const fresh = await import('../../src/core/windowsPtyStart.js');
    const terminal = { _agent: {} };

    expect(fresh.canReadExitCode(terminal)).toBe(false);
    expect(fresh.releaseFailedStarts()).toBe(true);
    expect(fresh.canReadExitCode(terminal)).toBe(true);
    expect(fresh.canReadExitCode({})).toBe(false);
  });
});

describe('temporaryResizeReady', () => {
  it('checks the pinned terminal readiness before a temporary native resize', async () => {
    vi.resetModules();
    const fresh = await import('../../src/core/windowsPtyStart.js');
    expect(fresh.releaseFailedStarts()).toBe(true);
    const terminal = { _agent: {}, _isReady: false };
    expect(fresh.temporaryResizeReady(terminal)).toBe(false);
    terminal._isReady = true;
    expect(fresh.temporaryResizeReady(terminal)).toBe(true);
  });
});
