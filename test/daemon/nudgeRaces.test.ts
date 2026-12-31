import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { Session } from '../../src/core/session.js';
import { syntheticPty } from '../fixtures/syntheticPty.js';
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

it('finishes a nudge without writing while the terminal is waiting for its exit code', async () => {
  const pty = syntheticPty('win32');
  const session = new Session('recipient', { command: process.execPath, agent: 'claude', cols: 120, rows: 34 }, pty.deps);
  const mail = mailboxDelivery(batch => session.deliverMailNudge(batch, () => session.lastChangeAt() + 2000));
  pty.paint(readFileSync(new URL('../fixtures/reasoning/claude-answered.ansi', import.meta.url), 'utf8') + '\x1b[31;3H');
  await session.snapshot();
  session.nudgeState(session.lastChangeAt());
  expect(session.nudgeReady(session.lastChangeAt() + 2000)).toBe(true);
  mail.send();
  vi.useFakeTimers();
  try {
    pty.end();
    await vi.advanceTimersByTimeAsync(10);
    expect(session.exited).toBe(false);
    await expect(mail.deliver()).resolves.toBe('done');
    expect(pty.writes).toEqual([]);
  } finally {
    pty.record(0);
    await vi.advanceTimersByTimeAsync(100);
    vi.useRealTimers();
    await session.kill();
  }
});
