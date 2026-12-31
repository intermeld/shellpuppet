import type { IPty } from 'node-pty';
import type { SessionDeps } from '../../src/core/session.js';
import { releaseFailedStarts } from '../../src/core/windowsPtyStart.js';

/** A socket close and, on Windows, an independently recorded program exit. */
export function syntheticPty(platform: 'win32' | 'linux') {
  const windows = platform === 'win32';
  if (windows && !releaseFailedStarts()) throw new Error('The Windows exit recorder is unavailable.');
  const agent: { exitCode?: number } = {};
  const writes: string[] = [];
  let end!: (code?: number) => void;
  let paint!: (data: string) => void;
  const pty: IPty = {
    // Use our own live pid for signal 0. Both kinds of kill are stubs.
    pid: windows ? process.pid : 0, cols: 120, rows: 34, process: 'synthetic', handleFlowControl: false,
    ...(windows && { _agent: agent }),
    onData(listener) { paint = listener; return { dispose() {} }; },
    onExit(listener) {
      end = code => { listener({ exitCode: code as number }); };
      return { dispose() {} };
    },
    write(data) { writes.push(data.toString()); },
    clear() {}, kill() {}, pause() {}, resume() {}, resize() {},
  };
  const deps: SessionDeps = {
    platform, spawn: () => pty, pidWaitMs: 0, treeKiller: () => Promise.resolve(null),
    registerConsoleHostWindow() {}, queueConsoleHostEnd() {},
  };
  return { deps, writes, end: (code?: number) => end(code), paint: (data: string) => paint(data),
    record: (code: number) => { agent.exitCode = code; } };
}
