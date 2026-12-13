import { ChildProcess, execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { SessionManager } from '../../src/core/manager.js';
import { compilePolicy } from '../../src/core/policy.js';
import { NULL_LOGGER, type Logger } from '../../src/core/types.js';
import { acquireProcessNameReader } from '../../src/core/windowsProcessName.js';

type Reader = ReturnType<typeof acquireProcessNameReader>;

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function withUnresponsiveReader(check: (reader: Reader, pids: number[]) => Promise<void>, logger: Logger = NULL_LOGGER) {
  const dir = mkdtempSync(join(tmpdir(), 'reader-release-'));
  const program = join(dir, 'PowerShell', '7', 'pwsh.exe');
  const source = join(dir, 'StandIn.cs');
  const marker = join(dir, 'pids');
  const stop = join(dir, 'stop');
  const framework = join(process.env['SystemRoot']!, 'Microsoft.NET');
  const compiler = ['Framework64', 'Framework'].map(name => join(framework, name, 'v4.0.30319', 'csc.exe')).find(existsSync)!;
  // A separate stop file lets the test clean up both stand-ins even on a failing build.
  const fixture = `
using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
class StandIn {
  static void Main(string[] args) {
    string dir = Environment.GetEnvironmentVariable("TEST_READER_DIR");
    if (args.Length != 1 || args[0] != "child") {
      using (var self = Process.GetCurrentProcess())
      using (var child = Process.Start(new ProcessStartInfo(self.MainModule.FileName, "child") {
        UseShellExecute = false, CreateNoWindow = true
      })) File.WriteAllText(Path.Combine(dir, "pids"), self.Id + " " + child.Id);
    }
    while (!File.Exists(Path.Combine(dir, "stop"))) Thread.Sleep(20);
  }
}`;
  let reader: Reader | undefined;
  let pids: number[] = [];
  try {
    mkdirSync(join(dir, 'PowerShell', '7'), { recursive: true });
    writeFileSync(source, fixture);
    await promisify(execFile)(compiler, ['/nologo', '/out:' + program, source], { windowsHide: true });
    vi.stubEnv('ProgramFiles', dir);
    vi.stubEnv('TEST_READER_DIR', dir);
    reader = acquireProcessNameReader(logger);
    await vi.waitFor(() => {
      pids = readFileSync(marker, 'utf8').trim().split(' ').map(Number);
      expect(pids).toHaveLength(2);
      expect(pids.every(pid => Number.isSafeInteger(pid) && pid > 0 && alive(pid))).toBe(true);
    }, { timeout: 10_000 });
    await check(reader, pids);
  } finally {
    reader?.release();
    writeFileSync(stop, '');
    vi.unstubAllEnvs();
    await vi.waitFor(() => expect(pids.filter(alive)).toHaveLength(0));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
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
  const logger = { ...NULL_LOGGER, warn: vi.fn() };
  await withUnresponsiveReader(async (reader, pids) => {
    // As in the D1 probe, fill the unread pipe so EOF cannot reach the supervisor's input loop.
    const deadline = performance.now() + 60_000;
    const pending = Array.from({ length: 6000 }, () => reader.read(process.pid, deadline));
    await delay(500);
    const killPid = process.kill.bind(process);
    const handleKill = vi.spyOn(ChildProcess.prototype, 'kill').mockReturnValueOnce(handleResult);
    const supervisor = () => handleKill.mock.contexts.find((child): child is ChildProcess =>
      child instanceof ChildProcess && basename(child.spawnfile) === 'reader-job.exe');
    const pidRetry = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (denyPidKill && pid === supervisor()?.pid && signal !== 0) throw new Error('injected PID kill refusal');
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
          pid: supervisor()?.pid, error: 'Error: injected PID kill refusal',
        });
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('deadline'), { pid: supervisor()?.pid, timeoutMs: 1000 });
      } else {
        await vi.waitFor(() => expect(elapsedMs).toBeDefined(), { interval: 20, timeout: 1500 });
        expect(elapsedMs).toBeLessThanOrEqual(1000);
        expect(pids.map(alive)).toEqual([false, false]);
      }
      expect(handleKill).toHaveBeenCalledTimes(1);
      const pid = supervisor()?.pid;
      expect(pid).toBeGreaterThan(0);
      expect(pidRetry).toHaveBeenCalledWith(pid, 'SIGKILL');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('retrying'), expect.objectContaining({ pid }));
    } finally {
      const job = supervisor();
      vi.useRealTimers();
      vi.restoreAllMocks();
      if (job && job.exitCode === null && job.signalCode === null) job.kill();
    }
  }, logger);
}, 20_000);
