import * as path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { SessionManager } from '../../src/core/manager.js';
import { queueConsoleHostEnd, sweepConsoleHostsOnStop, whenConsoleHostBatchSettled } from '../../src/core/windowsConsoleHost.js';
import { api, repoRoot, startTestDaemon } from './helpers.js';

const query = vi.hoisted(() => ({ calls: 0, busy: true, timeout: 0 }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile(file: string, args: string[], options: { timeout?: number }, callback: (error: Error | null, stdout: string) => void) {
      if (file === 'powershell.exe' && args.some(arg => arg.includes(`Get-CimInstance Win32_Process -Filter "ParentProcessId=${String(process.pid)}"`))) {
        query.calls++;
        query.timeout = options.timeout ?? 0;
        callback(query.busy ? Object.assign(new Error('busy'), { killed: true }) : null, '');
        return { unref() {} };
      }
      return actual.execFile(file, args, options, callback);
    },
  };
});

const { execFile } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
const run = promisify(execFile);
async function status(home: string, json: boolean): Promise<string> {
  const result = await run(process.execPath,
    [path.join(repoRoot, 'dist', 'cli', 'index.js'), 'daemon', 'status', ...(json ? ['--json'] : [])], {
      env: { ...process.env, SHELLPUPPET_HOME: home }, windowsHide: true,
    });
  return result.stdout;
}

describe('daemon status and stop with pending console host releases', () => {
  it('shows the pending count in both status formats on Windows', async () => {
    const daemon = await startTestDaemon();
    try {
      query.busy = true;
      queueConsoleHostEnd({ id: 'first', window: { t0: 0, t1: 0 }, log: vi.fn() });
      queueConsoleHostEnd({ id: 'second', window: { t0: 1, t1: 1 }, log: vi.fn() });
      await whenConsoleHostBatchSettled();
      const json = JSON.parse(await status(daemon.home, true)) as Record<string, unknown>;
      const text = await status(daemon.home, false);
      if (process.platform === 'win32') {
        expect(json['pendingConsoleHostReleases']).toBe(2);
        expect(text).toContain('pending console host releases: 2');
      } else {
        expect(json).not.toHaveProperty('pendingConsoleHostReleases');
        expect(text).not.toContain('pending console host releases');
      }
    } finally {
      query.busy = false;
      await daemon.stop();
    }
  });

  it.skipIf(process.platform !== 'win32')('sweeps once on overlapping stops after three timeouts', async () => {
    const daemon = await startTestDaemon();
    try {
      query.calls = 0;
      query.busy = true;
      const log = vi.fn();
      queueConsoleHostEnd({ id: 'ending', window: { t0: 0, t1: 0 }, log });
      await whenConsoleHostBatchSettled();
      expect(query.calls).toBe(3);
      query.busy = false;
      await Promise.all([daemon.daemon.stop(), daemon.daemon.stop()]);
      expect(query.calls).toBe(4);
      expect(log).toHaveBeenCalledWith('info', 'console host check complete', {
        id: 'ending', reason: 'no console host was found near the session window',
      });
    } finally {
      query.busy = false;
      await daemon.stop();
    }
  });

  it.skipIf(process.platform !== 'win32')('honours a spent caller deadline at the shutdown endpoint', async () => {
    const daemon = await startTestDaemon({ exitProcessOnStop: true });
    try {
      query.calls = 0;
      query.busy = true;
      queueConsoleHostEnd({ id: 'deadline', window: { t0: 0, t1: 0 }, log: vi.fn() });
      await whenConsoleHostBatchSettled();
      expect(query.calls).toBe(3);
      query.busy = false;
      const response = await api(daemon.port, daemon.token, '/daemon/shutdown', {
        body: { consoleHostDeadline: Date.now() - 1 },
      });
      expect(response.status).toBe(200);
      await daemon.daemon.stop();
      expect(query.calls).toBe(3);
    } finally {
      query.busy = false;
      await daemon.stop();
      await sweepConsoleHostsOnStop(Date.now() + 5_000);
    }
  });

  it.skipIf(process.platform !== 'win32')('bounds shutdown by the earliest connected standalone preflight', async () => {
    const daemon = await startTestDaemon({ exitProcessOnStop: true });
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const observe = (budget: number, signal: AbortSignal) => fetch(`http://127.0.0.1:${String(daemon.port)}/daemon/stop-info`, {
      headers: { authorization: 'Bearer ' + daemon.token, 'x-shellpuppet-stop-deadline': String(start + budget) }, signal,
    });
    const active = new AbortController();
    const abandoned = new AbortController();
    try {
      const dropped = new Promise<void>(resolve => daemon.daemon['server'].once('request', (_req, res) => {
        res.once('close', resolve);
      }));
      await observe(3_000, abandoned.signal);
      abandoned.abort();
      await dropped;
      await observe(20_000, active.signal);
      await observe(35_000, active.signal);
      clock.mockReturnValue(start + 12_000);
      query.busy = false;
      query.calls = 0;
      queueConsoleHostEnd({ id: 'waiting', window: { t0: 0, t1: 0 }, log: vi.fn() });
      await daemon.daemon.stop({ consoleHostDeadline: start + 40_000 });
      expect(query.calls).toBe(1);
      expect(query.timeout).toBe(6_000);
    } finally {
      active.abort();
      abandoned.abort();
      clock.mockRestore();
      await daemon.stop();
    }
  });

  it.skipIf(process.platform !== 'win32')('passes the standalone CLI deadline through to the daemon', async () => {
    const daemon = await startTestDaemon({ exitProcessOnStop: true });
    // The watcher holds this test process. Refuse the request after reading
    // its options so the real CLI can close the watcher and return.
    const stop = vi.spyOn(daemon.daemon, 'stop').mockImplementation(() => { throw new Error('test stop refused'); });
    try {
      const before = Date.now();
      await expect(run(process.execPath, [path.join(repoRoot, 'dist', 'cli', 'index.js'), 'daemon', 'stop'], {
        env: { ...process.env, SHELLPUPPET_HOME: daemon.home }, windowsHide: true,
      })).rejects.toThrow();
      expect(stop).toHaveBeenCalledOnce();
      const deadline = stop.mock.calls[0]?.[0]?.consoleHostDeadline;
      expect(deadline).toBeGreaterThanOrEqual(before + 63_000);
      expect(deadline).toBeLessThanOrEqual(Date.now() + 63_000);
    } finally {
      stop.mockRestore();
      await daemon.stop();
    }
  });

  it.skipIf(process.platform !== 'win32')('allows a host lookup after live embedded teardown and charges the time already spent', async () => {
    const daemon = await startTestDaemon();
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const live = vi.spyOn(SessionManager.prototype, 'liveCount').mockReturnValue(2);
    const teardown = vi.spyOn(SessionManager.prototype, 'killAll').mockImplementation(() => {
      clock.mockReturnValue(start + 12_000);
      queueConsoleHostEnd({ id: 'ended-by-stop', window: { t0: 0, t1: 0 }, log: vi.fn() });
      return Promise.resolve();
    });
    try {
      query.busy = false;
      query.calls = 0;
      await daemon.daemon.stop();
      expect(query.calls).toBe(1);
      expect(query.timeout).toBe(33_000);
    } finally {
      teardown.mockRestore();
      live.mockRestore();
      clock.mockRestore();
      await daemon.stop();
    }
  });
});
