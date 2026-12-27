/**
 * A session queues its console host once, through the queue it was given.
 * The stand-in records the call. No process is started: the spawn is a
 * stand-in too, and the platform is the session's, so this runs on every
 * platform. A real POSIX daemon has platform other than Windows and queues
 * nothing.
 */

import { EventEmitter } from 'node:events';
import type { IPty } from 'node-pty';
import { describe, expect, it, vi } from 'vitest';
import { Session } from '../../src/core/session.js';
import { releaseFailedStarts } from '../../src/core/windowsPtyStart.js';
import type { QueuedConsoleHost, SpawnWindow } from '../../src/core/windowsConsoleHost.js';

/** Not a live pid, so a kill probe finds nothing and walks no tree. */
const FAKE_PID = 2_147_483_646;

class FakePty implements IPty {
  readonly pipe = Object.assign(new EventEmitter(), { writableNeedDrain: false });
  _agent?: { _useConptyDll: boolean; inSocket: FakePty['pipe'] };
  readonly input: string[] = [];
  data: (text: string) => void = () => {};
  readonly pid = FAKE_PID;
  readonly cols = 80;
  readonly rows = 24;
  readonly process = 'true';
  handleFlowControl = false;
  private exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;

  onData(listener: (text: string) => void): { dispose(): void } {
    this.data = listener;
    return { dispose(): void {} };
  }

  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } {
    this.exitListener = listener;
    return {
      dispose: (): void => {
        this.exitListener = null;
      },
    };
  }

  resize(): void {}
  clear(): void {}
  write(data: string): void { this.input.push(data); }

  /**
   * Does not report an exit. The session's kill path has to queue on its
   * own: an exit from here would hide a missing kill call.
   */
  kill(): void {}

  pause(): void {}
  resume(): void {}

  emitExit(exitCode: number): void {
    this.exitListener?.({ exitCode });
  }
}

function start(platform: NodeJS.Platform, dll = false): {
  session: Session;
  pty: FakePty;
  queued: QueuedConsoleHost[];
  registered: SpawnWindow[];
} {
  const pty = new FakePty();
  if (dll) {
    expect(releaseFailedStarts()).toBe(true);
    pty._agent = { _useConptyDll: true, inSocket: pty.pipe };
  }
  const queued: QueuedConsoleHost[] = [];
  const registered: SpawnWindow[] = [];
  const session = new Session(
    's1',
    { command: 'true', shell: true, cols: 80, rows: 24 },
    {
      platform,
      spawn: () => pty,
      queueConsoleHostEnd: (item) => {
        queued.push(item);
      },
      registerConsoleHostWindow: (_id, window, registeredPlatform) => {
        expect(registeredPlatform).toBe(platform);
        registered.push(window);
      },
      treeKiller: () => Promise.resolve(null),
    },
  );
  return { session, pty, queued, registered };
}

function queuedOnce(queued: readonly QueuedConsoleHost[]): QueuedConsoleHost {
  expect(queued).toHaveLength(1);
  const item = queued[0];
  if (item === undefined) throw new Error('expected one queued console host');
  expect(item.id).toBe('s1');
  expect(item.window.t1).toBeGreaterThanOrEqual(item.window.t0);
  return item;
}

it('answers the split opening request once and the next request as the Windows terminal', async () => {
  const { session, pty } = start('win32', true);
  const seen: string[] = [];
  session.onData(text => seen.push(text));
  try {
    const modes = '\x1b[?1004h\x1b[?9001h';
    pty.data('\x1b[1t\x1b[');
    pty.data('c' + modes + 'hello');
    pty.data('\x1b[c');
    await session.snapshot();
    expect(pty.input).toEqual(['\x1b[?1;2c', '\x1b[?61;6;7;21;22;23;24;28;32;42c']);
    expect(seen.join('')).toBe('\x1b[1t' + modes + 'hello\x1b[c');
  } finally { await session.kill(); }
});

it.each(['linux', 'darwin', 'win32'] as const)('leaves other terminals on %s alone', async platform => {
  const { session, pty } = start(platform, platform !== 'win32');
  const seen: string[] = [];
  session.onData(text => seen.push(text));
  try {
    const data = '\x1b[1t\x1b[c\x1b[?1004h\x1b[?9001h\x1b[6n\x1b[=c\x1b[18t';
    pty.data(data);
    await session.snapshot();
    expect(session.answersTerminalQueries).toBeFalsy();
    expect(seen.join('')).toBe(data);
    expect(pty.input).toEqual([]);
  } finally { await session.kill(); }
});

it('answers split queries at their parser positions, across a resize and a reset', async () => {
  const { session, pty } = start('win32', true);
  try {
    pty.data('a\x1b[6');
    pty.data('nbc\x1b[6n\x1b[?2004h\x1b[?2004$');
    pty.data('p\x1b[?2004l\x1b[?2004$p\x1b[18t');
    await session.resize(95, 35);
    pty.data('\x1bc\x1b[18t\x1b[=0c\x1b[2;8r\x1bP$q');
    pty.data('r\x1b\\');
    await session.snapshot();
    const expected = '\x1b[1;2R\x1b[1;4R\x1b[?2004;1$y\x1b[?2004;2$y\x1b[8;24;80t' +
      '\x1b[8;35;95t\x1bP!|00000000\x1b\\\x1bP1$r2;8r\x1b\\';
    expect(pty.input.join('')).toBe(expected);
    await session['renderer'].serialize();
    await session.resize(85, 30);
    pty.data('\x1b[?u\x1b[>0q\x1bP+q544e\x1b\\\x1b[16t\x1b]11;?\x07\x1b]4;1;?\x07\x1b[?996n');
    await session.snapshot();
    expect(pty.input.join('')).toBe(expected);
  } finally { await session.kill(); }
});

