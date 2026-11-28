import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { IPty } from 'node-pty';
import { Session } from '../../src/core/session.js';
import { NudgeScheduler } from '../../src/daemon/nudgeScheduler.js';
import { buildNudge, Mailbox } from '../../src/core/mailbox.js';
import { Daemon } from '../../src/daemon/server.js';
import { mailFixture } from './nudge-fixture.js';
import { eventually } from './helpers.js';

const batch = { ids: ['m1'], line: buildNudge([{ id: 'm1', from: { id: 'sender', name: 'sender' } }]) };
function recordedSession(agent: 'claude' | 'hermes' = 'claude') {
  let dataListener: (data: string) => void = () => {};
  let exitListener: (event: { exitCode: number }) => void = () => {};
  const writes: string[] = [];
  const observed: { write(data: string): void } = { write() {} };
  const pty = {
    pid: 0, cols: agent === 'hermes' ? 105 : 120, rows: agent === 'hermes' ? 37 : 34,
    process: 'nudge-recorder', handleFlowControl: false,
    onData(fn) { dataListener = fn; return { dispose() {} }; },
    onExit(fn) { exitListener = fn; return { dispose() {} }; },
    write(data) { const text = data.toString(); writes.push(text); observed.write(text); },
    resize() {}, clear() {}, kill() {}, pause() {}, resume() {},
  } satisfies IPty;
  const session = new Session('recipient', { command: process.execPath, shell: false, agent, cols: pty.cols, rows: pty.rows },
    { platform: 'linux', spawn: () => pty, pidWaitMs: 0 });
  onTestFinished(() => session.kill());
  const paint = (file: string) => dataListener('\x1b[2J\x1b[H' +
    readFileSync(new URL('../fixtures/' + file + '.ansi', import.meta.url), 'utf8'));
  const line = (draft: string) => dataListener('\x1b[31;1H\x1b[J❯\u00a0' + draft +
    '\r\n\x1b[0;38;2;136;136;136m' + '─'.repeat(120) + '\x1b[0m');
  const deliver = () => session.deliverMailNudge(batch, () => session.lastChangeAt() + 2000);
  const prepare = async (file = 'reasoning/claude-answered') => {
    paint(file);
    await session.snapshot();
    session.nudgeState(session.lastChangeAt());
    expect(session.nudgeReady(session.lastChangeAt() + 2000)).toBe(true);
  };
  return { session, writes, observed, paint, line, deliver, prepare,
    bytes: (data: string) => dataListener(data), exit: () => exitListener({ exitCode: 0 }) };
}

it.each([
  { mode: 'withhold', interval: 30_000, perMinute: 20, name: 'session interval' },
  { mode: 'unpainted', interval: 1, perMinute: 1, name: 'global cap' },
])('charges an unconfirmed operation against the $name', async ({ mode, interval, perMinute }) => {
  const f = await mailFixture(mode);
  f.td.daemon['nudges'].setLimits(interval, perMinute);
  const mail = await f.send();
  await f.tick();
  const first = f.input();
  expect(first).toBe(mail.line + (mode === 'withhold' ? '\r\r' : '\r'));
  if (mode === 'unpainted') await eventually(() => f.session.nudgeReady(Date.now()));
  await f.tick();
  expect(f.input()).toBe(first);
  expect(f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false })).toMatchObject([{ id: mail.id, state: 'waiting' }]);
});

it('requires a turn transition after the submit key', async () => {
  const f = recordedSession();
  await f.prepare();
  f.observed.write = data => {
    if (data === batch.line) f.paint('reasoning/claude-thinking');
    if (data === '\r') f.bytes('\x1b[0m');
  };
  const result = await f.deliver();
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(result.outcome).toBe('wait');
});

it('does not count a different draft disappearing as the mailbox line clearing', async () => {
  const f = recordedSession();
  await f.prepare();
  f.observed.write = data => {
    if (data === batch.line) f.line('an older draft');
    if (data === '\r') f.paint('reasoning/claude-answered');
  };
  const result = await f.deliver();
  expect(result.outcome).toBe('wait');
});

it('requires a fresh Hermes queue acknowledgement after Tab', async () => {
  const f = recordedSession('hermes');
  await f.prepare('hermes/busy');
  f.observed.write = data => {
    if (data === batch.line) f.paint('hermes/queued');
    if (data === '\t') f.bytes('\x1b[0m');
  };
  const result = await f.deliver();
  expect(f.writes).toEqual([batch.line, '\t']);
  expect(result.outcome).toBe('wait');
});

