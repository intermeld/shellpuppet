import { expect, it, vi } from 'vitest';
import { Mailbox, MAX_INBOX_MESSAGES } from '../../src/core/mailbox.js';

function fixture() {
  const box = new Mailbox({ enabled: true, policy: () => true });
  for (const id of ['child', 'parent', 'peer']) box.register({ id, name: id, kind: 'session' });
  const notice = (episode: number) => box.send('child', 'parent', 'framed notice', undefined, {
    recipient: 'parent', notice: { phase: 'first', kind: 'permission', episode, parentRevision: 1 },
  }).id;
  return { box, notice };
}

it('selects peers before older notices for limited reads and waits', async () => {
  const { box, notice } = fixture();
  const first = notice(1);
  const peer = box.send('peer', 'parent', 'ruling').id;
  expect((await box.waitForMessage('parent'))?.id).toBe(peer);
  expect((await box.waitForMessage('parent', { from: 'child' }))?.id).toBe(first);
  expect(box.inbox('parent', { limit: 1 }).map(m => m.id)).toEqual([peer]);
  expect(box.inbox('parent').map(m => m.id)).toEqual([first]);
});

it('replaces a nudged notice even when every inbox slot is occupied', () => {
  const { box, notice } = fixture();
  const first = notice(1);
  box.markNudged([first]);
  for (let i = 1; i < MAX_INBOX_MESSAGES; i++) box.send('peer', 'parent', 'mail');
  const second = notice(2);
  expect(box.unreadAge(0).filter(m => m.from.id === 'child').map(m => m.id)).toEqual([second]);
  expect(box.inbox('parent', { markRead: false }).filter(m => !m.notice)).toHaveLength(MAX_INBOX_MESSAGES - 1);
});

it('settles a pending wait on the peer when both kinds arrive in one scan', async () => {
  const { box, notice } = fixture();
  const wait = box.waitForMessage('parent', { timeoutMs: 1000 });
  notice(1);
  const peer = box.send('peer', 'parent', 'ruling').id;
  expect((await wait)?.id).toBe(peer);
});

it('keeps waiting when a notice is withdrawn before the wake runs', async () => {
  const { box, notice } = fixture();
  const wait = box.waitForMessage('parent', { timeoutMs: 1000 });
  notice(1);
  box.end('child');
  await Promise.resolve();
  const peer = box.send('peer', 'parent', 'ruling').id;
  expect((await wait)?.id).toBe(peer);
});

it.each(['peer', 'notice'] as const)('selects the live %s when the child ends just after waking a wait', async replacement => {
  const { box, notice } = fixture();
  const wait = box.waitForMessage('parent', { timeoutMs: 1000 });
  notice(1);
  queueMicrotask(() => {
    box.end('child');
    box.send('peer', 'parent', replacement, undefined, replacement === 'notice' ? {
      recipient: 'parent', notice: { phase: 'first', kind: 'prompt', episode: 2, parentRevision: 1 },
    } : undefined);
  });
  expect((await wait)?.text).toBe(replacement);
});

it('keeps the original timeout and sender filter after a withdrawn wake', async () => {
  vi.useFakeTimers();
  try {
    const { box, notice } = fixture();
    const received = vi.fn();
    const wait = box.waitForMessage('parent', { from: 'child', timeoutMs: 1000 }).then(received);
    await vi.advanceTimersByTimeAsync(900);
    notice(1);
    queueMicrotask(() => {
      box.end('child');
      box.send('peer', 'parent', 'other sender');
    });
    await vi.advanceTimersByTimeAsync(99);
    expect(received).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(received).toHaveBeenCalledWith(undefined);
    await wait;
  } finally { vi.useRealTimers(); }
});

it('continues waiting for the original sender when its name changes after withdrawal', async () => {
  const { box, notice } = fixture();
  box.rename('child', 'delegate');
  const wait = box.waitForMessage('parent', { from: 'delegate', timeoutMs: 1000 });
  notice(1);
  await new Promise<void>(resolve => queueMicrotask(() => {
    box.withdrawNotices('pause-ended', { child: 'child' });
    resolve();
  }));
  box.rename('child', 'former-delegate');
  box.rename('peer', 'delegate');
  box.send('peer', 'parent', 'new name holder');
  const expected = box.send('child', 'parent', 'original sender');
  expect((await wait)?.id).toBe(expected.id);
});
