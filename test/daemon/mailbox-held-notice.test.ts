import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, it, onTestFinished, vi } from 'vitest';
import { buildNudge, MAX_INBOX_BYTES, MAX_INBOX_MESSAGES, MAX_MESSAGE_BYTES } from '../../src/core/mailbox.js';
import type { Session } from '../../src/core/session.js';
import { NULL_LOGGER } from '../../src/core/types.js';
import type { Auditor } from '../../src/daemon/audit.js';
import { Daemon } from '../../src/daemon/server.js';
import { makeTempHome, removeTempHome } from '../integration/helpers.js';
import { recordedSession } from '../integration/recorded-nudge.js';

const fiveMinutes = 300_000;
const fifteenMinutes = 900_000;

function fixture() {
  const home = makeTempHome();
  let time = 0;
  let block = 'draft';
  const audit = vi.fn<Auditor['record']>();
  const daemon = new Daemon({ home, logger: NULL_LOGGER, now: () => time, monotonicNow: () => time,
    audit: { captureContent: false, record: audit, recordRequired: audit } });
  const box = daemon['mailbox'];
  box.configure(true, () => true, new Set());
  onTestFinished(() => { daemon['notices'].stop(); removeTempHome(home); });
  const session = (id: string, parent?: string) => {
    const label = 'name-' + id;
    const s = { id, label, cwd: home, agent: 'generic', parent, parentRevision: 1,
      pendingSchedule: () => undefined, collectMailIds() {}, deliverMailNudge: () => Promise.resolve(block === 'input-box-not-found' ?
        { outcome: 'unknown' } : block === 'input-box-cursor-outside' ?
          { outcome: 'unknown', reason: block } : { outcome: 'wait', reason: block }) };
    daemon['manager']['sessions'].set(id, s as unknown as Session);
    box.register({ kind: 'session', id, name: label });
    return id;
  };
  const send = (from: string, to: string) => box.send(from, 'name-' + to, 'private peer text').id;
  const scan = async (id: string, at: number, reason = 'draft') => {
    time = at;
    block = reason;
    await daemon['deliverNudge'](id);
  };
  const notices = (to: string) => box.inbox(to, { markRead: false }).filter(m => m.notice);
  const decisions = (id: string) => audit.mock.calls.filter(([, action, subject, meta]) =>
    action === 'parent-notice' && subject === id && meta?.kind === 'mail-held' && meta.outcome !== 'withdrawn')
    .map(([, , , fields]) => fields);
  const tickNudges = (at: number) => { time = at; return daemon['nudges'].tick(); };
  return { daemon, box, session, send, scan, notices, decisions, audit, tickNudges, tickNotices: () => daemon['notices'].tick() };
}

it('reports a mail recipient with no reader after fifteen minutes and resets the episode when it reads again', async () => {
  const f = fixture(), parent = f.session('s1'), child = f.session('s2', parent), sender = f.session('s3');
  f.send(sender, child);
  await f.scan(child, 0, 'no-reader');
  await f.scan(child, fifteenMinutes - 1, 'no-reader');
  expect(f.notices(parent).filter(m => m.notice?.kind === 'unreadable')).toEqual([]);
  await f.scan(child, fifteenMinutes, 'no-reader');
  const unreadable = f.notices(parent).filter(m => m.notice?.kind === 'unreadable');
  expect(unreadable).toHaveLength(1);
  expect(unreadable[0]!.text).toContain('no reader for its agent');
  await f.scan(child, fifteenMinutes + 1, 'no-reader');
  expect(f.notices(parent).filter(m => m.notice?.kind === 'unreadable')).toHaveLength(1);
  f.box.inbox(child);
  f.send(sender, child);
  await f.scan(child, fifteenMinutes + 2, 'no-reader');
  expect(f.notices(parent).filter(m => m.notice?.kind === 'unreadable')).toEqual([]);
  await f.scan(child, 2 * fifteenMinutes + 2, 'no-reader');
  expect(f.notices(parent).filter(m => m.notice?.kind === 'unreadable')).toHaveLength(1);
  await f.scan(child, 2 * fifteenMinutes + 3, 'busy');
  expect(f.notices(parent).filter(m => m.notice?.kind === 'unreadable' && m.state !== 'withdrawn')).toEqual([]);
});

it('sends one actionable parent notice at five minutes, even as waiting messages change', async () => {
  const f = fixture(), parent = f.session('s1'), child = f.session('s2', parent), sender = f.session('s3');
  const oldest = f.send(sender, child);
  await f.scan(child, 0);
  f.send(sender, child);
  await f.scan(child, fiveMinutes - 1);
  expect(f.notices(parent)).toEqual([]);
  f.box.markNudged([oldest]);
  f.send(sender, child);
  await f.scan(child, fiveMinutes);
  const [entry] = f.notices(parent);
  expect(entry).toMatchObject({ from: { id: child }, notice: { kind: 'mail-held' } });
  expect(entry!.text).toContain(child);
  expect(entry!.text).toMatch(/5 min/);
  expect(entry!.text).toContain('2 messages waiting');
  expect(entry!.text).toContain('input box contains a draft');
  expect(entry!.text).toMatch(/check the session manually/i);
  expect(entry!.text).toMatch(/submit the nudge if needed/i);
  expect(entry!.text).not.toContain('private peer text');
  expect(buildNudge([entry!])).toContain('has held mail');
  f.box.inbox(parent);
  await f.scan(child, fiveMinutes * 2);
  await f.scan(child, fiveMinutes * 3);
  expect(f.notices(parent)).toEqual([]);
  expect(f.notices(sender)).toEqual([]);
  expect(f.decisions(child)).toMatchObject([{ recipient: parent, outcome: 'accepted', reason: 'live-parent' }]);
});

