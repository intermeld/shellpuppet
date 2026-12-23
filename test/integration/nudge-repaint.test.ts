import { expect, it, onTestFinished, vi } from 'vitest';
import { NUDGE_QUIET_MS } from '../../src/core/nudge.js';
import { buildNudge } from '../../src/core/mailbox.js';
import { batch, recordedMailbox, recordedSession } from './recorded-nudge.js';

// Advance the paste and confirmation timers along with their monotonic clock.
function controlTime() {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
}

async function advance<T>(operation: Promise<T>, ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  return operation;
}

async function silentTab() {
  const f = recordedSession('hermes');
  await f.prepare('hermes/busy');
  controlTime();
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  let tabAt = 0;
  f.observed.write = data => { if (data === '\t') tabAt = performance.now(); };
  await advance(mail.tick(), 600);
  expect(f.writes).toEqual([batch.line, '\t']);
  expect(mail.deliveryOutcomes).toEqual([]);
  return { f, mail, id, deadline: tabAt + NUDGE_QUIET_MS };
}

async function silentIdleEnter(nudgeIntervalMs?: number) {
  const f = recordedSession('hermes');
  await f.prepare('hermes/welcome');
  controlTime();
  const mail = recordedMailbox(f.session, undefined, { nudgeIntervalMs });
  const id = mail.send();
  const paintDraft = () => f.bytes('\x1b[35;3H\x1b[0m\x1b[K' + batch.line);
  let pastedAt = Infinity;
  f.observed.write = data => {
    if (data === batch.line) {
      pastedAt = performance.now();
      paintDraft();
    }
  };
  await advance(mail.tick(), 900);
  expect(f.writes).toEqual([batch.line, '\r']);
  return { f, mail, id, paintDraft, deadline: pastedAt + 30_000 };
}

it('reselects waiting mail at the silent Hermes Tab deadline', async () => {
  const { f, mail, id, deadline } = await silentTab();
  const later = mail.send();
  await vi.advanceTimersByTimeAsync(deadline - performance.now() - 1);
  // Starting the grace at the paste would already have allowed another body.
  const inspection = mail.tick();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.writes).toEqual([batch.line, '\t']);
  await inspection;
  const waiting = mail.mailbox.inbox(f.session.id, { markRead: false });
  expect(waiting.map(m => [m.id, m.state])).toEqual([[id, 'waiting'], [later, 'waiting']]);
  // The PTY has produced no bytes since the initial frame. It now accepts the next write.
  f.observed.write = data => { if (data === '\t') f.paint('hermes/queued'); };
  await advance(mail.tick(), 600);
  expect(f.writes).toEqual([batch.line, '\t', buildNudge(waiting), '\t']);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false }).map(m => m.state)).toEqual(['nudged', 'nudged']);
  expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [id, later], count: 2, queued: true } }]);
});

it('releases a silent Hermes Tab to a due schedule at its original deadline', async () => {
  const { f, mail, id, deadline } = await silentTab();
  f.observed.write = data => {
    if (data === 'scheduled reminder') f.bytes('\x1b[35;5H\x1b[0m\x1b[K' + data);
  };
  expect(await advance(mail.due('queue'), 600)).toMatchObject({ outcome: 'skipped', reason: 'pending' });
  await vi.advanceTimersByTimeAsync(deadline - performance.now() - 1);
  expect(await advance(mail.due('queue'), 1)).toMatchObject({ outcome: 'skipped', reason: 'pending' });
  expect(f.writes).toEqual([batch.line, '\t']);
  expect(await advance(mail.due('queue'), 1000)).toMatchObject({ outcome: 'queued' });
  expect(f.writes).toEqual([batch.line, '\t', 'scheduled reminder', '\t']);
  expect(f.session.hasUnconfirmedMail).toBe(false);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'waiting' }]);
  expect(mail.deliveryOutcomes).toEqual([]);
});

it('keeps one finishing Hermes body across a style reset, then sends only Enter', async () => {
  const { f, mail, id, deadline } = await silentTab();
  const before = (await f.session.snapshot()).screen;
  f.bytes('\x1b[0m');
  await advance(f.session.snapshot(), 5);
  expect(f.session.getScreen()).toBe(before);
  await advance(mail.tick(), 600);
  expect(f.writes).toEqual([batch.line, '\t']);
  expect(await advance(mail.due('queue'), 10)).toMatchObject({ outcome: 'skipped', reason: 'pending' });

  f.paint('hermes/welcome');
  f.bytes('\x1b[35;3H\x1b[0m\x1b[K' + batch.line);
  let enterAt = Infinity;
  f.observed.write = data => {
    if (data === '\r') { enterAt = performance.now(); f.paint('hermes/welcome'); }
  };
  await advance(mail.tick(), 600);
  await advance(mail.tick(), 1);
  expect(f.writes).toEqual([batch.line, '\t', '\r']);
  expect(enterAt).toBeLessThan(deadline);
  expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [id], count: 1 } }]);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'nudged' }]);
});

