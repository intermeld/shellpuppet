import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { api, eventually } from './helpers.js';
import { echoBeforeSubmit, mailFixture } from './nudge-fixture.js';

it('applies send permissions and nudge limits to live sessions and claims while delivering accepted mail', async () => {
  const f = await mailFixture();
  echoBeforeSubmit(f.session);
  const save = (messaging: unknown) => writeFileSync(join(f.home, 'config.json'), JSON.stringify({
    viewer: { launchMode: 'no-window' }, messaging,
  }));
  const status = () => f.td.daemon['reload']!.status;
  const directory = async () => (await api(f.td.port, f.td.token, '/messages/directory', { headers: f.headers })).body;
  const send = () => api(f.td.port, f.td.token, '/messages', { headers: f.headers, body: { to: 'recipient', text: 'fresh' } });
  const read = () => api(f.td.port, f.td.token, '/messages/inbox', { headers: f.recipient });
  const first = await f.send('before removal');
  save({ ...f.messaging, allow: [] });
  await eventually(async () => JSON.stringify(await directory()) === JSON.stringify({ participants: [] }));
  expect(await send()).toMatchObject({ status: 403, body: { error: 'Messages from sender to recipient are not allowed by messaging.allow.' } });
  await f.confirmed(first.id);
  expect(f.input()).toBe(first.line + '\r');
  expect((await read()).body['messages']).toMatchObject([{ id: first.id, text: 'before removal' }]);

  const revision = status().revision;
  save({ ...f.messaging, nudgeIntervalMs: -1 });
  await eventually(() => status().outcome === 'rejected');
  expect(status().revision).toBe(revision);
  expect((await send()).status).toBe(403);
  save({ ...f.messaging, nudgeIntervalMs: 90_000, nudgesPerMinute: 1 });
  await eventually(async () => JSON.stringify(await directory()).includes('recipient'));
  const second = await f.send('before switch-off');
  await eventually(() => f.session.nudgeReady(Date.now()));
  await f.tick();
  expect(f.input()).toBe(first.line + '\r');
  save({ ...f.messaging, enabled: false });
  await eventually(() => f.td.daemon['reload']!.state.messaging.enabled === false);
  expect(await send()).toEqual({ status: 403, body: { error: 'Messaging is off.' } });
  await f.confirmed(second.id);
  expect(f.input()).toBe(first.line + '\r' + second.line + '\r');
  expect((await read()).body['messages']).toMatchObject([{ id: second.id, text: 'before switch-off' }]);
  expect(await api(f.td.port, f.td.token, '/messages/claims', { body: { name: 'extra' } }))
    .toEqual({ status: 403, body: { error: 'Messaging is off.' } });
  save(f.messaging);
  await eventually(async () => JSON.stringify(await directory()).includes('recipient'));
  expect((await send()).status).toBe(201);
}, 60_000);
