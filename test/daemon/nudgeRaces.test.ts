import { expect, it } from 'vitest';
import { mailboxDelivery } from './mailbox-delivery-fixture.js';

it.each([false, true])('nudges each waiting ID once, including later mail with queueing %j', async queued => {
  const f = mailboxDelivery(({ ids }) => ({ outcome: 'sent', ids, queued }));
  const first = f.send();
  expect(await f.deliver()).toBe('sent');
  expect(await f.deliver()).toBe('done');
  const next = f.send();
  expect(await f.deliver()).toBe('sent');
  expect(await f.deliver()).toBe('done');
  expect(f.lines).toEqual([f.line(first), f.line(next)]);
  expect(f.entries().map(entry => entry.state)).toEqual(['nudged', 'nudged']);
});

it('leaves an unavailable recipient waiting and stops when the session ends', async () => {
  const f = mailboxDelivery(() => ({ outcome: 'wait' }));
  const id = f.send();
  expect(await f.deliver()).toBe('wait');
  expect(f.entries()).toMatchObject([{ id, state: 'waiting' }]);
  f.session.exited = true;
  expect(await f.deliver()).toBe('done');
  expect(f.lines).toEqual([f.line(id)]);
});
