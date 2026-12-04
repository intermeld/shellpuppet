import * as path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { queueConsoleHostEnd, whenConsoleHostBatchSettled } from '../../src/core/windowsConsoleHost.js';
import { repoRoot, startTestDaemon } from './helpers.js';

const query = vi.hoisted(() => ({ calls: 0, busy: true }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile(file: string, args: string[], options: object, callback: (error: Error | null, stdout: string) => void) {
      if (file === 'powershell.exe' && args.some(arg => arg.includes(`Get-CimInstance Win32_Process -Filter "ParentProcessId=${String(process.pid)}"`))) {
        query.calls++;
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
      expect(log).toHaveBeenCalledWith('info', 'console host not ended', {
        id: 'ending', reason: 'no console host was found in the session window',
      });
    } finally {
      query.busy = false;
      await daemon.stop();
    }
  });
});
