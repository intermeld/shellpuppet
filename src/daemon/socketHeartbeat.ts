import type { WebSocket } from 'ws';

export interface SocketHeartbeat {
  isRecent(): boolean;
  stop(): void;
}

/** Opening and receiving a pong are evidence that a peer is present.
 * Only callers that already expire silent sockets supply a timeout action. */
export function startSocketHeartbeat(ws: WebSocket, intervalMs: number, timeoutMs: number,
  now: () => number, onMissedPong?: () => void): SocketHeartbeat {
  let lastSeen = now();
  let pongs = 0;
  let writing = false;
  let stopped = false;
  let deadline: NodeJS.Timeout | undefined;

  const interval = setInterval(() => {
    if (ws.readyState !== ws.OPEN || writing || deadline !== undefined) return;
    writing = true;
    const beforeWrite = pongs;
    ws.ping(undefined, false, error => {
      writing = false;
      // A ping can wait behind replay bytes. Its callback may also arrive
      // after a pong or after the heartbeat has been stopped.
      if (error || stopped || ws.readyState !== ws.OPEN || pongs !== beforeWrite) return;
      deadline = setTimeout(() => {
        deadline = undefined;
        onMissedPong?.();
      }, timeoutMs);
      deadline.unref();
    });
  }, intervalMs);
  interval.unref();

  function onPong(): void {
    pongs++;
    lastSeen = now();
    clearTimeout(deadline);
    deadline = undefined;
  }
  function stop(): void {
    if (stopped) return;
    stopped = true;
    clearInterval(interval);
    clearTimeout(deadline);
    ws.off('pong', onPong);
    ws.off('error', stop);
    ws.off('close', stop);
  }
  ws.on('pong', onPong);
  ws.once('error', stop);
  ws.once('close', stop);
  return { isRecent: () => !stopped && now() - lastSeen < intervalMs + timeoutMs, stop };
}
