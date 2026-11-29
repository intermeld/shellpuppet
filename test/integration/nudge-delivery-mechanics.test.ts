import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { batch, recordedMailbox, recordedSession } from './recorded-nudge.js';
import { NudgeScheduler } from '../../src/daemon/nudgeScheduler.js';
import { Mailbox } from '../../src/core/mailbox.js';
import { Daemon } from '../../src/daemon/server.js';
import { mailFixture } from './nudge-fixture.js';
import { eventually } from './helpers.js';

it.each([
  { mode: 'withhold', interval: 30_000, perMinute: 20, name: 'session interval' },
  { mode: 'unpainted', interval: 1, perMinute: 1, name: 'global cap' },
])('charges an unconfirmed operation against the $name', async ({ mode, interval, perMinute }) => {
  const f = await mailFixture(mode);
  const scheduler = f.td.daemon['nudges'];
  scheduler.setLimits(interval, perMinute);
  let now = Date.now();
  vi.spyOn(scheduler['options'], 'now').mockImplementation(() => now);
  const mail = await f.send();
  await eventually(async () => { await f.tick(); return f.session.hasUnconfirmedMail; });
  expect(scheduler['lastSent'].get(f.session.id)).toBe(now);
  // A busy renderer can defer a key to the next eligible scan. Advance only
  // the limiter's clock until the daemon records its decision for this ID.
  const decided = () => mode === 'withhold'
    ? f.audit('nudge-unconfirmed').some(entry => entry.meta.messageIds.includes(mail.id))
    : f.session['unconfirmedNudge']?.lastKey !== undefined;
  await eventually(async () => {
    if (decided()) return true;
    now += 60_000;
    await f.tick();
    return decided();
  });
  const first = mail.line + (mode === 'withhold' ? '\r\r' : '\r');
  await expect.poll(f.input).toBe(first);
  if (mode === 'unpainted') await eventually(() => f.session.nudgeReady(Date.now()));
  const deliver = vi.spyOn(scheduler['options'], 'deliver');
  await f.tick();
  expect(deliver).not.toHaveBeenCalled();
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

it('recovers a buffered paste after a pre-key drain times out without repeating the body', async () => {
  const f = recordedSession();
  await f.prepare();
  let held = false, release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const renderer = f.session['renderer'];
  const flush = renderer.flush.bind(renderer);
  const drain = vi.spyOn(renderer, 'flush').mockImplementation(() => held ? blocked : flush());
  f.observed.write = data => { if (data === batch.line) held = true; };
  try {
    expect((await f.deliver()).outcome).toBe('wait');
    expect(f.writes).toEqual([batch.line]);
  } finally { held = false; release(); drain.mockRestore(); }
  // The programme has the body buffered but the composer still looks empty.
  f.observed.write = data => { if (data === '\r') f.paint('reasoning/claude-thinking'); };
  expect((await f.deliver()).outcome).toBe('sent');
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('submits a slowly painted paste within the original input operation', async () => {
  const f = recordedSession();
  await f.prepare();
  let completed: NodeJS.Timeout | undefined;
  f.observed.write = data => {
    if (data === batch.line) {
      f.line(data.slice(0, 35));
      completed = setTimeout(() => f.line(data), 280);
    } else if (data === '\r') f.paint('reasoning/claude-answered');
  };
  try {
    expect((await f.deliver()).outcome).toBe('sent');
    expect(f.writes).toEqual([batch.line, '\r']);
  } finally { clearTimeout(completed); }
});

it('leaves mail waiting when an independent turn starts after an ignored submit', async () => {
  const f = recordedSession();
  await f.prepare();
  const mail = recordedMailbox(f.session);
  mail.send();
  f.observed.write = data => { if (data === '\r') f.paint('reasoning/claude-answered'); };
  await mail.tick();
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(mail.audits).toEqual([]);
  f.paint('reasoning/claude-thinking');
  await f.session.snapshot();
  await mail.tick();
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('waiting');
  expect(mail.audits).toEqual([]);
});

it.each(['while observing', 'when confirmation returns'])(
  'confirms a cleared line once when a due schedule and a mail scan overlap %s', async timing => {
    const f = recordedSession();
    await f.prepare();
    const mail = recordedMailbox(f.session);
    mail.send();
    f.observed.write = data => { if (data === batch.line) f.line(data); };
    await mail.tick();
    expect(f.writes).toEqual([batch.line, '\r', '\r']);
    await f.prepare();
    f.observed.write = data => {
      if (data === '\r') f.paint('reasoning/claude-answered');
      else f.line(data);
    };
    if (timing === 'while observing') {
      await Promise.all([mail.due(), mail.tick()]);
    } else {
      const deliver = f.session.deliverMailNudge.bind(f.session);
      let scan: Promise<void> | undefined;
      vi.spyOn(f.session, 'deliverMailNudge').mockImplementation((...args) => {
        const result = deliver(...args);
        if (args[0] === null) void result.then(() => { scan = mail.tick(); });
        return result;
      });
      await mail.due();
      expect(scan).toBeDefined();
      await scan;
    }
    expect(f.writes.filter(data => data === batch.line)).toEqual([batch.line]);
    expect(mail.audits.filter(a => a.action === 'nudge')).toEqual([
      { action: 'nudge', meta: { messageIds: batch.ids, count: 1 } },
    ]);
  });

it('delivers a due schedule on an empty composer while mail has no confirmation', async () => {
  const f = recordedSession();
  await f.prepare();
  const mail = recordedMailbox(f.session);
  mail.send();
  f.observed.write = data => { if (data === '\r') f.paint('reasoning/claude-answered'); };
  await mail.tick();
  expect(f.writes).toEqual([batch.line, '\r']);
  await f.settle();
  f.observed.write = data => {
    if (data === '\r') f.paint('reasoning/claude-answered');
    else f.line(data);
  };
  expect(await mail.due()).toMatchObject({ outcome: 'sent' });
  expect(f.writes).toEqual([batch.line, '\r', 'scheduled reminder', '\r']);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('waiting');
  expect(mail.audits).toEqual([]);
});
