import { expect, it } from 'vitest';
import { Mailbox, type HeldMail } from '../../src/core/mailbox.js';
import { heldMailNoticeBody } from '../../src/daemon/parentNotices.js';

it('reports a held non-plan side panel after fifteen minutes and names it in the notice', () => {
  let now = 1_000;
  const holds: HeldMail[] = [];
  const mailbox = new Mailbox({ enabled: true, policy: () => true, now: () => now,
    monotonicNow: () => now, onHeldMail: (_id, hold) => holds.push(hold) });
  mailbox.register({ kind: 'session', id: 'parent', name: 'parent' });
  mailbox.register({ kind: 'session', id: 'child', name: 'child' });
  mailbox.send('parent', 'child', 'Message waiting');
  mailbox.observeNudgeHold('child', 'side-panel-open');
  now += 14 * 60_000;
  mailbox.observeNudgeHold('child', 'side-panel-open');
  expect(holds).toEqual([]);
  now += 60_000;
  mailbox.observeNudgeHold('child', 'side-panel-open');
  expect(holds).toMatchObject([{ reason: 'side-panel-open', ageMs: 15 * 60_000, count: 1 }]);
  expect(heldMailNoticeBody({ id: 'child', label: null, cwd: 'C:/work', agent: 'claude' }, holds[0]!))
    .toContain('a side panel is open');
});