it('chooses Enter when a Hermes turn finishes before an unpainted paste is submitted', async () => {
  const f = recordedSession('hermes');
  await f.prepare('hermes/busy');
  f.observed.write = data => { if (data === batch.line) f.paint('hermes/welcome'); };
  await f.deliver();
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('validates the exact line after the final renderer drain on a later retry', async () => {
  const f = recordedSession();
  await f.prepare();
  f.observed.write = data => { if (data === batch.line) f.line(data); };
  expect((await f.deliver()).outcome).toBe('unconfirmed');
  expect(f.writes).toEqual([batch.line, '\r', '\r']);
  f.bytes('\x1b[0m');
  // The first drain in the queued scan covers the marker. The new output that arrives
  // as that drain completes is included in the second drain just before the retry key.
  const replacement = f.session['renderer'].flush().then(() => f.line('recalled draft'));
  await f.deliver();
  await replacement;
  expect(f.session.nudgeReadyWithLine('recalled draft')).toBe(true);
  expect(f.writes).toEqual([batch.line, '\r', '\r']);
});

it('keeps a buffered human edit behind the recent-input guard through an intermediate empty paint', async () => {
  const f = recordedSession();
  await f.prepare();
  f.line('older draft');
  await f.session.snapshot();
  expect(f.session.nudgeReadyWithLine('older draft')).toBe(true);
  await f.session.write('\x15');
  await f.session.write('x');
  // Only Ctrl+U has been painted. The following x is buffered by the programme.
  f.paint('reasoning/claude-answered');
  await f.session.snapshot();
  const now = f.session.lastChangeAt() + 1600;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    expect(f.session.nudgeState(now).reason).toBe('recent-input');
    await f.session.deliverMailNudge(batch, () => now);
    expect(f.writes).toEqual(['\x15', 'x']);
  } finally { vi.restoreAllMocks(); }
});

it('releases a person’s next key when the post-submit renderer drain exceeds the confirmation bound', async () => {
  const f = recordedSession();
  await f.prepare();
  const renderer = f.session['renderer'];
  const flush = renderer.flush.bind(renderer);
  let release!: () => void;
  const drain = new Promise<void>(resolve => { release = resolve; });
  let submitted = false;
  f.observed.write = data => {
    if (data === batch.line) f.line(data);
    if (data === '\r') submitted = true;
  };
  vi.spyOn(renderer, 'flush').mockImplementation(() => submitted ? drain : flush());
  const delivery = f.deliver();
  await eventually(() => submitted);
  const person = f.session.write('x');
  try {
    await delay(1300); // Claude has two 300 ms confirmation windows, plus polling tolerance.
    expect(f.writes).toContain('x');
  } finally { release(); await Promise.all([delivery, person]); vi.restoreAllMocks(); }
  expect(f.writes).toEqual([batch.line, '\r', 'x']);
});

it('does not recreate scheduler state when the recipient exits during confirmation', async () => {
  const f = recordedSession();
  await f.prepare();
  const mailbox = new Mailbox({ enabled: true, policy: () => true });
  mailbox.register({ kind: 'session', id: f.session.id, name: 'recipient' });
  const sender = mailbox.claim('sender');
  const actions: string[] = [];
  const daemon = Object.create(Daemon.prototype) as Daemon;
  const scheduler = new NudgeScheduler({ now: Date.now, intervalMs: 30_000, perMinute: 1,
    deliver: (id, onWrite) => daemon['deliverNudge'](id, onWrite) });
  Object.assign(daemon, { mailbox, manager: { get: () => f.session }, nudges: scheduler,
    now: () => f.session.lastChangeAt() + 2000, audit: { record(_actor: string, action: string) { actions.push(action); } } });
  f.session.onExit(() => { scheduler.remove(f.session.id); mailbox.end(f.session.id); });
  mailbox.send(sender.claimId, 'recipient', 'test');
  f.observed.write = data => {
    if (data === batch.line) f.line(data);
    if (data === '\r') setTimeout(() => {
      f.paint('reasoning/claude-answered');
      f.exit();
    }, 10);
  };
  scheduler.queue(f.session.id);
  await scheduler.tick();
  expect(f.session.exited).toBe(true);
  expect(mailbox.outbox(sender.claimId)[0]?.state).toBe('not-delivered');
  expect({ actions, retained: scheduler['lastSent'].has(f.session.id) }).toEqual({ actions: [], retained: false });
});
