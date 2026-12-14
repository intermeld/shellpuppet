import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi, type Mock } from 'vitest';
import { SessionManager } from '../../src/core/manager.js';
import { compilePolicy } from '../../src/core/policy.js';
import { DEFAULT_START_READY_TIMEOUT_MS, NULL_LOGGER, type Logger } from '../../src/core/types.js';
import { acquireProcessNameReader, waitForClosingProcessNameReaders } from '../../src/core/windowsProcessName.js';
import { windowsReaderJob } from '../../src/core/windowsReaderJob.js';

type Reader = ReturnType<typeof acquireProcessNameReader>;

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
const realSpawn = vi.mocked(spawn).getMockImplementation()!;

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function withUnresponsiveReader(
  check: (reader: Reader, pids: number[], job: ChildProcess, warn: Mock<Logger['warn']>) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'reader-release-'));
  const stop = join(dir, 'stop');
  const childReadyMarker = join(dir, 'child.ready');
  let reader: Reader | undefined;
  let job: ChildProcess | undefined;
  let spawnError: string | undefined;
  const began = performance.now();
  const elapsed = () => Math.round(performance.now() - began);
  const events: string[] = [];
  const note = (message: string) => events.push(`${elapsed()} ms ${message}`);
  const logger = { ...NULL_LOGGER, warn: vi.fn<Logger['warn']>() };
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
  let failure: Error | undefined;
  try {
    // Windows can refuse to run a freshly compiled imitation pwsh.exe. Substitute the
    // script only, preserving the installed inspector, supervisor, pipes and job.
    const script = readFileSync(new URL('../fixtures/unresponsive-reader.ps1', import.meta.url), 'utf8');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    vi.mocked(spawn).mockImplementation((file, args, options) => {
      if (basename(file) !== 'reader-job.exe') return realSpawn(file, args, options);
      const standInArgs = args.map((arg, i) => i === 1 ? arg.replace(/(?<=-EncodedCommand )\S+$/u, encoded) : arg);
      note(`starting supervisor for ${args[0]}`);
      try {
        const child = realSpawn(file, standInArgs, { ...options, env: { ...(options.env ?? process.env), TEST_READER_DIR: dir } });
        job = child;
        child.once('spawn', () => note(`supervisor PID ${child.pid} spawned`));
        child.once('exit', (code, signal) => note(`supervisor exited (code ${code}, signal ${signal})`));
        child.once('error', error => { spawnError = String(error); });
        return child;
      } catch (error) {
        spawnError = String(error);
        throw error;
      }
    });
    note('acquiring reader');
    // Cold supervisor preparation and two PowerShell starts are fixture readiness.
    // Give them the product's normal start-ready budget before measuring shutdown.
    const deadline = performance.now() + DEFAULT_START_READY_TIMEOUT_MS;
    reader = acquireProcessNameReader(logger);
    // Observe the same cached preparation that acquire just started.
    let preparation = 'pending';
    void windowsReaderJob().then(file => {
      preparation = file ? 'ready' : 'unavailable';
      note('supervisor executable ' + preparation);
    });
    for (;;) {
      readMarkers();
      const state = processes.map(({ role, pid }) => ({ role, pid: pid || null, alive: pid ? alive(pid) : null }));
      const childReady = existsSync(childReadyMarker);
      const exited = job && (job.exitCode !== null || job.signalCode !== null);
      const remaining = deadline - performance.now();
      if (spawnError || preparation === 'unavailable' || exited || state.some(p => p.alive === false) || remaining <= 0) {
        const reason = remaining <= 0 ? `timed out (startup budget ${DEFAULT_START_READY_TIMEOUT_MS} ms)` : 'failed before readiness';
        throw new Error(`Unresponsive reader fixture ${reason} after ${elapsed()} ms. ` + JSON.stringify({
          preparation, supervisor: exited ? 'exited' : job?.pid ? 'running' : 'no PID',
          supervisorPid: job?.pid ?? null, exitCode: job?.exitCode ?? null, signal: job?.signalCode ?? null,
          spawnError: spawnError ?? null, standIns: state, childReady, events, readerWarnings: logger.warn.mock.calls,
        }));
      }
      if (job && childReady && state.every(p => p.alive)) break;
      await delay(Math.min(50, remaining));
    }
    await check(reader, processes.map(p => p.pid), job, logger.warn);
  } catch (error) {
    failure = error instanceof Error ? error : new Error('Reader fixture failed', { cause: error });
  }

  vi.mocked(spawn).mockReset();
  try {
    reader?.release();
    writeFileSync(stop, '');
    await waitForClosingProcessNameReaders();
    // Even if neither marker arrived, the supervisor owns the sole kill-on-close job handle.
    if (job && job.exitCode === null && job.signalCode === null) job.kill();
    await vi.waitFor(() => {
      readMarkers();
      expect([job?.pid, ...processes.map(p => p.pid)].filter(pid => pid && alive(pid))).toEqual([]);
    }, { timeout: 5_000 });
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  } catch (cleanup) {
    if (!failure) throw cleanup;
    throw new AggregateError([failure, cleanup], `${failure.message}\nFixture cleanup failed: ${String(cleanup)}`, { cause: cleanup });
  }
  if (failure) throw failure;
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
}, DEFAULT_START_READY_TIMEOUT_MS + 20_000);

windowsTest.each([
  { fault: 'kill returns false', handleResult: false, denyPidKill: false },
  { fault: 'kill returns true without an exit and Windows refuses the PID retry', handleResult: true, denyPidKill: true },
])('bounds manager shutdown when $fault', async ({ handleResult, denyPidKill }) => {
  await withUnresponsiveReader(async (reader, pids, job, warn) => {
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
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('PID kill failed'), {
          pid: job.pid, error: 'Error: injected PID kill refusal',
        });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('deadline'), { pid: job.pid, timeoutMs: 1000 });
      } else {
        await vi.waitFor(() => expect(elapsedMs).toBeDefined(), { interval: 20, timeout: 1500 });
        expect(elapsedMs).toBeLessThanOrEqual(1000);
        expect(pids.map(alive)).toEqual([false, false]);
      }
      expect(handleKill).toHaveBeenCalledTimes(1);
      const pid = job.pid;
      expect(pid).toBeGreaterThan(0);
      expect(pidRetry).toHaveBeenCalledWith(pid, 'SIGKILL');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('retrying'), expect.objectContaining({ pid }));
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
}, DEFAULT_START_READY_TIMEOUT_MS + 20_000);
