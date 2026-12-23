import type { IPty } from 'node-pty';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { Session } from '../../src/core/session.js';
import type { NudgeVerdict } from '../../src/core/nudge.js';
import { terminalReportKind } from '../../src/daemon/terminalReports.js';

class InputPty implements IPty {
  readonly pid = 0;
  readonly cols = 120;
  readonly rows = 34;
  readonly process = 'stand-in';
  handleFlowControl = false;
  readonly writes: string[] = [];
  onData(): { dispose(): void } { return { dispose(): void {} }; }
  onExit(): { dispose(): void } { return { dispose(): void {} }; }
  resize(): void {}
  clear(): void {}
  write(data: string): void { this.writes.push(data); }
  kill(): void {}
  pause(): void {}
  resume(): void {}
}

async function pending(settleMs: number): Promise<{
  session: Session; pty: InputPty; read: (verdict: NudgeVerdict) => void;
}> {
  const pty = new InputPty();
  const session = new Session('pending-clear', { command: process.execPath, shell: false, agent: 'claude' }, {
    platform: 'linux', spawn: () => pty, pendingNudgeSettleMs: settleMs,
  });
  const read = (verdict: NudgeVerdict): void => {
    (session as unknown as { pendingComposerVerdict: () => NudgeVerdict }).pendingComposerVerdict = () => verdict;
  };
  const bodyWriteAttempt = vi.fn();
  expect(await session.writeNudgeWithReason('fixed body\r', (_screen, phase) => phase === 'before',
    undefined, undefined, false, undefined, bodyWriteAttempt))
    .toEqual({ outcome: 'aborted', reason: 'line-not-seen' });
  expect(bodyWriteAttempt).toHaveBeenCalledTimes(1);
  expect(session.nudgePendingLine()).toBe('fixed body');
  expect(pty.writes).toEqual(['fixed body']);
  return { session, pty, read };
}

it('does not report a body write when the prewrite renderer wait times out', async () => {
  const pty = new InputPty();
  const session = new Session('prewrite-timeout', { command: process.execPath, shell: false, agent: 'claude' }, {
    platform: 'linux', spawn: () => pty,
  });
  const bodyWriteAttempt = vi.fn();
  vi.spyOn(session as unknown as { renderedBefore: (deadline: number) => Promise<number | undefined> }, 'renderedBefore')
    .mockResolvedValue(undefined);
  expect(await session.writeNudgeWithReason('fixed body\r', () => true,
    undefined, 'check', false, undefined, bodyWriteAttempt))
    .toEqual({ outcome: 'aborted', reason: 'line-not-seen' });
  expect(bodyWriteAttempt).not.toHaveBeenCalled();
  expect(pty.writes).toEqual([]);
});

it('keeps a pending body through input and an empty reading until the quiet period ends', async () => {
  const { session, read } = await pending(300);
  read({ ready: true });
  await session.write('\x15', { humanInput: true });
  const clearing = session.clearConsumedNudge();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(session.nudgePendingLine()).toBe('fixed body');
  expect(await clearing).toBe(true);
  expect(session.nudgePendingLine()).toBeNull();
}, 10_000);

it('keeps a pending body when a viewer key arrives during its empty-screen check', async () => {
  const { session, read } = await pending(0);
  read({ ready: true });
  let entered!: () => void;
  const checking = new Promise<void>(resolve => { entered = resolve; });
  let finish!: (output: number) => void;
  vi.spyOn(session as unknown as { flushOutputBefore: (deadline: number) => Promise<number | undefined> },
    'flushOutputBefore').mockImplementation(() => {
    entered();
    return new Promise<number>(resolve => { finish = resolve; });
  });
  const clearing = session.clearConsumedNudge();
  await checking;
  await session.write('x', { humanInput: true });
  finish(session.reportOutputRevision);
  expect(await clearing).toBe(false);
  expect(session.nudgePendingLine()).toBe('fixed body');
});

