import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import type { IPty } from 'node-pty';
import { expect, onTestFinished, vi } from 'vitest';
import { Session, type SessionDeps } from '../../src/core/session.js';
import { buildNudge, Mailbox } from '../../src/core/mailbox.js';
import { Daemon } from '../../src/daemon/server.js';
import { NudgeScheduler } from '../../src/daemon/nudgeScheduler.js';
import { eventually } from './helpers.js';
import { claudeTurn } from './nudge-frame.js';

export const batch = { ids: ['m1'], line: buildNudge([{ id: 'm1', from: { id: 'sender', name: 'sender' } }]) };
const sizes = { claude: [120, 34], codex: [194, 101], hermes: [105, 37], grok: [187, 14], agy: [120, 34],
  mimo: [95, 28], qoder: [80, 24], muse: [94, 47], opencode: [120, 34], generic: [80, 24] } as const;

// Run one input against the recording. The renderer, paste delay and submit
// deadline share a clock, so a slow test worker cannot use up the echo wait.
export async function runRecordedInput<T>(input: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  try {
    const result = input();
    let settled = false;
    const finish = () => { settled = true; };
    void result.then(finish, finish);
    // Real work can leave the timer queue empty between two waits.
    while (!settled) {
      await setImmediate();
      if (!settled && vi.getTimerCount()) await vi.advanceTimersToNextTimerAsync();
    }
    return result;
  } finally { vi.useRealTimers(); }
}

export function recordedSession(agent: keyof typeof sizes = 'claude',
  options?: { cols: number; rows: number; waitReady?: boolean; command?: string; args?: string[]; shell?: boolean },
  deps?: Pick<SessionDeps, 'activeMailIds' | 'monotonicNow' | 'platform' | 'powerShellInputOwner' | 'resolvedAgent'>) {
  let dataListener: (data: string) => void = () => {};
  let exitListener: (event: { exitCode: number }) => void = () => {};
  const writes: string[] = [];
  const observed: { write(data: string): void } = { write() {} };
  const [cols, rows] = sizes[agent];
  const pty = {
    pid: 0, cols: options?.cols ?? cols, rows: options?.rows ?? rows,
    process: 'nudge-recorder', handleFlowControl: false,
    onData(fn) { dataListener = fn; return { dispose() {} }; },
    onExit(fn) { exitListener = fn; return { dispose() {} }; },
    write(data) { const text = data.toString(); writes.push(text); observed.write(text); },
    resize() {}, clear() {}, kill() {}, pause() {}, resume() {},
  } satisfies IPty;
  const session = new Session('recipient', { command: process.execPath, shell: false, agent, cols, rows, ...options },
    { platform: 'linux', spawn: () => pty, pidWaitMs: 0, ...deps });
  onTestFinished(() => session.kill());
  const paint = (file: string) => dataListener('\x1b[2J\x1b[H' +
    readFileSync(new URL('../fixtures/' + file + '.ansi', import.meta.url), 'utf8') +
    // The recording ends while painting the footer. Restore the live input caret.
    (file.startsWith('reasoning/claude-') ? '\x1b[31;3H' : ''));
  // The recipient can call its inbox tool once the current PTY write returns.
  const readInbox = (ids = batch.ids) => queueMicrotask(() => session.noteInboxRead(ids));
  const accepted = (body: string, file = 'reasoning/claude-answered') => {
    readInbox();
    paint(file);
    dataListener('\x1b7\x1b[7;1H\x1b[2K' + claudeTurn(body) + '\x1b8');
  };
  const line = (draft: string) => dataListener('\x1b[31;1H\x1b[J❯\u00a0' + draft +
    '\x1b7\r\n\x1b[0;38;2;136;136;136m' + '─'.repeat(120) + '\x1b[0m\x1b8\x1b[?25h');
  const deliver = () => session.deliverMailNudge(batch, () => session.lastChangeAt() + 2000);
  const expectSent = () => eventually(async () => {
    const result = await deliver();
    if (result.outcome === 'wait') return false;
    expect(result).toMatchObject({ outcome: 'sent', ids: batch.ids });
    return true;
  });
  const settle = async () => {
    await session.snapshot();
    session.nudgeState(session.lastChangeAt());
    expect(session.nudgeReady(session.lastChangeAt() + 2000)).toBe(true);
  };
  const prepare = async (file = 'reasoning/claude-answered') => {
    paint(file);
    await settle();
  };
  return { session, writes, observed, paint, accepted, readInbox, line, deliver, expectSent, prepare, settle,
    bytes: (data: string) => dataListener(data), exit: () => exitListener({ exitCode: 0 }) };
}

export function recordedMailbox(session: Session, now = () => session.lastChangeAt() + 2000,
  messaging: { nudgeWhenBusy?: 'queue' | 'hold'; nudgeIntervalMs?: number } = {}) {
  const mailbox = new Mailbox({ enabled: true, policy: () => true, now });
  mailbox.register({ kind: 'session', id: session.id, name: 'recipient' });
  const sender = mailbox.claim('sender');
  const daemon = Object.create(Daemon.prototype) as Daemon;
  const scheduler = new NudgeScheduler({ now: Date.now, intervalMs: messaging.nudgeIntervalMs ?? 1, perMinute: 20,
    checkMailDeadline: id => session.checkMailDeadline(() => daemon['deliverNudge'](id, undefined, true)),
    held: (id, reason) => daemon['recordNudgeHold'](id, reason),
    deliver: (id, wrote) => daemon['deliverNudge'](id, wrote) });
  const audits: { action: string; meta: unknown }[] = [];
  Object.assign(daemon, { mailbox, manager: { get: () => session }, nudges: scheduler,
    now, pendingSchedules: new Map(), reload: { state: { messaging } },
    audit: { record(_actor: string, action: string, _id: string, meta: unknown) { audits.push({ action, meta }); } } });
  const send = (from = sender.claimId) => {
    const { id } = mailbox.send(from, 'recipient', 'mail');
    scheduler.queue(session.id);
    return id;
  };
  const peekInbox = () => queueMicrotask(() => {
    const entries = mailbox.inbox(session.id, { markRead: false });
    session.noteInboxRead(entries.map(entry => entry.id), late => { mailbox.markNudged(late); });
  });
  const due = (whenBusy: 'skip' | 'queue' = 'skip', message = 'scheduled reminder') =>
    daemon['deliverScheduled']({ name: 'notice', session: 'recipient', message, enabled: true, whenBusy,
      cron: '* * * * *' }, () => true);
  return { mailbox, audits, send, due, peekInbox, queue: () => scheduler.queue(session.id), tick: () => scheduler.tick(),
    get deliveryOutcomes() {
      return audits.filter(a => a.action === 'nudge' || a.action === 'nudge-unconfirmed' || a.action === 'nudge-aborted');
    } };
}