it('confirms a visibly cleared Hermes draft once during the Tab grace', async () => {
  const { f, mail, id, deadline } = await silentTab();
  f.paint('hermes/welcome');
  f.bytes('\x1b[35;3H\x1b[0m\x1b[K' + batch.line);
  expect(await advance(mail.due(), 10)).toMatchObject({ outcome: 'skipped', reason: 'pending' });
  f.paint('hermes/welcome');
  await advance(mail.tick(), 10);
  await advance(mail.tick(), 10);
  expect(performance.now()).toBeLessThan(deadline);
  expect(f.writes).toEqual([batch.line, '\t']);
  expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [id], count: 1, queued: true } }]);
  expect(f.session.hasUnconfirmedMail).toBe(false);
});

it('waits for the idle Hermes editor to repaint before retrying Enter', async () => {
  const f = recordedSession('hermes');
  await f.prepare('hermes/welcome');
  controlTime();
  f.observed.write = data => {
    if (data === batch.line) f.bytes('\x1b[35;3H\x1b[0m\x1b[K' + data);
  };
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  await advance(mail.tick(), 900);
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(mail.deliveryOutcomes).toEqual([]);

  // A cursor restore and transcript paint can arrive ahead of the editor.
  f.bytes('\x1b7\x1b[32;1HUnrelated output\x1b8');
  await advance(mail.tick(), 600);
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'waiting' }]);

  f.paint('hermes/welcome');
  await advance(mail.tick(), 600);
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [id], count: 1 } }]);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'nudged' }]);
});

it('retries Enter when the idle Hermes editor paints the exact draft again', async () => {
  const f = recordedSession('hermes');
  await f.prepare('hermes/welcome');
  controlTime();
  const repaintDraft = () => f.bytes('\x1b[35;3H\x1b[0m\x1b[K' + batch.line);
  f.observed.write = data => {
    if (data === batch.line) repaintDraft();
  };
  await advance(f.deliver(), 900);
  expect(f.writes).toEqual([batch.line, '\r']);
  repaintDraft();
  f.observed.write = data => {
    if (data === '\r') f.paint('hermes/welcome');
  };
  expect(await advance(f.deliver(), 600)).toMatchObject({ outcome: 'sent', ids: batch.ids });
  expect(f.writes).toEqual([batch.line, '\r', '\r']);
});

it.each([1, 60_000])('expires a dropped idle Hermes Enter with a %i ms nudge interval', async interval => {
  const { f, mail, id, deadline } = await silentIdleEnter(interval);
  await vi.advanceTimersByTimeAsync(deadline - performance.now() - 1);
  await advance(mail.tick(), 1);
  expect(f.session.hasUnconfirmedMail).toBe(true);

  await advance(mail.tick(), 600);
  expect(f.session.hasUnconfirmedMail).toBe(false);
  expect(f.session.hasOwnedExpiredMail).toBe(true);
  expect(mail.audits.filter(a => a.action === 'nudge-expired')).toHaveLength(1);
  expect(f.session.mailHoldTiming).toMatchObject({ reason: 'occupied-own-line' });
  expect(mail.audits).toContainEqual({ action: 'nudge-held', meta: { reason: 'occupied-own-line', messageIds: [id], count: 1 } });
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'waiting' }]);
  expect(f.writes).toEqual([batch.line, '\r']);

  mail.peekInbox();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.session.hasOwnedExpiredMail).toBe(false);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'nudged' }]);
  expect(f.writes).toEqual([batch.line, '\r']);
});

it.each(['welcome', 'busy'])('confirms a late Hermes %s repaint before expiry', async frame => {
  const { f, mail, id, deadline } = await silentIdleEnter();
  await vi.advanceTimersByTimeAsync(deadline - performance.now() - 500);
  f.paint('hermes/' + frame);
  await advance(mail.tick(), 400);
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [id], count: 1 } }]);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'nudged' }]);
  expect(mail.audits.some(a => a.action === 'nudge-expired')).toBe(false);
});

