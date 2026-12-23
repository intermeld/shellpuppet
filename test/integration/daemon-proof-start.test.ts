import { performance } from 'node:perf_hooks';
import * as fs from 'node:fs';
import { expect, it } from 'vitest';
import { ensureDaemon, request } from '../../src/client/http.js';
import type { DaemonConnection } from '../../src/client/http.js';
import { distDaemonEntry, eventually, makeTempHome, removeTempHome } from './helpers.js';

it('starts and reattaches promptly with listener proof enabled', async () => {
  const home = makeTempHome('shellpuppet-proof-timing-');
  let running: DaemonConnection | null = null;
  try {
    const coldAt = performance.now();
    const first = await ensureDaemon({ home, daemonEntry: distDaemonEntry });
    running = first;
    const coldMs = Math.round(performance.now() - coldAt);
    const warmAt = performance.now();
    const second = await ensureDaemon({ home, daemonEntry: distDaemonEntry });
    const warmMs = Math.round(performance.now() - warmAt);
    expect(first.clientProof).toBe(1);
    expect(second.instanceId).toBe(first.instanceId);
    expect(warmMs).toBeLessThan(5_000);
    const timingsPath = process.env['SP_PROOF_TIMING_FILE'];
    if (timingsPath) fs.writeFileSync(timingsPath, JSON.stringify({ coldMs, warmMs }));
  } finally {
    try {
      if (running !== null) {
        const port = running.port;
        try { await request(running, 'POST', '/daemon/shutdown', { force: true }, { home, autoStart: false }); }
        catch { /* The daemon may have already stopped. */ }
        await eventually(async () => {
          try {
            await fetch(`http://127.0.0.1:${String(port)}/health`, { signal: AbortSignal.timeout(300) });
            return false;
          } catch { return true; }
        }, 10_000);
      }
    } finally { removeTempHome(home); }
  }
}, 60_000);