it.each(['parent', 'oldest sender'] as const)('reports an unconfirmed idle Enter to the %s until release', async route => {
  vi.useFakeTimers({ now: 60_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const f = fixture();
  const manager = f.daemon['manager'];
  const pty = recordedSession('claude', undefined, { activeMailIds: manager['activeMailIds'] });
  const deliveryIds = () => {
    const ids = new Set<string>();
    manager.collectMailIds(ids);
    return ids;
  };
  const parent = route === 'parent' ? f.session('parent') : undefined;
  const oldest = f.session('oldest'), newer = f.session('newer');
  const child = f.session(pty.session.id, parent);
  pty.session.parent = parent;
  f.daemon['manager']['sessions'].set(child, pty.session);
  // Both the rate-limited and ordinary scheduler paths must service the notice.
  f.daemon['nudges'].setLimits(parent ? 900_000 : 1, 20);
  const ready = pty.prepare();
  await vi.advanceTimersByTimeAsync(2000);
  await ready;
  const id = f.send(oldest, child);
  const body = buildNudge(f.box.waitingNudges(child, 'typed'));
  pty.observed.write = data => { if (data === body) pty.line(body); };
  const first = f.tickNudges(Date.now());
  await vi.advanceTimersByTimeAsync(2000);
  await first;
  expect(pty.writes).toEqual([body, '\r']);

  const scanAfter = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await f.tickNudges(Date.now());
  };
  await scanAfter(30_000);
  expect(pty.session.pendingMailReason).toBe('unconfirmed-own-line');
  expect.soft(deliveryIds()).toEqual(new Set([id]));
  const later = f.send(newer, child);
  const recipient = parent ?? oldest;
  await scanAfter(fiveMinutes - 1);
  expect(f.notices(recipient)).toEqual([]);
  await scanAfter(1);
  const [notice] = f.notices(recipient);
  expect(notice).toMatchObject({ from: { id: child }, notice: { kind: 'mail-held' } });
  expect(notice!.text).toMatch(/ShellPuppet.*nudge.*unconfirmed/i);
  expect(notice!.text).toMatch(/submit the nudge if needed/i);
  await scanAfter(fiveMinutes - 1);
  expect(f.notices(recipient).map(m => m.id)).toEqual([notice!.id]);
  expect(f.decisions(child)).toMatchObject([{ recipient, ageMs: fiveMinutes, holdReason: 'unconfirmed-own-line',
    reason: parent ? 'live-parent' : 'oldest-sender' }]);
  expect(f.notices(newer)).toEqual([]);
  const idsDuringWithdrawal: Set<string>[] = [];
  f.box.on('state', event => {
    if (event.id === notice!.id && event.state === 'withdrawn') idsDuringWithdrawal.push(deliveryIds());
  });
  if (parent) {
    expect(f.notices(oldest)).toEqual([]);
    const req = { method: 'GET', headers: {} } as IncomingMessage;
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await f.daemon['callerContext'].run(child, () => f.daemon['handleMessages'](req, res as unknown as ServerResponse,
      new URL('http://localhost/messages/inbox?markRead=false&limit=1'), ['messages', 'inbox'], 'client'));
    expect(f.box.log().find(m => m.id === id)?.state).toBe('nudged');
  } else {
    await scanAfter(1);
    expect(f.box.log().find(m => m.id === id)?.state).toBe('waiting');
  }
  expect(f.notices(recipient)).toEqual([]);
  expect(f.box.log().filter(m => m.notice)).toMatchObject([
    { id: notice!.id, state: 'withdrawn', withdrawalReason: 'hold-cleared' },
  ]);
  expect(f.box.waitingNudges(child, 'typed').map(m => m.id)).toEqual([later]);
  expect(pty.writes).toEqual([body, '\r']);
  expect(idsDuringWithdrawal).toEqual([new Set([id])]);
  expect(deliveryIds()).toEqual(new Set());
});

it('confirms queued Claude mail once and lets later mail through during the same turn', async () => {
  vi.useFakeTimers({ now: 60_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const f = fixture(), pty = recordedSession('claude', { cols: 170, rows: 24 });
  const parent = f.session('parent'), sender = f.session('sender');
  const child = f.session(pty.session.id, parent);
  pty.session.parent = parent;
  f.daemon['manager']['sessions'].set(child, pty.session);
  const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(170) + '\x1b[0m';
  const hint = '\x1b[7mP\x1b[0;2mress up to edit queued messages\x1b[0m';
  const paint = (draft: string, queued?: string) => {
    const transcript = queued ? ['❯ ' + queued, '  ⎿  Queued · ctrl+enter to send now'] : [];
    pty.bytes('\x1b[2J\x1b[H' + [...transcript, '✻ Thinking… (5s)', rule, '❯\u00a0' + (queued ? hint : draft),
      rule, '  Haiku 4.5 ░░░░░░░░░░ 0%', '  ? for shortcuts'].join('\r\n') +
      `\x1b[${transcript.length + 3};${draft.length + 3}H`);
  };
  const scanAfter = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    const tick = f.tickNudges(Date.now());
    await vi.advanceTimersByTimeAsync(2000);
    await tick;
  };
  paint('');
  const ready = pty.settle();
  await vi.advanceTimersByTimeAsync(2000);
  await ready;
  pty.observed.write = data => {
    if (data === '\r') paint('', pty.writes.at(-2));
    else paint(data);
  };
  const first = f.send(sender, child);
  await scanAfter(0);
  await scanAfter(31_000);
  await scanAfter(fiveMinutes);
  expect(pty.writes).toEqual([expect.stringContaining(first), '\r']);
  expect.soft(f.audit.mock.calls.filter(([, action]) => action === 'nudge').map(([, , , meta]) => meta))
    .toEqual([{ messageIds: [first], count: 1, queued: true }]);
  expect.soft(f.audit.mock.calls.filter(([, action]) => action === 'nudge-expired').map(([, , , meta]) => meta)).toEqual([]);
  expect.soft(pty.session.hasUnconfirmedMail).toBe(false);
  expect.soft(f.decisions(child)).toEqual([]);
  expect(f.notices(parent)).toEqual([]);

  // Claude takes the queued line and the running turn offers an empty editor again.
  paint('');
  const later = f.send(sender, child);
  await scanAfter(2000);
  expect(pty.writes).toEqual([expect.stringContaining(first), '\r', expect.stringContaining(later), '\r']);
  expect(f.box.inbox(child, { markRead: false }).map(m => [m.id, m.state])).toEqual([[first, 'nudged'], [later, 'nudged']]);
});

it.each(['parent', 'oldest sender'] as const)('reports a stranded busy nudge to the %s and retires its batch', async route => {
  vi.useFakeTimers({ now: 60_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const f = fixture();
  const manager = f.daemon['manager'];
  const pty = recordedSession('claude', { cols: 170, rows: 24 }, { activeMailIds: manager['activeMailIds'] });
  const deliveryIds = () => {
    const ids = new Set<string>();
    manager.collectMailIds(ids);
    return ids;
  };
  const parent = route === 'parent' ? f.session('parent') : undefined;
  const oldest = f.session('oldest');
  const child = f.session(pty.session.id, parent);
  pty.session.parent = parent;
  f.daemon['manager']['sessions'].set(child, pty.session);
  f.daemon['nudges'].setLimits(900_000, 20);

  const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(170) + '\x1b[0m';
  const paint = (draft: string) => pty.bytes('\x1b[2J\x1b[H' + ['✻ Thinking… (3s)', rule, '❯\u00a0' + draft,
    rule, '  Haiku 4.5 ░░░░░░░░░░ 0%', '  ? for shortcuts'].join('\r\n') + `\x1b[3;${draft.length + 3}H`);
  paint('');
  const ready = pty.settle();
  await vi.advanceTimersByTimeAsync(2000);
  await ready;
  const id = f.send(oldest, child);
  pty.observed.write = data => {
    if (data !== '\r') paint(data);
  };
  const scan = f.tickNudges(Date.now());
  await vi.advanceTimersByTimeAsync(2000);
  await scan;
  const body = pty.writes[0];
  expect(pty.writes).toEqual([expect.stringContaining(id), '\r']);

  const scanAfter = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await f.tickNudges(Date.now());
  };
  await scanAfter(30_000);
  expect(deliveryIds()).toEqual(new Set([id]));
  await scanAfter(fiveMinutes - 1);
  const notified = parent ?? oldest;
  expect(f.notices(notified)).toEqual([]);
  await scanAfter(1);
  const [notice] = f.notices(notified);
  expect(notice).toMatchObject({ from: { id: child }, notice: { kind: 'mail-held' } });
  expect(notice?.text).toContain('ShellPuppet nudge is still unconfirmed');
  expect(f.decisions(child)).toMatchObject([{ recipient: notified, holdReason: 'unconfirmed-own-line',
    reason: parent ? 'live-parent' : 'oldest-sender' }]);

  const later = f.send(oldest, child);
  const idsDuringWithdrawal: Set<string>[] = [];
  f.box.on('state', event => {
    if (event.id === notice!.id && event.state === 'withdrawn') idsDuringWithdrawal.push(deliveryIds());
  });
  await scanAfter(fiveMinutes);
  expect(idsDuringWithdrawal).toEqual([new Set([id])]);
  expect(deliveryIds()).toEqual(new Set());
  expect(f.box.waitingNudges(child, 'typed').map(m => m.id)).toEqual([later]);
  expect(f.box.log().find(m => m.id === id)?.state).toBe('waiting');
  expect(pty.session.nudgeState(Date.now(), undefined, true).reason).toBe('input-occupied');
  expect(pty.writes).toEqual([body, '\r']);
});

it('notices an occupied line at five minutes and withdraws the notice at ten minutes during rate limiting', async () => {
  vi.useFakeTimers({ now: 60_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const f = fixture(), pty = recordedSession();
  const parent = f.session('parent');
  const child = f.session(pty.session.id, parent);
  pty.session.parent = parent;
  f.daemon['manager']['sessions'].set(child, pty.session);

  const ready = pty.prepare();
  await vi.advanceTimersByTimeAsync(2000);
  await ready;
  f.daemon['nudges'].setLimits(900_000, 20);
  const first = f.send(parent, child);
  const body = buildNudge(f.box.waitingNudges(child, 'typed'));
  pty.observed.write = data => {
    if (data === body) pty.line(body);
    else pty.readInbox([first]);
  };
  const send = f.tickNudges(Date.now());
  await vi.advanceTimersByTimeAsync(2000);
  await send;
  expect(pty.writes).toEqual([body, '\r']);

  f.send(parent, child);
  await f.tickNudges(Date.now());
  const scanAfter = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await f.tickNudges(Date.now());
  };
  await scanAfter(fiveMinutes - 1);
  expect(f.notices(parent)).toEqual([]);
  await scanAfter(1);
  expect(f.decisions(child)).toMatchObject([{ recipient: parent, ageMs: fiveMinutes, holdReason: 'occupied-own-line' }]);
  expect(f.notices(parent)[0]?.text).toContain('a ShellPuppet nudge still occupies the input box');
  pty.line(body);
  await scanAfter(fiveMinutes);
  expect(f.notices(parent)).toEqual([]);
  expect(f.audit.mock.calls.filter(([, action, , meta]) => action === 'nudge-released' && meta?.reason === 'occupied-own-line'))
    .toHaveLength(1);
  expect(pty.session.nudgeState(Date.now(), undefined, true).reason).toBe('input-occupied');
  expect(pty.writes).toEqual([body, '\r']);
});

it.each(['read', 'nudged'])('starts a new five minutes after waiting mail is %s between scans', async state => {
  const f = fixture(), parent = f.session('s1'), child = f.session('s2', parent);
  const first = f.send(parent, child);
  await f.scan(child, 0);
  await f.scan(child, fiveMinutes);
  expect(f.notices(parent)).toHaveLength(1);
  if (state === 'read') f.box.inbox(child);
  else f.box.markNudged([first]);
  expect(f.notices(parent)).toEqual([]);
  f.send(parent, child);
  await f.scan(child, fiveMinutes * 2);
  await f.scan(child, fiveMinutes * 3 - 1);
  expect(f.notices(parent)).toEqual([]);
  await f.scan(child, fiveMinutes * 3);
  expect(f.notices(parent)).toHaveLength(1);
  expect(f.decisions(child)).toHaveLength(2);
});

it('times a changed input condition separately and keeps an unrelated prompt notice live', async () => {
  const f = fixture(), parent = f.session('s1'), child = f.session('s2', parent);
  f.send(parent, child);
  f.box.send(child, 'name-s1', 'Existing prompt', undefined, { recipient: parent,
    notice: { episode: 123, kind: 'prompt', phase: 'first', parentRevision: 1 } });
  await f.scan(child, 0, 'busy');
  await f.scan(child, fiveMinutes, 'busy');
  expect(f.notices(parent).map(m => m.notice!.kind)).toEqual(['prompt', 'mail-held']);
  await f.scan(child, fiveMinutes + 1, 'draft');
  await f.scan(child, fiveMinutes * 2, 'draft');
  expect(f.decisions(child)).toHaveLength(1);
  await f.scan(child, fiveMinutes * 2 + 1, 'draft');
  expect(f.notices(parent).map(m => m.notice!.kind)).toEqual(['prompt', 'mail-held']);
  expect(f.notices(parent)[1]!.text).toMatch(/draft/);
  expect(f.decisions(child)).toHaveLength(2);
});

it('uses the oldest waiting peer sender when the recorded parent has ended', async () => {
  const f = fixture(), parent = f.session('s1'), child = f.session('s2', parent);
  const oldest = f.session('s3'), newest = f.session('s4');
  // This older channel offer is still waiting for its receipt when typed delivery is held.
  f.box.assignNudge([f.send(oldest, child)], 'channel');
  f.send(newest, child);
  await f.scan(child, 0);
  f.box.end(parent);
  await f.scan(child, fiveMinutes);
  expect(f.notices(oldest)).toHaveLength(1);
  expect(f.notices(oldest)[0]!.text).toContain('2 messages waiting');
  expect(f.notices(newest)).toEqual([]);
  expect(f.decisions(child)).toMatchObject([{ recipient: oldest, outcome: 'accepted', reason: 'oldest-sender' }]);
});

it('prefers a live outside parent and keeps unpainted and missing input boxes distinct', async () => {
  const f = fixture(), parent = f.box.claim('outside').claimId, child = f.session('s1', parent);
  const sender = f.session('s2');
  f.send(sender, child);
  await f.scan(child, 0, 'not-painted');
  await f.scan(child, fiveMinutes, 'not-painted');
  expect(f.notices(parent)).toHaveLength(1);
  expect(f.notices(parent)[0]!.text).toContain('screen has not painted');
  await f.scan(child, fiveMinutes + 1, 'input-box-not-found');
  expect(f.notices(parent)).toEqual([]);
  await f.scan(child, fiveMinutes * 2 + 1, 'input-box-not-found');
  expect(f.notices(parent)).toHaveLength(1);
  expect(f.notices(parent)[0]!.text).toContain('input box could not be found');
  expect(f.decisions(child)).toHaveLength(2);
  expect(f.notices(sender)).toEqual([]);
});

it('names a cursor outside the Hermes input in a held-mail notice', async () => {
  const f = fixture(), parent = f.session('s1'), child = f.session('s2', parent), sender = f.session('s3');
  f.send(sender, child);
  await f.scan(child, 0, 'input-box-cursor-outside');
  await f.scan(child, fiveMinutes, 'input-box-cursor-outside');
  expect(f.notices(parent)).toHaveLength(1);
  expect(f.notices(parent)[0]!.text).toContain('cursor is outside the input box and its idle status row');
  expect(f.decisions(child)).toHaveLength(1);
});

it.each(['expired-line', 'expired-line-ownership-unproved', 'expired-line-clearing', 'expired-line-cleared',
  'stale-line', 'pending-confirmation', 'pending-queue-receipt'])('keeps %s out of the held-mail notice', async reason => {
  const f = fixture(), parent = f.session('s1'), child = f.session('s2', parent);
  f.send(parent, child);
  await f.scan(child, 0, reason);
  await f.scan(child, fiveMinutes, reason);
  expect(f.notices(parent)).toEqual([]);
  await f.scan(child, fiveMinutes + 1, 'draft');
  await f.scan(child, fiveMinutes * 2 + 1, 'draft');
  f.box.inbox(parent);
  await f.scan(child, fiveMinutes * 3, 'rate-limit');
  await f.scan(child, fiveMinutes * 3 + 1, 'draft');
  await f.scan(child, fiveMinutes * 4 + 1, 'draft');
  expect(f.decisions(child)).toHaveLength(1);
  expect(f.notices(parent)).toEqual([]);
});

it.each([
  ['self', 'oldest-sender-is-held-session'],
  ['ended', 'oldest-sender-ended'],
  ['outside claim', 'oldest-sender-is-claim'],
])('only audits an ineligible oldest sender (%s)', async (senderKind, reason) => {
  const f = fixture(), child = f.session('s1'), newer = f.session('s2');
  const oldest = senderKind === 'ended' ? f.session('s3') :
    senderKind === 'self' ? child : f.box.claim('outside').claimId;
  f.send(oldest, child);
  f.send(newer, child);
  if (senderKind === 'ended') f.box.end(oldest);
  await f.scan(child, 0);
  await f.scan(child, fiveMinutes);
  await f.scan(child, fiveMinutes * 2);
  expect(f.box.log().filter(m => m.notice)).toEqual([]);
  expect(f.decisions(child)).toMatchObject([{ outcome: 'skipped', reason }]);
});

it('audits a notice-only hold of the parent once without notifying its parent or the held child', async () => {
  const f = fixture(), root = f.session('s1'), parent = f.session('s2', root), child = f.session('s3', parent);
  f.send(parent, child);
  await f.scan(child, 0);
  await f.scan(child, fiveMinutes);
  expect(f.notices(parent)).toHaveLength(1);
  await f.scan(parent, fiveMinutes);
  await f.scan(parent, fiveMinutes * 2);
  await f.scan(parent, fiveMinutes * 3);
  expect(f.notices(root)).toEqual([]);
  expect(f.notices(child)).toEqual([]);
  expect(f.decisions(parent)).toMatchObject([{ outcome: 'skipped', reason: 'notice-only' }]);
  f.send(root, parent);
  await f.scan(parent, fiveMinutes * 3);
  expect(f.notices(root)).toEqual([]);
  await f.scan(parent, fiveMinutes * 4);
  expect(f.notices(root)).toHaveLength(1);
});

it('respects messaging policy and audits the refusal once', async () => {
  const f = fixture(), parent = f.session('s1'), child = f.session('s2', parent);
  f.send(parent, child);
  await f.scan(child, 0);
  f.box.configure(true, () => false, new Set());
  await f.scan(child, fiveMinutes);
  await f.scan(child, fiveMinutes * 2);
  expect(f.notices(parent)).toEqual([]);
  expect(f.decisions(child)).toMatchObject([{ recipient: parent, outcome: 'skipped', reason: 'not-allowed' }]);
});

it('removes a revoked child from an unread notice when another child joins', async () => {
  const f = fixture(), parent = f.session('parent');
  const first = f.session('first', parent), second = f.session('second', parent);
  for (const child of [first, second]) {
    f.send(parent, child);
    await f.scan(child, 0);
  }
  await f.scan(first, fiveMinutes);
  const id = f.notices(parent)[0]!.id;
  f.box.markNudged([id]);
  f.box.configure(true, (from, to) => from.id !== first || to.id !== parent, new Set());
  f.send(parent, first);
  await f.scan(second, fiveMinutes + 60_000);

  // Inspect the stored update before an inbox peek gets a chance to refresh it.
  const entries = f.box.log().filter(m => m.to.id === parent);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ id, state: 'nudged', from: { id: second }, notice: { heldCount: 1 } });
  expect(entries[0]!.text).toContain(second);
  expect(entries[0]!.text).not.toContain(first);
  expect(f.notices(parent)).toEqual(entries);
  expect(f.decisions(first)).toMatchObject([
    { outcome: 'accepted' }, { outcome: 'skipped', reason: 'not-allowed', recipient: parent, messageId: id },
  ]);
  expect(f.decisions(second)).toMatchObject([{ outcome: 'coalesced', messageId: id }]);
});

it('rechecks even unlisted children on a peek and withdraws a notice with no permitted rows', async () => {
  const f = fixture(), parent = f.session('parent');
  const children = Array.from({ length: 9 }, (_, i) => f.session('child-' + String(i), parent));
  for (const child of children) {
    f.send(parent, child);
    await f.scan(child, 0);
  }
  for (const child of children) await f.scan(child, fiveMinutes);
  const original = f.notices(parent)[0]!;
  expect(original.text).toContain('and 1 more');
  const hidden = children[8]!;
  f.box.configure(true, (from, to) => from.id !== hidden || to.id !== parent, new Set());
  const [updated] = f.notices(parent);
  expect(updated).toMatchObject({ id: original.id, notice: { heldCount: 8 } });
  expect(updated!.text).not.toContain('and 1 more');
  expect(f.decisions(hidden).at(-1)).toMatchObject({ outcome: 'skipped', reason: 'not-allowed', messageId: original.id });

  f.box.configure(false, () => true, new Set());
  expect(f.notices(parent)).toEqual([]);
  expect(f.notices(parent)).toEqual([]);
  expect(f.box.log().find(m => m.id === original.id)).toMatchObject({
    state: 'withdrawn', withdrawalReason: 'messaging-disabled', text: updated!.text,
  });
  for (const child of children.slice(0, 8)) {
    expect(f.decisions(child).filter(d => d?.outcome === 'skipped')).toMatchObject([
      { reason: 'messaging-disabled', recipient: parent, messageId: original.id },
    ]);
  }
});

it('excludes a revoked singleton from the live notice count even on a limited inbox read', async () => {
  const f = fixture(), parent = f.box.claim('outside'), child = f.session('child', parent.claimId);
  f.send(parent.claimId, child);
  await f.scan(child, 0);
  await f.scan(child, fiveMinutes);
  const req = { method: 'GET', headers: { 'x-shellpuppet-claim': parent.claimId,
    'x-shellpuppet-claim-secret': parent.secret } } as unknown as IncomingMessage;
  const res = { writeHead: vi.fn(), end: vi.fn<(body: string) => void>() };
  const peek = async () => {
    await f.daemon['handleMessages'](req, res as unknown as ServerResponse,
      new URL('http://localhost/messages/inbox?limit=0'), ['messages', 'inbox'], 'client');
    return JSON.parse(res.end.mock.lastCall![0]) as { messages: unknown[]; liveNotices?: number };
  };
  expect(await peek()).toEqual({ messages: [], liveNotices: 1 });
  f.box.configure(true, (from, to) => from.id !== child || to.id !== parent.claimId, new Set());
  expect(await peek()).toEqual({ messages: [] });
  expect(f.box.log().filter(m => m.notice)).toMatchObject([{ state: 'withdrawn', withdrawalReason: 'not-allowed' }]);
});

it('confirms only returned inbox IDs when the same read withdraws a held notice', async () => {
  const f = fixture(), parent = f.session('parent'), child = f.session('child', parent), peer = f.session('peer');
  const noteInboxRead = vi.fn();
  f.daemon['manager'].get(parent)!.noteInboxRead = noteInboxRead;
  f.send(parent, child);
  await f.scan(child, 0);
  await f.scan(child, fiveMinutes);
  const held = f.notices(parent)[0]!.id;
  const message = f.send(peer, parent);
  const prompt = f.box.send(peer, 'name-parent', 'Existing prompt', undefined, { recipient: parent,
    notice: { episode: 123, kind: 'prompt', phase: 'first', parentRevision: 1 } }).id;
  f.box.configure(true, (from, to) => from.id !== child || to.id !== parent, new Set());

  const req = { method: 'GET', headers: {} } as IncomingMessage;
  const res = { writeHead: vi.fn(), end: vi.fn<(body: string) => void>() };
  await f.daemon['callerContext'].run(parent, () => f.daemon['handleMessages'](req, res as unknown as ServerResponse,
    new URL('http://localhost/messages/inbox'), ['messages', 'inbox'], 'client'));
  expect(JSON.parse(res.end.mock.lastCall![0])).toMatchObject({
    messages: [{ id: message, state: 'read' }, { id: prompt, state: 'read' }], liveNotices: 1,
  });
  expect(noteInboxRead).toHaveBeenCalledExactlyOnceWith([message, prompt]);
  expect(f.box.log().find(m => m.id === held)).toMatchObject({ state: 'withdrawn', withdrawalReason: 'not-allowed' });
});

it('coalesces 31 held children into one unread notice and one mailbox wake-up', async () => {
  const f = fixture(), parent = f.session('s1');
  const children = Array.from({ length: 31 }, (_, i) => f.session('child-' + String(i + 1).padStart(2, '0'), parent));
  for (const child of children) {
    f.send(parent, child);
    await f.scan(child, 0, 'draft');
  }
  await f.scan(children[0]!, fiveMinutes, 'draft');
  const first = f.notices(parent)[0]!;
  f.box.markNudged([first.id]);
  f.send(parent, children[0]!);
  for (const child of children.slice(1)) await f.scan(child, fiveMinutes + 60_000, 'draft');
  const entries = f.notices(parent);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ id: first.id, state: 'nudged' });
  const body = entries[0]!.text;
  expect(body).toMatch(/child-01[^\n]*6 min[^\n]*2 messages waiting[^\n]*draft/);
  for (const child of children.slice(1, 8)) expect(body).toContain(child);
  expect(body).not.toContain(children[8]);
  expect(body).toContain('and 23 more');
  expect(f.box.log().filter(m => m.to.id === parent)).toHaveLength(1);
  expect(f.decisions(children[30]!)).toMatchObject([{ outcome: 'coalesced', messageId: first.id }]);
  expect(JSON.stringify(f.box.outbox(children[0]!))).not.toContain(children[1]);
  expect(JSON.stringify(f.box.log({ participantId: children[0]! }))).not.toContain(children[1]);
});

