import { writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { eventually } from './helpers.js';
import { echoBeforeSubmit, mailFixture } from './nudge-fixture.js';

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

it('retries only the key, audits once, and delivers later mail after the stuck line leaves', async () => {
  const f = await mailFixture('withhold');
  echoBeforeSubmit(f.session);
  const mail = await f.send();
  await f.unconfirmed(mail.id);
  await expect.poll(f.input).toBe(mail.line + '\r\r');
  expect(f.audit('nudge-unconfirmed').map(entry => entry.meta.messageIds)).toEqual([[mail.id]]);
  expect(f.audit('nudge')).toEqual([]);
  const later = await f.send();
  const key = f.session['unconfirmedNudge']!.lastKey;
  await f.scanUntil(() => f.session['unconfirmedNudge']?.lastKey !== key);
  await expect.poll(f.input).toBe(mail.line + '\r\r\r');
  expect(f.audit('nudge-unconfirmed')).toHaveLength(1);
  writeFileSync(f.file + '.accept', '');
  await f.confirmed(mail.id);
  await expect.poll(f.input).toBe(mail.line + '\r\r\r\r');
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[mail.id]]);
  await f.confirmed(later.id);
  await expect.poll(f.input).toBe(mail.line + '\r\r\r\r' + later.line + '\r');
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[mail.id], [later.id]]);
}, 45_000);

it('leaves an edited unconfirmed line with its author, even when they restore its spelling', async () => {
  const f = await mailFixture('withhold');
  echoBeforeSubmit(f.session);
  const mail = await f.send();
  await f.unconfirmed(mail.id);
  await expect.poll(f.input).toBe(mail.line + '\r\r');
  await f.session.write('x');
  await eventually(() => f.session.nudgeReadyWithLine(mail.line + 'x'));
  await f.tick();
  await f.session.write('\x7f');
  await eventually(() => f.session.nudgeReadyWithLine(mail.line));
  await f.tick();
  expect(f.input()).toBe(mail.line + '\r\rx\x7f');
  expect(f.audit('nudge-unconfirmed')).toHaveLength(1);
  expect(f.audit('nudge')).toEqual([]);
}, 45_000);
