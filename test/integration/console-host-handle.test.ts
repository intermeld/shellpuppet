/**
 * The end kills through the handle it opened before the name and start-time
 * checks. The process is the console host of a session this test starts.
 * The script is the one the end runs, with the private cached handle read
 * through reflection before and after Kill.
 */

import type { ExecFileException } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { SessionManager } from '../../src/core/manager.js';
import { compilePolicy } from '../../src/core/policy.js';
import { endConsoleHostProcess } from '../../src/core/windowsConsoleHost.js';

const captured = vi.hoisted(() => ({
  scripts: [] as string[],
  execFile: null as null | typeof import('node:child_process').execFile,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  captured.execFile = actual.execFile;
  const isUnknownList = (value: unknown): value is readonly unknown[] => Array.isArray(value);
  const scriptFrom = (args: unknown): string => {
    if (!isUnknownList(args)) return '';
    const index = args.indexOf('-Command');
    const script = index >= 0 ? args[index + 1] : undefined;
    return typeof script === 'string' ? script : '';
  };
  return {
    ...actual,
    execFile: ((
      file: string,
      args?: ReadonlyArray<string>,
      options?: unknown,
      callback?: (error: ExecFileException | null, stdout: string, stderr: string) => void,
    ) => {
      const cb = typeof options === 'function' ? options as typeof callback : callback;
      const opts = typeof options === 'function' ? undefined : options;
      const script = scriptFrom(args);
      // The instrumented script still contains Kill. Only the production one is held.
      if (file === 'powershell.exe' && script.includes('$proc.Kill()') && !script.includes('HANDLE')) {
        captured.scripts.push(script);
        const pid = /\$targetId = (\d+)/.exec(script)?.[1] ?? '0';
        cb?.(null, `${pid} 3\n`, '');
        return { unref(): void {} };
      }
      return actual.execFile(
        file,
        args,
        opts as Parameters<typeof actual.execFile>[2],
        cb as Parameters<typeof actual.execFile>[3],
      );
    }) as typeof actual.execFile,
  };
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function powershell(script: string): Promise<string> {
  const run = captured.execFile;
  if (run === null) throw new Error('the real execFile was not captured');
  return new Promise((resolve, reject) => {
    const started = Date.now();
    run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 20_000 },
      (error, stdout, stderr) => {
        const text = typeof stdout === 'string' ? stdout : String(stdout);
        if (error) {
          const status = `code=${String(error.code)}, signal=${String(error.signal)}, killed=${String(error.killed)}`;
          reject(new Error(`PowerShell failed after ${Date.now() - started} ms (${status})\nstderr: ${stderr}\nstdout: ${text}`, { cause: error }));
          return;
        }
        resolve(text);
      },
    );
  });
}

/** The private handle Kill will use, read before and after the real Kill. */
function instrument(script: string): string {
  const probe = [
    "$flags = [Reflection.BindingFlags]'Instance,NonPublic'",
    "$field = $proc.GetType().GetField('m_processHandle', $flags)",
    '$beforeHandle = $field.GetValue($proc)',
    '$beforeHeld = $false',
    '$beforePtr = [int64]0',
    'if ($null -ne $beforeHandle -and -not $beforeHandle.IsClosed -and -not $beforeHandle.IsInvalid) {',
    '  $beforeHeld = $true',
    '  $beforePtr = $beforeHandle.DangerousGetHandle().ToInt64()',
    '}',
    '$proc.Kill()',
    '$afterHandle = $field.GetValue($proc)',
    '$afterHeld = $false',
    '$afterPtr = [int64]0',
    'if ($null -ne $afterHandle -and -not $afterHandle.IsClosed -and -not $afterHandle.IsInvalid) {',
    '  $afterHeld = $true',
    '  $afterPtr = $afterHandle.DangerousGetHandle().ToInt64()',
    '}',
    'Write-Output "HANDLE $beforeHeld $afterHeld $beforePtr $afterPtr"',
  ].join('; ');
  const replaced = script.replace('$proc.Kill()', probe);
  if (replaced === script) throw new Error('the end script has no $proc.Kill()');
  return replaced;
}

describe.skipIf(process.platform !== 'win32')('the console-host kill uses the handle opened before the checks', () => {
  it('kills the session host through the handle read before the name and the start time', async () => {
    const manager = new SessionManager(compilePolicy(undefined), undefined, {
      queueConsoleHostEnd: () => undefined,
      registerConsoleHostWindow: () => undefined,
    });
    const fixture = fileURLToPath(new URL('../fixtures/console-host-identity.ps1', import.meta.url));
    const session = manager.create({
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', fixture],
      shell: false,
    });
    try {
      const programPid = await session.startedProgramPid();
      expect(programPid).toBeGreaterThan(0);
      const ready = await session.waitFor({ text: 'HOST_READY' }, { timeout: 20_000 });
      const identity = /^(\d+) (\d+) (\d+) (conhost|OpenConsole) HOST_READY$/im.exec(ready.screen);
      if (!identity) throw new Error(`No console host identity for process ${programPid} (${ready.reason}):\n${ready.screen}`);
      expect(Number(identity[1])).toBe(programPid);
      const hostPid = Number(identity[2]);
      const creationTime = Number(identity[3]);
      expect(session.exited).toBe(false);
      // Captures the script and reports "not that host", so this call kills nothing.
      await expect(endConsoleHostProcess(hostPid, creationTime)).rejects.toMatchObject({ code: 'ESRCH' });
      expect(alive(hostPid)).toBe(true);
      expect(captured.scripts).toHaveLength(1);
      const script = captured.scripts[0] ?? '';

      const stdout = await powershell(instrument(script));
      expect(stdout.trim().split(/\r?\n/)).toContain(`${hostPid} 0`);
      const match = /^HANDLE (True|False) (True|False) (-?\d+) (-?\d+)$/m.exec(stdout);
      if (match === null) throw new Error(`no handle report:\n${stdout}`);
      // Kill reused the handle already cached before it ran. A Kill that opens
      // its own handle by pid leaves this field empty on both sides.
      expect(match[1]).toBe('True');
      expect(match[2]).toBe('True');
      expect(match[3]).not.toBe('0');
      expect(match[3]).toBe(match[4]);

      const handleAt = script.indexOf('$proc.Handle');
      const nameAt = script.indexOf('$proc.ProcessName');
      const startAt = script.indexOf('$proc.StartTime');
      const killAt = script.indexOf('$proc.Kill()');
      expect(handleAt).toBeGreaterThanOrEqual(0);
      expect(handleAt).toBeLessThan(nameAt);
      expect(nameAt).toBeLessThan(startAt);
      expect(startAt).toBeLessThan(killAt);
      expect(script.split('$proc.Handle').length - 1).toBe(1);
    } finally {
      await session.kill();
    }
  });
});
