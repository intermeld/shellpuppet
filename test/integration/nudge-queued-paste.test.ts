import { writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { eventually } from './helpers.js';
import { mailFixture } from './nudge-fixture.js';

it('submits once even when the programme buffers the body without painting it', async () => {
  const f = await mailFixture('delayed');
  const mail = await f.send();
  await f.tick();
  expect(f.input()).toBe(mail.line + '\r');
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[mail.id]]);
}, 45_000);

it('reoffers an unpainted paste when the composer is ready and keeps it waiting through empty redraws', async () => {
  const f = await mailFixture('unpainted');
  const mail = await f.send();
  await f.tick();
  expect(f.input()).toBe(mail.line + '\r');
  await eventually(() => f.session.nudgeReady(Date.now()));
  await f.tick();
  expect(f.input()).toBe((mail.line + '\r').repeat(2));
  expect(f.audit('nudge')).toEqual([]);
  expect(f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false })).toMatchObject([
    { id: mail.id, state: 'waiting' },
  ]);
}, 45_000);

it('retries only the key, audits once, and delivers later mail after the stuck line leaves', async () => {
  const f = await mailFixture('withhold');
  const mail = await f.send();
  await f.tick();
  expect(f.input()).toBe(mail.line + '\r\r');
  expect(f.audit('nudge-unconfirmed').map(entry => entry.meta.messageIds)).toEqual([[mail.id]]);
  expect(f.audit('nudge')).toEqual([]);
  const later = await f.send();
  await f.tick();
  expect(f.input()).toBe(mail.line + '\r\r\r');
  expect(f.audit('nudge-unconfirmed')).toHaveLength(1);
  writeFileSync(f.file + '.accept', '');
  await f.tick();
  expect(f.input()).toBe(mail.line + '\r\r\r\r');
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[mail.id]]);
  await eventually(async () => { await f.tick(); return f.audit('nudge').length === 2; });
  expect(f.input()).toBe(mail.line + '\r\r\r\r' + later.line + '\r');
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[mail.id], [later.id]]);
}, 45_000);

it('leaves an edited unconfirmed line with its author, even when they restore its spelling', async () => {
  const f = await mailFixture('withhold');
  const mail = await f.send();
  await f.tick();
  expect(f.input()).toBe(mail.line + '\r\r');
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
