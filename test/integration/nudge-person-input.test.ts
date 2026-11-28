import { expect, it } from 'vitest';
import { eventually } from './helpers.js';
import { mailFixture } from './nudge-fixture.js';

it.each(['\r', '\x15'])('delivers after a person submits or clears their draft with %j', async key => {
  const f = await mailFixture('editor');
  await f.session.write('my draft');
  await eventually(() => f.session.nudgeReadyWithLine('my draft'));
  const mail = await f.send();
  await f.tick();
  expect(f.input()).toBe('my draft');
  await f.session.write(key);
  await eventually(async () => { await f.tick(); return f.audit('nudge').length === 1; }, 5000);
  expect(f.input()).toBe('my draft' + key + mail.line + '\r');
}, 45_000);

it('applies a person’s typing after the nudge has been submitted', async () => {
  const f = await mailFixture('editor');
  const mail = await f.send();
  const delivering = f.tick();
  await eventually(() => f.input() === mail.line, 5000, 5);
  await Promise.all([f.session.write('my reply'), delivering]);
  await eventually(() => f.session.nudgeReadyWithLine('my reply'));
  expect(f.input()).toBe(mail.line + '\rmy reply');
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[mail.id]]);
}, 45_000);