it('withholds another Enter when the exact Hermes draft paints after expiry', async () => {
  const { f, mail, paintDraft, deadline } = await silentIdleEnter();
  await vi.advanceTimersByTimeAsync(deadline - performance.now() + 1);
  // The first scan after the deadline already sees the fresh draft.
  paintDraft();
  await advance(mail.tick(), 600);
  await advance(mail.tick(), 600);
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(f.session.hasUnconfirmedMail).toBe(false);
  expect(f.session.hasOwnedExpiredMail).toBe(true);
  expect(mail.audits.filter(a => a.action === 'nudge-expired')).toHaveLength(1);
});

it('holds a silent idle Claude paste until the body paints at the caret', async () => {
  const f = recordedSession('claude');
  await f.prepare();
  controlTime();
  expect((await advance(f.deliver(), 1200)).outcome).toBe('wait');
  expect((await advance(f.deliver(), 1200)).outcome).toBe('wait');
  await advance(f.session.deliverMailNudge(null, Date.now), 5);
  expect(f.session.hasUnconfirmedMail).toBe(true);
  expect(f.writes).toEqual([batch.line]);

  f.line(batch.line);
  f.observed.write = data => { if (data === '\r') f.accepted(batch.line); };
  expect(await advance(f.deliver(), 1200)).toMatchObject({ outcome: 'sent', ids: batch.ids });
  expect(f.writes).toEqual([batch.line, '\r']);
});

// The 194 by 101 recording ends on the shortcuts footer. The live input
// starts two cells into row 98, above the spacer and both footer rows.
const codexInput = '\x1b[98;3H';

it('withholds Enter while idle Codex has not echoed the paste', async () => {
  const f = recordedSession('codex');
  f.paint('reasoning/codex-answered');
  f.bytes(codexInput);
  await f.settle();
  controlTime();
  expect(await advance(f.deliver(), 2200)).toEqual({ outcome: 'wait' });
  await advance(f.deliver(), 2200);
  expect(f.writes).toEqual([batch.line]);
});

it('keeps idle Hermes mail pending until the draft paints and then waits for a receipt', async () => {
  const f = recordedSession('hermes');
  await f.prepare('hermes/welcome');
  controlTime();
  expect((await advance(f.deliver(), 1200)).outcome).toBe('wait');
  expect(f.writes).toEqual([batch.line]);
  expect((await advance(f.deliver(), 1200)).outcome).toBe('wait');
  expect(f.writes).toEqual([batch.line]);

  f.bytes('\x1b[35;3H\x1b[0m\x1b[K' + batch.line);
  expect((await advance(f.deliver(), 1200)).outcome).toBe('wait');
  expect(f.writes).toEqual([batch.line, '\r']);
  await advance(f.session.deliverMailNudge(null, Date.now), 5);
  expect(f.session.hasUnconfirmedMail).toBe(true);
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('keeps the original bytes on idle Codex delivery without a receipt', async () => {
  const f = recordedSession('codex');
  const frame = 'reasoning/codex-answered';
  f.paint(frame);
  f.bytes(codexInput);
  f.observed.write = data => {
    if (data === batch.line) f.bytes(codexInput + '\x1b[0m\x1b[K' + data);
    // A redraw ending on the footer gives no proof of acceptance.
    if (data === '\r') f.paint(frame);
  };
  await f.settle();
  controlTime();
  const wait = 2200;
  expect(await advance(f.deliver(), wait)).toEqual({ outcome: 'wait' });
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(f.session.hasUnconfirmedMail).toBe(true);
  await vi.advanceTimersByTimeAsync(30_000);
  await advance(f.session.deliverMailNudge(null, Date.now), 1);
  expect(f.session.hasUnconfirmedMail).toBe(false);
  f.bytes(codexInput);
  expect((await advance(f.session.snapshot(), 5)).cursor).toEqual({ x: 2, y: 97 });
  expect(await advance(f.deliver(), wait)).toEqual({ outcome: 'wait' });
  expect(f.writes).toEqual([batch.line, '\r', batch.line, '\r']);
  await vi.advanceTimersByTimeAsync(30_000);
  await advance(f.session.deliverMailNudge(null, Date.now), 1);
  expect(f.session.hasUnconfirmedMail).toBe(false);
  expect(f.writes).toEqual([batch.line, '\r', batch.line, '\r']);
});
