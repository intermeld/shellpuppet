import { expect, it, onTestFinished, vi } from 'vitest';
import { UNCONFIRMED_OWN_LINE } from '../../src/core/session.js';
import { line, station } from './acceptance-nudges.js';
import { mailReceiptClock } from './nudge-fixture.js';

async function unconfirmed() {
  const s = await station('acceptance-sticky', undefined, true);
  // The daemon answers the Windows console's opening query before the program
  // starts. Watch the writes only once the program has painted.
  await s.paint({ echoBeforeSubmit: true });
  const writes = vi.spyOn(s.recipient['pty'], 'write');
  const atUnconfirmed: string[] = [];
  const record = s.audit.record.bind(s.audit);
  const audit = vi.spyOn(s.audit, 'record').mockImplementation((...args) => {
    record(...args);
    if (args[1] === 'nudge-unconfirmed' && args[2] === s.session) {
      atUnconfirmed.push(writes.mock.calls.map(([bytes]) => bytes.toString()).join(''));
    }
  });
  onTestFinished(() => { audit.mockRestore(); writes.mockRestore(); });
  const id = await s.accepted('composer keeps the pasted line');
  const body = line(id);
  await s.firstSubmit();
  await expect.poll(s.bytes, { timeout: 12_000 }).toContain(body + '\r');
  // This PTY ignores Enter and continuously shows the exact line. The first
  // submit key cannot establish that the turn started or was queued.
  expect.soft(await s.state(id), 'unconsumed submit').toBe('waiting');
  const failures = () => s.audits('nudge-unconfirmed');
  await expect.poll(async () => {
    if (!failures().length) await s.scan();
    return failures().length;
  }, { timeout: 10_000 }).toBe(1);
  expect(atUnconfirmed).toEqual([body + '\r']);
  await s.typed(body + '\r');
  expect(await s.state(id)).toBe('waiting');
  return { s, id, body, failures };
}

it('holds an ignored idle Enter and releases it once after ten minutes', async () => {
  const advanceReceipt = mailReceiptClock();
  const { s, id, body, failures } = await unconfirmed();
  advanceReceipt(31_000);
  await expect.poll(s.afterScan(() => s.recipient.hasOwnedExpiredMail)).toBe(true);
  expect(s.audits('nudge-held').map(entry => entry.meta)).toContainEqual({
    reason: UNCONFIRMED_OWN_LINE, messageIds: [id], count: 1,
  });
  const next = await s.accepted('waiting during the hold');
  advanceReceipt(600_000);
  const releases = () => s.audits('nudge-released').filter(entry => entry.meta?.reason === UNCONFIRMED_OWN_LINE).length;
  await expect.poll(s.afterScan(releases)).toBe(1);
  await s.scan();
  expect(failures()).toHaveLength(1);
  expect(await s.state(id)).toBe('waiting');
  expect(await s.state(next)).toBe('waiting');
  expect(s.bytes()).toBe(body + '\r');
});

it('8. leaves the person-edited line in place across later scans', async () => {
  const s = await station('acceptance-sticky');
  await s.paint();
  const body = line(await s.accepted('edit the unconsumed line'));
  await expect.poll(s.bytes, { timeout: 12_000 }).toContain(body + '\r');
  await expect.poll(s.screen).toContain(body);
  const viewer = await s.viewer();
  viewer.send('!');
  await expect.poll(s.screen, { timeout: 12_000 }).toContain(body + '!');
  const before = s.bytes();
  expect(before.slice(0, body.length)).toBe(body);
  expect(before.slice(body.length)).toBe('\r!');
  const next = await s.accepted('waiting behind the edited line');
  await s.scanAfterInputSettles();
  expect(s.bytes(), 'no resubmit, erase or second body after the edit').toBe(before);
  expect(await s.screen()).toContain(body + '!');
  expect(await s.state(next)).toBe('waiting');
});

it('releases an expired nudge as soon as the recipient peeks', async () => {
  const advanceReceipt = mailReceiptClock();
  const { s, id, body } = await unconfirmed();
  advanceReceipt(31_000);
  await expect.poll(s.afterScan(() => s.recipient.hasOwnedExpiredMail)).toBe(true);
  await s.scan();
  expect((await s.inbox(false)).messages.map(m => m.id)).toEqual([id]);
  expect(s.recipient.hasOwnedExpiredMail).toBe(false);
  expect(await s.state(id)).toBe('nudged');
  const next = await s.accepted('after the late read');
  await s.scan();
  expect(await s.state(next)).toBe('waiting');
  await s.typed(body + '\r');
  expect(s.audits('nudge-released')).toHaveLength(1);
});