it('admits at most twelve notices in an hour when the parent reads between held children', async () => {
  const f = fixture(), parent = f.session('s1');
  const children = Array.from({ length: 31 }, (_, i) => f.session('s' + String(i + 2), parent));
  const received = new Set<string>();
  for (let round = 0; round < 12; round++) {
    for (const child of children) {
      f.send(parent, child);
      await f.scan(child, round * fiveMinutes);
    }
    for (const child of children) {
      await f.scan(child, (round + 1) * fiveMinutes);
      for (const entry of f.box.inbox(parent)) received.add(entry.id);
      f.box.inbox(child);
    }
  }
  expect(received.size).toBe(12);
  expect(f.decisions(children[1]!)).toHaveLength(12);
  expect(f.decisions(children[1]!).every(d => d?.outcome === 'skipped')).toBe(true);
});

it('requires a hold starting or changing after the read to open the next combined notice', async () => {
  const f = fixture(), parent = f.session('s1'), first = f.session('first', parent);
  const earlier = f.session('earlier', parent), later = f.session('later', parent);
  for (const child of [first, earlier]) f.send(parent, child);
  await f.scan(first, 0);
  await f.scan(earlier, fiveMinutes - 1);
  await f.scan(first, fiveMinutes);
  const read = f.box.inbox(parent)[0]!;
  f.send(parent, later);
  await f.scan(later, fiveMinutes);
  await f.scan(earlier, fiveMinutes * 2 + 1);
  expect(f.notices(parent)).toEqual([]);
  expect(f.decisions(earlier)).toMatchObject([{ outcome: 'skipped', reason: 'hold-predates-read' }]);
  await f.scan(later, fiveMinutes * 2 + 1);
  expect(f.notices(parent)).toHaveLength(1);
  const next = f.notices(parent)[0]!;
  expect(next.id).not.toBe(read.id);
  for (const child of [first, earlier, later]) expect(next.text).toContain(child);
  expect(f.box.log().find(m => m.id === read.id)?.text).toBe(read.text);
});

