import { expect, it, vi } from 'vitest';
import { batch, recordedMailbox, recordedSession } from './recorded-nudge.js';
import { NudgeScheduler } from '../../src/daemon/nudgeScheduler.js';
import { Mailbox } from '../../src/core/mailbox.js';
import { Daemon } from '../../src/daemon/server.js';
import { echoBeforeSubmit, mailFixture, mailReceiptClock } from './nudge-fixture.js';
import { eventually } from './helpers.js';
import { frame } from './nudge-frame.js';

async function deliverThroughKey(f: ReturnType<typeof recordedSession>, key: string) {
  let result = await f.deliver();
  if (!f.writes.includes(key)) await eventually(async () => {
    result = await f.deliver();
    return f.writes.includes(key);
  });
  return result;
}

it.each([
  { mode: 'withhold', interval: 30_000, perMinute: 20, name: 'session interval' },
  { mode: 'unpainted', interval: 1, perMinute: 1, name: 'global cap' },
])('charges an unconfirmed operation against the $name', async ({ mode, interval, perMinute }) => {
  const f = await mailFixture(mode);
  if (mode === 'withhold') echoBeforeSubmit(f.session);
  const scheduler = f.td.daemon['nudges'];
  scheduler.setLimits(interval, perMinute);
  let now = Date.now();
  vi.spyOn(scheduler['options'], 'now').mockImplementation(() => now);
  const writes = vi.spyOn(f.session['pty'], 'write');
  const mail = await f.send();
  await eventually(async () => { await f.tick(); return f.session.hasUnconfirmedMail; });
  expect(scheduler['lastSent'].get(f.session.id)).toBe(now);
  const deliver = vi.spyOn(scheduler['options'], 'deliver');
  const checkLimit = async () => {
    deliver.mockClear();
    await f.tick();
    expect(deliver).not.toHaveBeenCalled();
  };
  await checkLimit();
  // A busy renderer can defer a key to the next eligible scan. Advance only
  // the limiter's clock until the daemon records its decision for this ID.
  const decided = () => mode === 'withhold'
    ? f.audit('nudge-unconfirmed').some(entry => entry.meta.messageIds.includes(mail.id))
    : f.session.pendingMailReason === 'pending-submit';
  await eventually(async () => {
    if (decided()) return true;
    now += 60_000;
    const before = writes.mock.calls.length;
    await f.tick();
    if (writes.mock.calls.length > before) {
      expect(scheduler['lastSent'].get(f.session.id)).toBe(now);
      await checkLimit();
    }
    return decided();
  });
  const first = mail.line + (mode === 'withhold' ? '\r' : '');
  await expect.poll(f.input).toBe(first);
  if (mode === 'unpainted') {
    await eventually(() => f.session.nudgeReady(Date.now()));
    now += interval; // The session is eligible, leaving only the global cap.
    await checkLimit();
  }
  expect(f.input()).toBe(first);
  expect(f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false })).toMatchObject([{ id: mail.id, state: 'waiting' }]);
});

it('waits for the body if a turn starts before Enter, then requires fresh confirmation', async () => {
  const f = recordedSession();
  await f.prepare();
  f.observed.write = () => f.paint('reasoning/claude-thinking');
  expect((await f.deliver()).outcome).toBe('wait');
  expect(f.writes).toEqual([batch.line]);

  const row = f.session['nudgeView']().rows.map(text => text.startsWith('❯')).lastIndexOf(true) + 1;
  expect(row).toBeGreaterThan(0);
  const echo = (body: string) => f.bytes(`\x1b[${row};1H\x1b[2K❯\u00a0${body}`);
  echo(batch.line);
  f.observed.write = () => echo(batch.line.slice(0, 12));
  const result = await deliverThroughKey(f, '\r');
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
  const result = await deliverThroughKey(f, '\t');
  expect(f.writes).toEqual([batch.line, '\t']);
  expect(result.outcome).toBe('wait');
});

