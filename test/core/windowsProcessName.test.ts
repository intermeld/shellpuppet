import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { SessionManager } from '../../src/core/manager.js';
import { compilePolicy } from '../../src/core/policy.js';
import { acquireProcessNameReader } from '../../src/core/windowsProcessName.js';

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

it.runIf(process.platform === 'win32')('ends an unresponsive reader and its child after the last release', async () => {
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
  let first: ReturnType<typeof acquireProcessNameReader> | undefined;
  let last: typeof first;
  let pids: number[] = [];
  try {
    mkdirSync(join(dir, 'PowerShell', '7'), { recursive: true });
    writeFileSync(source, fixture);
    await promisify(execFile)(compiler, ['/nologo', '/out:' + program, source], { windowsHide: true });
    vi.stubEnv('ProgramFiles', dir);
    vi.stubEnv('TEST_READER_DIR', dir);
    first = acquireProcessNameReader();
    last = acquireProcessNameReader();
    await vi.waitFor(() => {
      pids = readFileSync(marker, 'utf8').trim().split(' ').map(Number);
      expect(pids).toHaveLength(2);
      expect(pids.every(pid => Number.isSafeInteger(pid) && pid > 0 && alive(pid))).toBe(true);
    }, { timeout: 10_000 });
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
  } finally {
    first?.release();
    last?.release();
    writeFileSync(stop, '');
    vi.unstubAllEnvs();
    await vi.waitFor(() => expect(pids.filter(alive)).toHaveLength(0));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
}, 20_000);