it('removes cleared or ended children and withdraws the combined notice on the last clear', async () => {
  const f = fixture(), parent = f.session('parent');
  const children = ['first', 'middle', 'last'].map(id => f.session(id, parent));
  for (const child of children) { f.send(parent, child); await f.scan(child, 0); }
  for (const child of children) await f.scan(child, fiveMinutes);
  const id = f.notices(parent)[0]!.id;
  f.box.end('first');
  f.box.inbox('middle');
  const remaining = f.notices(parent);
  expect(remaining).toHaveLength(1);
  expect(remaining[0]).toMatchObject({ id, from: { id: 'last' } });
  expect(remaining[0]!.text).not.toMatch(/first|middle/);
  f.box.inbox('last');
  expect(f.notices(parent)).toEqual([]);
  expect(f.box.log().filter(m => m.notice)).toMatchObject([{ id, state: 'withdrawn', withdrawalReason: 'hold-cleared' }]);
});

it('waits the full recipient interval after withdrawal and retries an ongoing eligible hold', async () => {
  const f = fixture(), parent = f.session('parent');
  const first = f.session('first', parent), second = f.session('second', parent);
  f.send(parent, first);
  await f.scan(first, 0);
  f.send(parent, second);
  await f.scan(second, 100);
  await f.scan(first, fiveMinutes);
  f.box.inbox(first);
  await f.scan(second, fiveMinutes + 100);
  await f.scan(second, fiveMinutes * 2 - 1);
  expect(f.notices(parent)).toEqual([]);
  expect(f.decisions(second)).toMatchObject([{ outcome: 'skipped', reason: 'recipient-interval' }]);
  await f.scan(second, fiveMinutes * 2);
  expect(f.notices(parent)).toHaveLength(1);
  expect(f.decisions(second).map(d => d?.outcome)).toEqual(['skipped', 'accepted']);
});

