import type { WebSocket } from 'ws';

export interface SocketHeartbeat {
  isRecent(): boolean;
  stop(): void;
}

/** Pane evidence ages from opening or a pong. The dashboard event feed also
 * has an expiry action so a lost dashboard can be reopened. */
export function startSocketHeartbeat(ws: WebSocket, intervalMs: number, timeoutMs: number,
  now: () => number, expireDashboardFeed?: () => void): SocketHeartbeat {
  let lastSeen = now();
  let pongs = 0;
  let writing = false;
  let stopped = false;
  let deadline: NodeJS.Timeout | undefined;

  function startDeadline(): void {
    deadline = setTimeout(() => {
      deadline = undefined;
      expireDashboardFeed?.();
    }, timeoutMs);
    deadline.unref();
  }

  const interval = setInterval(() => {
    if (ws.readyState !== ws.OPEN || writing || deadline !== undefined) return;
    if (expireDashboardFeed) {
      // A blocked event feed must also expire if the ping never leaves the queue.
      startDeadline();
      ws.ping();
      return;
    }
    writing = true;
    const beforeWrite = pongs;
    ws.ping(undefined, false, error => {
      writing = false;
      // A ping can wait behind replay bytes. Its callback may also arrive
      // after a pong or after the heartbeat has been stopped.
      if (error || stopped || ws.readyState !== ws.OPEN || pongs !== beforeWrite) return;
      startDeadline();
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
