import { expect, it } from 'vitest';
import { eventually } from './helpers.js';
import { echoBeforeSubmit, mailFixture } from './nudge-fixture.js';

it('submits the visible nudge through a resize and a click during delivery', async () => {
  const f = await mailFixture('mouse-ready');
  echoBeforeSubmit(f.session);
  const mail = await f.send();
  const delivering = f.confirmed(mail.id);
  await eventually(() => f.input() === mail.line, 5000, 5);
  await f.session.resize(120, 34);
  const click = '\x1b[<0;12;7M';
  const report = f.session.write(click, { terminalReport: true });
  await Promise.all([report, delivering]);
  await eventually(() => f.input() === mail.line + '\r' + click);
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[mail.id]]);
  expect(f.audit('nudge-unconfirmed')).toEqual([]);
}, 45_000);