it('does not change a draft, held mail, last input or submit checks for a reply', async () => {
  const { session, pty } = start('win32', true);
  try {
    await session.write('draft', { humanInput: true });
    session['scheduleDraft'] = 'scheduled';
    const hold = session['idleMailHold'] = { since: performance.now(), attempt: {
      line: 'notice', ids: ['m1'], expiresAt: Infinity, typedAtOutput: 0, startedQueued: false, queued: false,
      editRevision: 1, ptyWriteRevision: 1, queuedInputVersion: 1, needsDraft: true, audited: true,
    } };
    const state = () => [session.lastInput(), session['lastInputAt'], session['scheduleDraft'], session['viewerEdit'],
      session['idleMailHold'], session['ptyWriteRevision'], session['writeQueueVersion'], session['inputQueueVersion'],
      session['promptInputRevision'], session.reportInputRevision];
    const before = structuredClone(state());
    const noteInput = vi.spyOn(session['mailReminder'], 'noteInput');
    pty.data('x\x1b[6n');
    await session.snapshot();
    expect(pty.input).toEqual(['draft', '\x1b[1;2R']);
    expect(state()).toEqual(before);
    expect(session['idleMailHold']).toBe(hold);
    expect(noteInput).not.toHaveBeenCalled();
  } finally { await session.kill(); }
});

it('holds replies until the last chunk, ahead of the next queued write', async () => {
  const { session, pty } = start('win32', true);
  try {
    const body = 'x'.repeat(2048);
    session['pauseSubmit'] = async () => {
      pty.data('\x1b[6n\x1b[5n');
      await session.snapshot();
      expect(pty.input).toEqual([body.slice(0, 1024)]);
    };
    await Promise.all([session.write(body), session.write('next')]);
    expect(pty.input.join('')).toBe(body + '\x1b[1;1R\x1b[0nnext');
  } finally { await session.kill(); }
});

it('answers after a bracketed paste while the automatic line still waits for its echo', async () => {
  const { session, pty } = start('win32', true);
  try {
    pty.data('\x1b[?2004h');
    await session.snapshot();
    const body = 'b'.repeat(1200);
    const framed = '\x1b[200~' + body + '\x1b[201~';
    const write = pty.write.bind(pty);
    pty.write = bytes => {
      write(bytes);
      if (bytes === framed) pty.data('\x1b[5n');
      if (bytes === '\x1b[0n') pty.data('echo');
    };
    session['pauseSubmit'] = async () => {
      await session.snapshot();
      expect(pty.input).toEqual([framed, '\x1b[0n']);
      expect(session['scheduleDraft']).toBe(body);
    };
    const result = await session.writeNudge(body + '\r', (screen, phase) => phase === 'before' || screen === 'echo');
    expect(pty.input).toEqual([framed, '\x1b[0n', '\r']);
    expect(result).toBe('sent');
  } finally { await session.kill(); }
});

it('batches a flood, pauses a backed-up PTY and resumes without losing replies', async () => {
  const { session, pty } = start('win32', true);
  try {
    const paused = vi.spyOn(pty, 'pause');
    const resumed = vi.spyOn(pty, 'resume');
    pty.pipe.writableNeedDrain = true;
    pty.data('\x1b[5n'.repeat(20_000));
    await session.snapshot();
    expect(paused).toHaveBeenCalledTimes(1);
    expect(resumed).not.toHaveBeenCalled();
    expect(pty.input).toEqual([]);
    pty.pipe.writableNeedDrain = false;
    pty.pipe.emit('drain');
    expect(pty.input.join('')).toBe('\x1b[0n'.repeat(20_000));
    expect(pty.input.length).toBeLessThan(20);
    expect(resumed).toHaveBeenCalledTimes(1);
  } finally { await session.kill(); }
});

describe('a session queues its console host once', () => {
  it('queues once when the program exits', async () => {
    const { session, pty, queued, registered } = start('win32');
    expect(registered).toHaveLength(1);
    expect(registered[0]?.t1).toBeGreaterThanOrEqual(registered[0]?.t0 ?? 0);
    pty.emitExit(0);
    queuedOnce(queued);
    await session.kill();
    expect(queued).toHaveLength(1);
  });

  it('queues once when the session is killed', async () => {
    const { session, queued } = start('win32');
    await session.kill();
    queuedOnce(queued);
  });

  it('queues once when the program exits and the session is then killed', async () => {
    const { session, pty, queued } = start('win32');
    pty.emitExit(0);
    await session.kill();
    queuedOnce(queued);
  });

  it('queues nothing when the session platform is not Windows', async () => {
    const { session, pty, queued, registered } = start('linux');
    expect(registered).toHaveLength(0);
    pty.emitExit(0);
    await session.kill();
    expect(queued).toHaveLength(0);
  });
});
