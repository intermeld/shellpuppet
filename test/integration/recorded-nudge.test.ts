import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { runRecordedInput } from './recorded-nudge.js';

it('restores real time when recorded input rejects', async () => {
  const error = new Error('input failed');
  await expect(runRecordedInput(async () => {
    await setImmediate();
    throw error;
  })).rejects.toBe(error);
  expect(vi.isFakeTimers()).toBe(false);
});

it('advances a timer set after several real event loop turns', async () => {
  const elapsed = await runRecordedInput(async () => {
    for (let i = 0; i < 4; i++) await setImmediate();
    const start = performance.now();
    await new Promise<void>(resolve => setTimeout(resolve, 150));
    return performance.now() - start;
  });
  expect(elapsed).toBe(150);
  expect(vi.isFakeTimers()).toBe(false);
});