it('consumes a shared fallback notice by wait and honours admission for every added child', async () => {
  const f = fixture(), recipient = f.session('recipient'), own = f.session('own', recipient);
  const fallback = f.session('fallback'), denied = f.session('denied', recipient);
  for (const id of [own, fallback, denied]) { f.send(recipient, id); await f.scan(id, 0, 'busy'); }
  await f.scan(own, fiveMinutes, 'busy');
  const guard = f.box.noticeNudgeGuard(recipient);
  const waiting = f.box.waitForMessage(recipient, { from: fallback });
  await f.scan(fallback, fiveMinutes, 'busy');
  const notice = (await waiting)!;
  expect(notice.state).toBe('read');
  expect(notice.text).toContain(own);
  expect(notice.text).toContain(fallback);
  expect(buildNudge([notice])).toContain('2 sessions have held mail');
  expect(guard()).toBe(false);
  f.box.configure(true, from => from.id !== denied, new Set());
  await f.scan(denied, fiveMinutes, 'busy');
  expect(f.notices(recipient)).toEqual([]);
  expect(f.decisions(denied)).toMatchObject([{ outcome: 'skipped', reason: 'not-allowed' }]);
});

it('can update a byte-full inbox and promote a previously omitted session when others clear', async () => {
  const f = fixture(), parent = f.session('parent'), sender = f.session('sender');
  const children = Array.from({ length: 12 }, (_, i) => f.session('child-' + String(i).padStart(2, '0'), parent));
  for (const id of children) { f.send(parent, id); await f.scan(id, 0); }
  await f.scan(children[0]!, fiveMinutes);
  const original = f.notices(parent)[0]!;
  const room = Buffer.byteLength(original.text);
  for (let left = MAX_INBOX_BYTES - room; left > 0; left -= MAX_MESSAGE_BYTES) {
    f.box.send(sender, 'name-parent', 'x'.repeat(Math.min(left, MAX_MESSAGE_BYTES)));
  }
  for (const id of children.slice(1)) await f.scan(id, fiveMinutes);
  const full = f.notices(parent)[0]!;
  expect(full.id).toBe(original.id);
  expect(full.text).toContain('more');
  expect(Buffer.byteLength(full.text)).toBeLessThanOrEqual(room);
  for (const id of children.slice(0, -1)) f.box.inbox(id);
  const remaining = f.notices(parent)[0]!;
  expect(remaining.text).toContain(children.at(-1));
  expect(remaining.text).not.toContain(children[0]);
  expect(Buffer.byteLength(remaining.text)).toBeLessThanOrEqual(room);
});

