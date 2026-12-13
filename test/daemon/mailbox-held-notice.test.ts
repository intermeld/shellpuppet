import { expect, it, onTestFinished, vi } from 'vitest';
import { buildNudge } from '../../src/core/mailbox.js';
import type { Session } from '../../src/core/session.js';
import { NULL_LOGGER } from '../../src/core/types.js';
import type { Auditor } from '../../src/daemon/audit.js';
import { Daemon } from '../../src/daemon/server.js';
import { makeTempHome, removeTempHome } from '../integration/helpers.js';

const fiveMinutes = 300_000;

function fixture() {
  const home = makeTempHome();
  let time = 0;
  let block = 'unknown-composer';
  const audit = vi.fn<Auditor['record']>();
  const daemon = new Daemon({ home, logger: NULL_LOGGER, now: () => time, monotonicNow: () => time,
    audit: { captureContent: false, record: audit, recordRequired: audit } });
  const box = daemon['mailbox'];
  box.configure(true, () => true, new Set());
  onTestFinished(() => { daemon['notices'].stop(); removeTempHome(home); });
  const session = (id: string, parent?: string) => {
    const label = 'name-' + id;
    const s = { id, label, cwd: home, agent: 'generic', parent, parentRevision: 1,
      pendingSchedule: () => undefined, deliverMailNudge: () => Promise.resolve(block === 'unknown-composer' ?
        { outcome: 'unknown' } : { outcome: 'wait', reason: block }) };
    daemon['manager']['sessions'].set(id, s as unknown as Session);
    box.register({ kind: 'session', id, name: label });
    return id;
  };
  const send = (from: string, to: string) => box.send(from, 'name-' + to, 'private peer text').id;
  const scan = async (id: string, at: number, reason = 'unknown-composer') => {
    time = at;
    block = reason;
    await daemon['deliverNudge'](id);
  };
  const notices = (to: string) => box.inbox(to, { markRead: false }).filter(m => m.notice);
  const decisions = (id: string) => audit.mock.calls.filter(([, action, subject, meta]) =>
    action === 'parent-notice' && subject === id && meta?.kind === 'mail-held' && meta.outcome !== 'withdrawn')
    .map(([, , , fields]) => fields);
  return { box, session, send, scan, notices, decisions };
}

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
  expect(entry!.text).toContain('input box could not be recognised');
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

it('prefers a live outside parent and treats an unpainted or unrecognised box as one condition', async () => {
  const f = fixture(), parent = f.box.claim('outside').claimId, child = f.session('s1', parent);
  const sender = f.session('s2');
  f.send(sender, child);
  await f.scan(child, 0, 'unpainted');
  await f.scan(child, fiveMinutes, 'unknown-composer');
  expect(f.notices(parent)).toHaveLength(1);
  await f.scan(child, fiveMinutes + 1, 'unpainted');
  await f.scan(child, fiveMinutes * 2 + 1);
  expect(f.decisions(child)).toHaveLength(1);
  expect(f.notices(sender)).toEqual([]);
});

it('keeps delivery and stranded-line bookkeeping out of the held-mail notice', async () => {
  const f = fixture(), parent = f.session('s1'), child = f.session('s2', parent);
  f.send(parent, child);
  await f.scan(child, 0, 'expired-line');
  await f.scan(child, fiveMinutes, 'expired-line');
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
