import { expect, it } from 'vitest';
import { mailboxDelivery } from './mailbox-delivery-fixture.js';

it('marks only the confirmed batch when another message was accepted before confirmation', async () => {
  let complete!: () => void;
  const confirmation = new Promise<void>(resolve => { complete = resolve; });
  const f = mailboxDelivery(async ({ ids }) => {
    await confirmation;
    return { outcome: 'sent', ids, queued: true };
  });
  const first = f.send();
  const delivery = f.deliver();
  const second = f.send();
  expect(f.entries().map(e => e.state)).toEqual(['waiting', 'waiting']);
  complete();
  expect(await delivery).toBe('sent');
  expect(f.entries().map(e => e.state)).toEqual(['nudged', 'waiting']);
  expect(await f.deliver()).toBe('sent');
  expect(f.lines).toEqual([f.line(first), f.line(second)]);
});

it('keeps all IDs waiting until the submit has been confirmed', async () => {
  const f = mailboxDelivery(({ ids }) => ({ outcome: 'unconfirmed', ids, queued: false }));
  const first = f.send();
  expect(await f.deliver()).toBe('wait');
  expect(f.entries()).toMatchObject([{ id: first, state: 'waiting' }]);
});