it('recovers a separate audit for each new summary that included an ongoing hold', async () => {
  const f = fixture(), parent = f.session('parent'), first = f.session('first', parent);
  f.send(parent, first);
  await f.scan(first, 0);
  await f.scan(first, fiveMinutes);
  f.box.inbox(parent);
  f.audit.mockImplementation((_actor, action, _child, fields) => {
    if (action === 'parent-notice' && fields?.outcome === 'coalesced') throw new Error('Audit unavailable');
  });
  const ids: string[] = [];
  for (const [i, id] of ['second', 'third'].entries()) {
    f.session(id, parent);
    f.send(parent, id);
    await f.scan(id, (i + 1) * fiveMinutes);
    await f.scan(id, (i + 2) * fiveMinutes);
    ids.push(f.box.inbox(parent)[0]!.id);
  }
  f.box.end(parent);
  const pendingIds = () => {
    const held = new Set<string>();
    f.daemon['notices'].collectMailIds(held);
    return [...held];
  };
  expect(ids.every(id => !f.box.heldMessageIds().has(id))).toBe(true);
  expect(pendingIds()).toEqual(ids);
  f.audit.mockReset();
  await f.scan(first, fiveMinutes * 4);
  f.tickNotices();
  expect(f.decisions(first).map(d => d?.messageId)).toEqual(ids);
  expect(pendingIds()).toEqual([]);
});

