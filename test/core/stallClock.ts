import { onTestFinished, vi } from 'vitest';
import { STALL_SETTLE_MS } from '../../src/core/reasoning.js';
import type { Session } from '../../src/core/session.js';

export function useStallClock(session: Session, output: (data: string) => void) {
  // Leave setImmediate real so viewportLines can await the deferred output comparison.
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });

  return async (data: string) => {
    output(data);
    // Parse xterm's queued write without advancing past the discovery timer.
    vi.advanceTimersByTime(0);
    await session.viewportLines();
  };
}

export const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
export const settleStall = () => advance(STALL_SETTLE_MS + 1);

// A resize can require a second check for a missing frame. Allow the same
// interval before a partial redraw so its first check can run immediately.
export const STALL_CHECK_MS = 250;
export const settleWithCheck = () => advance(STALL_SETTLE_MS + STALL_CHECK_MS);
