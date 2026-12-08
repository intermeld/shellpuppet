import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { startSocketHeartbeat } from '../../src/daemon/socketHeartbeat.js';

const interval = 1000;
const timeout = 500;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function fixture() {
  const ping = vi.fn<(data: unknown, mask: boolean, written: (error?: Error) => void) => void>();
  const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, ping });
  const missed = vi.fn();
  const heartbeat = startSocketHeartbeat(socket as unknown as WebSocket, interval, timeout, () => performance.now(), missed);
  vi.advanceTimersByTime(interval);
  const written = ping.mock.calls[0]![2];
  return { socket, heartbeat, ping, written, missed };
}

it('starts the pong deadline when the ping is written, even if the opening evidence has expired', () => {
  const { socket, heartbeat, ping, written, missed } = fixture();
  vi.advanceTimersByTime(4 * interval);
  expect(heartbeat.isRecent()).toBe(false);
  expect(ping).toHaveBeenCalledTimes(1);
  expect(missed).toHaveBeenCalledTimes(0);
  written();
  vi.advanceTimersByTime(timeout - 1);
  expect(missed).toHaveBeenCalledTimes(0);
  vi.advanceTimersByTime(1);
  expect(missed).toHaveBeenCalledTimes(1);
  socket.emit('pong');
  expect(heartbeat.isRecent()).toBe(true);
});

it.each(['close', 'error', 'stop'])('clears the interval and written ping deadline on %s', reason => {
  const { socket, heartbeat, ping, written, missed } = fixture();
  written();
  expect(vi.getTimerCount()).toBe(2);
  if (reason === 'stop') heartbeat.stop();
  else socket.emit(reason);
  heartbeat.stop();
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(4 * interval);
  expect(ping).toHaveBeenCalledTimes(1);
  expect(missed).toHaveBeenCalledTimes(0);
});

it('ignores a queued write callback after the heartbeat stops', () => {
  const { heartbeat, written } = fixture();
  heartbeat.stop();
  written();
  expect(vi.getTimerCount()).toBe(0);
});
