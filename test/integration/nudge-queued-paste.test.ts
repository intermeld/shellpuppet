import { writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { buildNudgeBatch } from '../../src/core/mailbox.js';
import { eventually } from './helpers.js';
import { echoBeforeSubmit, mailFixture, mailReceiptClock } from './nudge-fixture.js';

it('submits once after the programme paints its buffered body', async () => {
  const f = await mailFixture('delayed');
  const mail = await f.send();
  await f.confirmed(mail.id);
  await expect.poll(f.input).toBe(mail.line + '\r');
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[mail.id]]);
}, 45_000);

it('keeps an unpainted paste waiting through empty redraws without a second paste or Enter', async () => {
  const f = await mailFixture('unpainted');
  const mail = await f.send();
  await f.scanUntil(() => f.session.pendingMailReason === 'pending-submit');
  await expect.poll(f.input).toBe(mail.line);
  await eventually(() => f.session.nudgeReady(Date.now()));
  const first = f.session['unconfirmedNudge'];
  await f.tick();
  expect(f.session['unconfirmedNudge']).toBe(first);
  expect(f.input()).toBe(mail.line);
  expect(f.audit('nudge')).toEqual([]);
  expect(f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false })).toMatchObject([
    { id: mail.id, state: 'waiting' },
  ]);
}, 45_000);

it('reselects waiting mail after proving and clearing the stuck idle line', async () => {
  const advanceReceipt = mailReceiptClock();
  const f = await mailFixture('withhold');
  echoBeforeSubmit(f.session);
  const mail = await f.send();
  await f.unconfirmed(mail.id);
  await expect.poll(f.input).toBe(mail.line + '\r');
  expect(f.audit('nudge-unconfirmed').map(entry => entry.meta.messageIds)).toEqual([[mail.id]]);
  expect(f.audit('nudge')).toEqual([]);
  const later = await f.send();
  const current = buildNudgeBatch(f.td.daemon['mailbox'].waitingNudges(f.session.id, 'typed'));
  await f.tick();
  expect(f.input()).toBe(mail.line + '\r');
  expect(f.audit('nudge-unconfirmed')).toHaveLength(1);
  writeFileSync(f.file + '.accept', '');
  advanceReceipt(31_000);
  await f.confirmed(mail.id);
  await f.confirmed(later.id);
  await expect.poll(f.input).toBe(mail.line + '\r\x15' + current.line + '\r');
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[mail.id, later.id]]);
}, 45_000);

it('leaves an edited unconfirmed line with its author, even when they restore its spelling', async () => {
  const f = await mailFixture('withhold');
  echoBeforeSubmit(f.session);
  const mail = await f.send();
  await f.unconfirmed(mail.id);
  await expect.poll(f.input).toBe(mail.line + '\r');
  await f.session.write('x');
  await eventually(() => f.session.nudgeReadyWithLine(mail.line + 'x'));
  await f.tick();
  await f.session.write('\x7f');
  await eventually(() => f.session.nudgeReadyWithLine(mail.line));
  await f.tick();
  expect(f.input()).toBe(mail.line + '\rx\x7f');
  expect(f.audit('nudge-unconfirmed')).toHaveLength(1);
  expect(f.audit('nudge')).toEqual([]);
}, 45_000);
