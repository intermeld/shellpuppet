import { expect, it } from 'vitest';
import { line, peers, station } from './acceptance-nudges.js';

const restricted = { ...peers, allow: [{ group: 'other', members: ['other'], roles: ['chair' as const] }] };
const denied = { status: 403, body: { error: 'Messages from sender to recipient are not allowed by messaging.allow.' } };
const off = { status: 403, body: { error: 'Messaging is off.' } };

async function directory(s: Awaited<ReturnType<typeof station>>) {
  const result = await s.request('/messages/directory', { headers: s.sender });
  expect(result.status).toBe(200);
  return (result.body['participants'] as { id: string }[]).map(p => p.id);
}

it('6. revoking permission preserves an accepted nudge and inbox entry and refuses the next send', async () => {
  const s = await station();
  const id = await s.accepted('accepted before removal');
  expect(await directory(s)).toContain(s.session);
  await s.revise(restricted);
  // The PTY was already running. Its first available composer is after the edit.
  expect(s.bytes()).toBe('');
  await s.paint({ echoBeforeSubmit: true });
  await s.typed(line(id) + '\r');
  expect((await s.inbox()).messages).toMatchObject([{ id, text: 'accepted before removal' }]);
  expect.soft(await directory(s)).not.toContain(s.session);
  expect(await s.send('after removal')).toEqual(denied);
});

it('6. adding permission admits the same existing claim and session', async () => {
  const s = await station('acceptance-idle', restricted);
  expect(await directory(s)).not.toContain(s.session);
  expect(await s.send('before grant')).toEqual(denied);
  await s.revise(peers);
  expect.soft(await directory(s)).toContain(s.session);
  const id = await s.accepted('after grant');
  await s.paint({ echoBeforeSubmit: true });
  await s.typed(line(id) + '\r');
});

it('6. switching off preserves accepted mail and switching on restores sends and claims', async () => {
  const s = await station();
  const first = await s.accepted('accepted before switch');
  await s.revise({ ...peers, enabled: false });
  expect.soft((await s.environment())['messagingEnabled']).toBe(false);
  await s.paint({ echoBeforeSubmit: true });
  await s.typed(line(first) + '\r');
  expect((await s.inbox()).messages).toMatchObject([{ id: first, text: 'accepted before switch' }]);
  expect.soft(await s.send('while off')).toEqual(off);
  const claim = (name: string) => s.request('/messages/claims', { body: { name } });
  // Compare only the refusal fields so a failed expectation cannot print a secret.
  const whileOff = await claim('new-while-off');
  expect.soft([whileOff.status, whileOff.body['error']]).toEqual([403, off.body.error]);
  const visible = await s.request('/messages/directory', { headers: s.sender });
  if (visible.status === 200) expect.soft(visible.body['participants']).toEqual([]);
  else expect.soft(visible).toEqual(off);
  await s.revise(peers);
  expect((await s.environment())['messagingEnabled']).toBe(true);
  expect(await directory(s)).toContain(s.session);
  expect((await claim('new-while-on')).status).toBe(201);
  const next = await s.accepted('after switch');
  await expect.poll(() => s.state(next), { timeout: 12_000 }).toBe('nudged');
});

it('6. rejects the whole invalid revision and retains the working policy and mailbox', async () => {
  const s = await station();
  const first = await s.accepted('before rejected edit');
  const other = await s.claim('other');
  await s.revise({ ...restricted, enabled: false, nudgeIntervalMs: 0 }, false);
  expect((await s.environment())['messagingEnabled']).toBe(true);
  expect(await directory(s)).toContain(s.session);
  expect((await s.send('still refused', other)).status).toBe(403);
  await s.paint({ echoBeforeSubmit: true });
  await s.typed(line(first) + '\r');
  expect((await s.inbox()).messages).toMatchObject([{ id: first, text: 'before rejected edit' }]);
  const second = await s.accepted('after rejected edit');
  await s.typed(line(first) + '\r' + line(second) + '\r');
});

it.each([
  ['nudgeIntervalMs', { ...peers, nudgeIntervalMs: 60_000 }],
  ['nudgesPerMinute', { ...peers, nudgesPerMinute: 1 }],
] as const)('6. applies a live %s change to a waiting nudge', async (_setting, initial) => {
  const s = await station('acceptance-idle', initial);
  await s.paint({ echoBeforeSubmit: true });
  const first = await s.accepted('first');
  await s.typed(line(first) + '\r');
  await expect.poll(() => s.state(first)).toBe('nudged');
  expect((await s.inbox()).messages).toMatchObject([{ id: first }]);
  const second = await s.accepted('waiting for limit');
  await s.scan(2500);
  expect(s.bytes()).toBe(line(first) + '\r');
  expect(await s.state(second)).toBe('waiting');
  await s.revise(peers);
  await s.typed(line(first) + '\r' + line(second) + '\r', 6000);
});