it('chooses Enter when a Hermes turn finishes before an unpainted paste is submitted', async () => {
  const f = recordedSession('hermes');
  await f.prepare('hermes/busy');
  f.observed.write = data => { if (data === batch.line) f.paint('hermes/welcome'); };
  await deliverThroughKey(f, '\r');
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('validates the exact line after the renderer drain on the second expired scan', async () => {
  const advanceReceipt = mailReceiptClock();
  const f = recordedSession();
  await f.prepare();
  f.observed.write = () => f.line(batch.line); // Ignoring Enter repaints the retained draft.
  await eventually(async () => (await f.deliver()).outcome === 'unconfirmed');
  expect(f.writes).toEqual([batch.line, '\r']);
  advanceReceipt(31_000);
  await f.deliver(); // Expire.
  await f.deliver(); // First observation.
  advanceReceipt(4_000);
  // Replace the previously exact line as the second scan drains the parser.
  const renderer = f.session['renderer'];
  const flush = renderer.flush.bind(renderer);
  const replacement = vi.fn(() => { f.line('recalled draft'); return flush(); });
  const drains = vi.spyOn(renderer, 'flush').mockImplementationOnce(replacement);
  try {
    expect((await f.deliver()).outcome).toBe('wait');
    expect(replacement).toHaveBeenCalledOnce();
  } finally { drains.mockRestore(); }
  await f.session.snapshot();
  expect(f.session.nudgeReadyWithLine('recalled draft')).toBe(true);
  expect(f.writes).toEqual([batch.line, '\r']);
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
  const delivery = deliverThroughKey(f, '\r');
  await eventually(() => submitted);
  const person = f.session.write('x');
  try {
    await expect.poll(() => f.writes, { timeout: 1300 }).toContain('x');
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
  let now = Date.now();
  const scheduler = new NudgeScheduler({ now: () => now, intervalMs: 30_000, perMinute: 1,
    deliver: (id, onWrite) => daemon['deliverNudge'](id, onWrite) });
  Object.assign(daemon, { mailbox, manager: { get: () => f.session }, nudges: scheduler,
    now: () => f.session.lastChangeAt() + 2000, audit: { record(_actor: string, action: string) { actions.push(action); } } });
  f.session.onExit(() => { scheduler.remove(f.session.id); mailbox.end(f.session.id); });
  mailbox.send(sender.claimId, 'recipient', 'test');
  f.observed.write = data => {
    if (data === batch.line) f.line(data);
    if (data === '\r') queueMicrotask(() => {
      f.paint('reasoning/claude-answered');
      f.exit();
    });
  };
  scheduler.queue(f.session.id);
  await eventually(async () => {
    now += 60_000;
    await scheduler.tick();
    return f.session.exited;
  });
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(f.session.exited).toBe(true);
  expect(mailbox.outbox(sender.claimId)[0]?.state).toBe('not-delivered');
  expect(actions).toEqual(['nudge-typed', 'nudge-submitted', 'nudge-expired']);
  expect(scheduler['lastSent'].has(f.session.id)).toBe(false);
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
  expect((await f.deliver()).outcome).toBe('wait');
  expect(f.writes).toEqual([batch.line]);
  f.line(batch.line);
  f.observed.write = data => { if (data === '\r') f.accepted(batch.line, 'reasoning/claude-thinking'); };
  await f.expectSent();
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('records an unconfirmed idle Enter after its confirmation drain times out', async () => {
  const f = recordedSession();
  await f.prepare();
  const renderer = f.session['renderer'];
  const flush = renderer.flush.bind(renderer);
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let keys = 0;
  f.observed.write = data => {
    f.line(batch.line);
    if (data === '\r') keys++;
  };
  const drain = vi.spyOn(renderer, 'flush').mockImplementation(() => keys === 1 ? blocked : flush());
  try {
    await eventually(async () => {
      expect((await f.deliver()).outcome).toBe('wait');
      return keys === 1;
    });
  } finally { release(); drain.mockRestore(); }
  expect((await f.deliver()).outcome).toBe('unconfirmed');
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('submits a slowly painted paste within the original input operation', async () => {
  const f = recordedSession();
  await f.prepare();
  const renderer = f.session['renderer'];
  const flush = renderer.flush.bind(renderer);
  let partialPolls = 0;
  const drain = vi.spyOn(renderer, 'flush').mockImplementation(() => {
    if (f.session['unconfirmedNudge']?.needsDraft && ++partialPolls === 3) {
      f.line(batch.line);
    }
    return flush();
  });
  f.observed.write = data => {
    if (data === batch.line) {
      f.line(data.slice(0, 35));
    } else if (data === '\r') f.accepted(batch.line);
  };
  // The partial paints and the input deadline share a clock. Descheduling the
  // test worker cannot consume the slot between two recorded renderer drains.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const delivery = f.deliver();
    await vi.advanceTimersByTimeAsync(2000);
    expect((await delivery).outcome).toBe('sent');
    expect(partialPolls).toBeGreaterThanOrEqual(3);
    expect(f.writes).toEqual([batch.line, '\r']);
  } finally { vi.useRealTimers(); drain.mockRestore(); }
});

it('leaves mail waiting when an independent turn starts before the idle body appears', async () => {
  const f = recordedSession();
  await f.prepare();
  const mail = recordedMailbox(f.session);
  mail.send();
  await eventually(async () => { await mail.tick(); return f.writes.length > 0; });
  expect(await mail.due()).toMatchObject({ outcome: 'skipped', reason: 'pending' });
  expect(f.writes).toEqual([batch.line]);
  expect(mail.deliveryOutcomes).toEqual([]);
  f.paint('reasoning/claude-thinking');
  await f.session.snapshot();
  await mail.tick();
  expect(f.writes).toEqual([batch.line]);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('waiting');
  expect(mail.deliveryOutcomes).toEqual([]);
});

it.each(['while observing', 'when confirmation returns'])(
  'confirms a cleared line once when a due schedule and a mail scan overlap %s', async timing => {
    const f = recordedSession();
    await f.prepare();
    const mail = recordedMailbox(f.session);
    mail.send();
    f.observed.write = () => f.line(batch.line);
    await eventually(async () => {
      await mail.tick();
      return mail.audits.some(entry => entry.action === 'nudge-unconfirmed');
    });
    expect(f.writes).toEqual([batch.line, '\r']);
    f.accepted(batch.line);
    await f.settle();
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
  // Grok allows the first idle Enter before echo. Its empty redraw alone
  // leaves the mail waiting and releases the composer for a due schedule.
  const f = recordedSession('grok', { cols: 128, rows: 24 });
  const paint = (body = '') => f.bytes(frame('grok', 128, 'word', body));
  paint();
  await f.settle();
  const mail = recordedMailbox(f.session);
  mail.send();
  f.observed.write = data => { if (data === '\r') paint(); };
  await eventually(async () => { await mail.tick(); return f.writes.includes('\r'); });
  expect(f.writes).toEqual([batch.line, '\r']);
  await f.settle();
  f.observed.write = data => paint(data === '\r' ? '' : data);
  expect(await mail.due()).toMatchObject({ outcome: 'sent' });
  expect(f.writes).toEqual([batch.line, '\r', 'scheduled reminder', '\r']);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('waiting');
  expect(mail.deliveryOutcomes).toEqual([]);
});
