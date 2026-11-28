import { expect, it } from 'vitest';
import { api, eventually } from './helpers.js';
import { mailFixture } from './nudge-fixture.js';

it('finishes the nudge when a wait returns its message and the inbox consumes it during typing', async () => {
  const f = await mailFixture();
  const first = await f.send();
  const submit = f.session['agentModule']!.input!.submit!;
  Object.assign(f.session, { agentModule: { ...f.session['agentModule'], input: { submit: { ...submit, delayMs: 900 } } } });
  const delivering = f.tick();
  await eventually(() => f.input() === first.line, 5000, 10);
  const wait = await api(f.td.port, f.td.token, '/messages/wait?timeoutMs=0', { headers: f.recipient });
  expect(wait.body['message']).toMatchObject({ id: first.id, text: 'private body' });
  const read = await api(f.td.port, f.td.token, '/messages/inbox', { headers: f.recipient });
  expect(read.body['messages']).toMatchObject([{ id: first.id, state: 'read' }]);
  const later = await f.send('later');
  await delivering;
  expect(f.input()).toBe(first.line + '\r');
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[first.id]]);
  await eventually(() => f.session.nudgeReady(Date.now()));
  await f.tick();
  expect(f.input()).toBe(first.line + '\r' + later.line + '\r');
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[first.id], [later.id]]);
}, 45_000);
