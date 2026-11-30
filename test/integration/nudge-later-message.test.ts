import { expect, it, vi } from 'vitest';
import { api, eventually } from './helpers.js';
import { echoBeforeSubmit, mailFixture } from './nudge-fixture.js';

it('finishes the nudge when a wait returns its message and the inbox consumes it during typing', async () => {
  const f = await mailFixture();
  echoBeforeSubmit(f.session);
  const first = await f.send();
  const renderer = f.session['renderer'];
  const flush = renderer.flush.bind(renderer);
  let release!: () => void;
  const readDuringPaste = new Promise<void>(resolve => { release = resolve; });
  const drain = vi.spyOn(renderer, 'flush').mockImplementation(async () => {
    if (f.session.hasUnconfirmedMail) await readDuringPaste;
    await flush();
  });
  const delivering = f.confirmed(first.id);
  let later;
  try {
    await eventually(() => f.input() === first.line, 5000, 10);
    const wait = await api(f.td.port, f.td.token, '/messages/wait?timeoutMs=0', { headers: f.recipient });
    expect(wait.body['message']).toMatchObject({ id: first.id, text: 'private body' });
    const read = await api(f.td.port, f.td.token, '/messages/inbox', { headers: f.recipient });
    expect(read.body['messages']).toMatchObject([{ id: first.id, state: 'read' }]);
    later = await f.send('later');
  } finally { release(); drain.mockRestore(); await delivering; }
  expect(f.input()).toBe(first.line + '\r');
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[first.id]]);
  await eventually(() => f.session.nudgeReady(Date.now()));
  await f.confirmed(later.id);
  expect(f.input()).toBe(first.line + '\r' + later.line + '\r');
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[first.id], [later.id]]);
}, 45_000);