it('stops an unguarded redraw wait as soon as another viewer frame arrives', async () => {
  const { session, pty } = await pending(0);
  await session.write('x', { humanInput: true });
  const clearing = session.clearConsumedNudge();
  await delay(30);
  expect(pty.writes).toEqual(['fixed body', 'x']);
  let writtenAt = Infinity;
  vi.spyOn(pty, 'write').mockImplementation(data => {
    pty.writes.push(data);
    if (data === 'y') writtenAt = performance.now();
  });
  const frameAt = performance.now();
  await session.write('y', { humanInput: true });
  expect(writtenAt - frameAt).toBeLessThan(50);
  expect(await clearing).toBe(false);
  expect(performance.now() - frameAt).toBeLessThan(150);
  expect(session.nudgePendingLine()).toBe('fixed body');
  expect(pty.writes).toEqual(['fixed body', 'x', 'y']);
}, 10_000);

it('answers during five seconds of continuous viewer typing without holding a key', async () => {
  const { session, pty } = await pending(0);
  await session.write('x', { humanInput: true });
  const clearing = session.clearConsumedNudge();
  let answeredAt = Infinity;
  const answer = clearing.then(value => { answeredAt = performance.now(); return value; });
  let writtenAt: number;
  vi.spyOn(pty, 'write').mockImplementation(data => {
    pty.writes.push(data);
    if (data === 'y') writtenAt = performance.now();
  });
  const started = performance.now();
  while (performance.now() - started < 5_000) {
    await delay(100);
    writtenAt = Infinity;
    const frameAt = performance.now();
    await session.write('y', { humanInput: true });
    expect(writtenAt - frameAt).toBeLessThan(50);
  }
  expect(await answer).toBe(false);
  expect(answeredAt - started).toBeLessThan(1_200);
  expect(session.nudgePendingLine()).toBe('fixed body');
}, 10_000);

it('clears after submitted input was seen busy and then positively empty', async () => {
  const { session, pty, read } = await pending(30_000);
  vi.spyOn(session, 'waitForTypedDraft').mockResolvedValue(true);
  vi.spyOn(session, 'nudgeReadyWithLine').mockImplementation(() => !pty.writes.includes('\r'));
  await session.write('person\r', { humanInput: true });
  read({ ready: false, reason: 'busy' });
  expect(await session.clearConsumedNudge()).toBe(false);
  read({ ready: true });
  expect(await session.clearConsumedNudge()).toBe(true);
}, 10_000);

it('never clears while the composer reading stays unknown', async () => {
  const { session, read } = await pending(20);
  read({ ready: false, reason: 'unknown' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await session.clearConsumedNudge()).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await session.clearConsumedNudge()).toBe(false);
  expect(session.nudgePendingLine()).toBe('fixed body');
}, 10_000);

it('keeps a scheduled draft through a terminal report and ordinary input', async () => {
  const { session, pty } = await pending(30_000);
  const focusIn = '\x1b[I';
  expect(terminalReportKind(focusIn)).toBe('focus-in');
  await session.write(focusIn, { terminalReport: true });
  expect(session.nudgePendingLine()).toBe('fixed body');
  await session.write('x');
  expect(await session.writeNudgeWithReason('another prompt\r', () => true)).toBe('wait');
  expect(pty.writes).toEqual(['fixed body', focusIn, 'x']);
}, 10_000);

it('never treats a partly accepted body as safe to submit', async () => {
  const pty = new InputPty();
  let attempts = 0;
  vi.spyOn(pty, 'write').mockImplementation((data) => {
    if (++attempts === 2) throw new Error('input stopped');
    pty.writes.push(data);
  });
  const session = new Session('partial-body', { command: process.execPath, shell: false }, {
    platform: 'linux', spawn: () => pty,
  });
  const body = 'x'.repeat(1_025);
  await expect(session.writeNudgeWithReason(`${body}\r`, () => true)).rejects.toThrow('input stopped');
  expect(session.nudgePendingLine()).toBe(body);
  expect(await session.writeNudgeWithReason(body + '\r', () => true)).toBe('wait');
  expect(pty.writes).toEqual([body.slice(0, 1_024)]);
}, 10_000);
