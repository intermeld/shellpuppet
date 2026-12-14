import { type ChildProcess, execFile } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { SessionManager } from '../../src/core/manager.js';
import { compilePolicy } from '../../src/core/policy.js';
import { NULL_LOGGER, type Logger } from '../../src/core/types.js';
import { acquireProcessNameReader, waitForClosingProcessNameReaders } from '../../src/core/windowsProcessName.js';
import { windowsReaderJob } from '../../src/core/windowsReaderJob.js';

type Reader = ReturnType<typeof acquireProcessNameReader>;

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function withUnresponsiveReader(check: (reader: Reader, pids: number[], job: ChildProcess, logger: Logger) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'reader-release-'));
  const program = join(dir, 'PowerShell', '7', 'pwsh.exe');
  const source = join(dir, 'StandIn.cs');
  const stop = join(dir, 'stop');
  const framework = join(process.env['SystemRoot']!, 'Microsoft.NET');
  const compiler = ['Framework64', 'Framework'].map(name => join(framework, name, 'v4.0.30319', 'csc.exe')).find(existsSync)!;
  // Publish each PID on entry. A slow or failed child start still leaves evidence of the parent.
  const fixture = `
using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
class StandIn {
  static void Main(string[] args) {
    string dir = Environment.GetEnvironmentVariable("TEST_READER_DIR");
    bool isChild = args.Length == 1 && args[0] == "child";
    using (var self = Process.GetCurrentProcess()) {
      string marker = Path.Combine(dir, isChild ? "child.pid" : "parent.pid");
      File.WriteAllText(marker + ".tmp", self.Id.ToString());
      File.Move(marker + ".tmp", marker);
      if (!isChild) {
        using (Process.Start(new ProcessStartInfo(self.MainModule.FileName, "child") {
          UseShellExecute = false, CreateNoWindow = true
        })) { }
      }
    }
    while (!File.Exists(Path.Combine(dir, "stop"))) Thread.Sleep(20);
  }
}`;
  let reader: Reader | undefined;
  let job: ChildProcess | undefined;
  let spawnError: string | undefined;
  const began = performance.now();
  const elapsed = () => Math.round(performance.now() - began);
  const events: string[] = [];
  const note = (message: string) => events.push(`${elapsed()} ms ${message}`);
  const logger = { ...NULL_LOGGER, warn: vi.fn<Logger['warn']>() };
  const children = channel('child_process');
  const observe = (message: unknown) => {
    const child = (message as { process: ChildProcess }).process;
    child.once('spawn', () => {
      if (basename(child.spawnfile) !== 'reader-job.exe') return;
      job = child;
      note(`supervisor PID ${child.pid} spawned for ${child.spawnargs[1]}`);
      child.once('exit', (code, signal) => note(`supervisor exited (code ${code}, signal ${signal})`));
    });
    child.once('error', error => {
      if (basename(child.spawnfile) === 'reader-job.exe') spawnError = String(error);
    });
  };
  const processes = ['parent', 'child'].map(role => ({ role, marker: join(dir, role + '.pid'), pid: 0 }));
  function readMarkers() {
    for (const entry of processes) {
      if (entry.pid || !existsSync(entry.marker)) continue;
      const pid = Number(readFileSync(entry.marker, 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid ${entry.role} PID in ${entry.marker}`);
      entry.pid = pid;
      note(`${entry.role} PID ${pid} observed`);
    }
  }
  let failure: unknown;
  try {
    mkdirSync(join(dir, 'PowerShell', '7'), { recursive: true });
    writeFileSync(source, fixture);
    await promisify(execFile)(compiler, ['/nologo', '/out:' + program, source], { windowsHide: true, timeout: 10_000 });
    vi.stubEnv('ProgramFiles', dir);
    vi.stubEnv('TEST_READER_DIR', dir);
    children.subscribe(observe);
    note('stand-in compiled, acquiring reader');
    const startMs = 10_000;
    const deadline = performance.now() + startMs;
    reader = acquireProcessNameReader(logger);
    // Observe the same cached preparation that acquire just started.
    let preparation = 'pending';
    void windowsReaderJob().then(file => { preparation = file ? 'ready' : 'unavailable'; note('supervisor executable ' + preparation); });
    for (;;) {
      readMarkers();
      const state = processes.map(({ role, pid }) => ({ role, pid: pid || null, alive: pid ? alive(pid) : null }));
      const exited = job && (job.exitCode !== null || job.signalCode !== null);
      const remaining = deadline - performance.now();
      if (spawnError || preparation === 'unavailable' || exited || state.some(p => p.alive === false) || remaining <= 0) {
        const reason = remaining <= 0 ? `timed out (startup budget ${startMs} ms)` : 'failed before readiness';
        throw new Error(`Unresponsive reader fixture ${reason} after ${elapsed()} ms. ` + JSON.stringify({
          preparation, supervisorPid: job?.pid ?? null, exitCode: job?.exitCode ?? null, signal: job?.signalCode ?? null,
          spawnError: spawnError ?? null, standIns: state, events, readerWarnings: logger.warn.mock.calls,
        }));
      }
      if (job && state.every(p => p.alive)) break;
      await delay(Math.min(50, remaining));
    }
    await check(reader, processes.map(p => p.pid), job, logger);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    children.unsubscribe(observe);
    reader?.release();
    vi.unstubAllEnvs();
    try {
      writeFileSync(stop, '');
      await waitForClosingProcessNameReaders();
      // Even if neither marker arrived, this handle owns the entire Windows Job Object.
      if (job && job.exitCode === null && job.signalCode === null) job.kill();
      await vi.waitFor(() => {
        readMarkers();
        expect([job?.pid, ...processes.map(p => p.pid)].filter(pid => pid && alive(pid))).toEqual([]);
      }, { timeout: 5_000 });
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    } catch (cleanup) {
      if (failure) throw new AggregateError([failure, cleanup], `${String(failure)}\nFixture cleanup failed: ${String(cleanup)}`);
      throw cleanup;
    }
  }
}

const windowsTest = it.runIf(process.platform === 'win32');

windowsTest('ends an unresponsive reader and its child after the last release', async () => {
  await withUnresponsiveReader(async (first, pids) => {
    const last = acquireProcessNameReader();
    try {
      expect(await first.read(process.pid, performance.now() + 150)).toBeUndefined();
      first.release();
      expect(pids.every(alive)).toBe(true);
      const pending = last.read(process.pid, performance.now() + 60_000);
      last.release();
      expect(await pending).toBeUndefined();
      // Shutdown can follow a natural exit with no sessions left in the manager.
      const stopped = new SessionManager(compilePolicy(undefined)).killAll().then(() => pids.map(alive));
      await vi.waitFor(() => expect(pids.map(alive)).toEqual([false, false]), { interval: 20, timeout: 1000 });
      expect(await stopped).toEqual([false, false]);
    } finally { last.release(); }
  });
}, 20_000);

windowsTest.each([
  { fault: 'kill returns false', handleResult: false, denyPidKill: false },
  { fault: 'kill returns true without an exit and Windows refuses the PID retry', handleResult: true, denyPidKill: true },
])('bounds manager shutdown when $fault', async ({ handleResult, denyPidKill }) => {
  await withUnresponsiveReader(async (reader, pids, job, logger) => {
    // As in the D1 probe, fill the unread pipe so EOF cannot reach the supervisor's input loop.
    const deadline = performance.now() + 60_000;
    const pending = Array.from({ length: 6000 }, () => reader.read(process.pid, deadline));
    await delay(500);
    const killPid = process.kill.bind(process);
    const handleKill = vi.spyOn(job, 'kill').mockReturnValueOnce(handleResult);
    const pidRetry = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (denyPidKill && pid === job.pid && signal !== 0) throw new Error('injected PID kill refusal');
      return killPid(pid, signal);
    });
    try {
      if (denyPidKill) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldClearNativeTimers: true });
      const releasedAt = performance.now();
      reader.release();
      await Promise.all(pending);
      let elapsedMs: number | undefined;
      void new SessionManager(compilePolicy(undefined)).killAll().then(() => { elapsedMs = performance.now() - releasedAt; });
      if (denyPidKill) {
        await vi.advanceTimersByTimeAsync(999);
        expect(elapsedMs).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(elapsedMs).toBeDefined();
        expect(pids.every(alive)).toBe(true);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('PID kill failed'), {
          pid: job.pid, error: 'Error: injected PID kill refusal',
        });
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('deadline'), { pid: job.pid, timeoutMs: 1000 });
      } else {
        await vi.waitFor(() => expect(elapsedMs).toBeDefined(), { interval: 20, timeout: 1500 });
        expect(elapsedMs).toBeLessThanOrEqual(1000);
        expect(pids.map(alive)).toEqual([false, false]);
      }
      expect(handleKill).toHaveBeenCalledTimes(1);
      const pid = job.pid;
      expect(pid).toBeGreaterThan(0);
      expect(pidRetry).toHaveBeenCalledWith(pid, 'SIGKILL');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('retrying'), expect.objectContaining({ pid }));
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
}, 20_000);