it.each(['coalesced', 'hold-cleared', 'not-allowed'])('holds an evicted notice id throughout a %s notification', async reason => {
  const f = fixture(), parent = f.session('parent'), first = f.session('first', parent), second = f.session('second', parent);
  for (const child of [first, second]) {
    f.send(parent, child);
    await f.scan(child, 0);
  }
  await f.scan(first, fiveMinutes);
  const id = f.notices(parent)[0]!.id;
  if (reason !== 'coalesced') {
    for (let i = 1; i < MAX_INBOX_MESSAGES; i++) f.send(second, parent);
  }
  const heldAfterEviction: boolean[] = [];
  f.box.on('state', event => {
    if (event.id !== id || !(event.updated || event.state === 'withdrawn')) return;
    if (event.updated) {
      f.box.inbox(parent);
      f.box.end(parent);
    } else {
      f.send(second, parent); // Evicts the withdrawn entry from the full inbox.
    }
    if (!f.box.log().some(message => message.id === id)) heldAfterEviction.push(f.box.heldMessageIds().has(id));
  });
  if (reason === 'coalesced') await f.scan(second, fiveMinutes);
  else if (reason === 'hold-cleared') f.box.inbox(first);
  else {
    f.box.configure(true, (from, to) => from.id !== first || to.id !== parent, new Set());
    f.notices(parent);
  }
  expect(heldAfterEviction).toEqual([true]);
  expect(f.box.heldMessageIds().has(id)).toBe(false);
});
