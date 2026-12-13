/**
 * The end kills through the handle it opened before the name and start-time
 * checks. The process is the console host of a session this test starts.
 * The script is the one the end runs, with the private cached handle read
 * through reflection before and after Kill.
 */

import type { ExecFileException } from 'node:child_process';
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

function powershell(script: string, timeout = 20_000): Promise<{ stdout: string; error: Error | null }> {
  const run = captured.execFile;
  if (run === null) throw new Error('the real execFile was not captured');
  return new Promise(resolve => {
    const started = Date.now();
    run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout },
      (error, stdout, stderr) => {
        const text = typeof stdout === 'string' ? stdout : String(stdout);
        if (error) {
          const status = `code=${String(error.code)}, signal=${String(error.signal)}, killed=${String(error.killed)}`;
          const message = `PowerShell failed after ${Date.now() - started} ms (${status})\nstderr: ${stderr}\nstdout: ${text}`;
          resolve({ stdout: text, error: new Error(message, { cause: error }) });
          return;
        }
        resolve({ stdout: text, error: null });
      },
    );
  });
}

interface ConsoleHost {
  pid: number;
  name: string;
  parentPid: number;
  commandLine: string | null;
  creationTime: number;
}

// This lookup took 22,493 ms under concurrent CIM load with one matching host.
const CIM_TIMEOUT_MS = 60_000;
const markedSize = { cols: 149, rows: 31 };
const markedArgs = new RegExp(String.raw`\s--headless\b.*\s--width ${markedSize.cols} --height ${markedSize.rows}(?:\s|$)`, 'i');

async function consoleHostCandidates(parentPid: number): Promise<{ candidates: ConsoleHost[]; error: Error | null }> {
  const { stdout, error } = await powershell([
    "$ErrorActionPreference = 'Stop'",
    `$filter = "ParentProcessId=${parentPid} AND (Name='conhost.exe' OR Name='OpenConsole.exe')"`,
    'Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,Name,ParentProcessId,CommandLine,CreationDate | ForEach-Object {',
    '  [pscustomobject]@{ pid = $_.ProcessId; name = $_.Name; parentPid = $_.ParentProcessId; commandLine = $_.CommandLine;',
    '    creationTime = [DateTimeOffset]::new($_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress',
    '}',
  ].join('\n'), CIM_TIMEOUT_MS);
  // A timed-out query can return complete rows followed by a truncated one.
  const candidates: ConsoleHost[] = [];
  try {
    for (const line of stdout.trimEnd().split(/\r?\n/)) {
      if (line) candidates.push(JSON.parse(line) as ConsoleHost);
    }
  } catch (cause) {
    return { candidates, error: error ?? new Error(`Invalid CIM output:\n${stdout}`, { cause }) };
  }
  return { candidates, error };
}

/** Recheck the selected process against the external observation before the real Kill. */
function instrument(script: string, observed: ConsoleHost): string {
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
    `if ($proc.Id -ne ${observed.pid} -or $expected -ne ${observed.creationTime}) {`,
    `  throw "Refusing to kill PID $($proc.Id) with expected start $expected. CIM identified PID ${observed.pid}, start ${observed.creationTime}."`,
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

async function checkHandleKill(script: string, host: ConsoleHost): Promise<void> {
  const { stdout, error } = await powershell(instrument(script, host));
  if (error) throw error;
  expect(stdout.trim().split(/\r?\n/), stdout).toContain(`${host.pid} 0`);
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
}

describe.skipIf(process.platform !== 'win32')('the console-host kill uses the handle opened before the checks', () => {
  it('kills the session host through the handle read before the name and the start time', async () => {
    const manager = new SessionManager(compilePolicy(undefined), undefined, {
      queueConsoleHostEnd: () => undefined,
      registerConsoleHostWindow: () => undefined,
    });
    // node-pty creates the host in this worker. The terminal program is another child.
    const parentPid = process.pid;
    const scope = `CIM parent PID ${parentPid}, headless ${markedSize.cols}x${markedSize.rows}`;
    let evidence = 'no CIM result, observed match count 0, candidates []';
    const started = Date.now();
    try {
      const session = manager.create({
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        shell: false, ...markedSize,
      });
      try {
        expect(await session.startedProgramPid()).toBeGreaterThan(0);
        const queryStarted = Date.now();
        const { candidates, error } = await consoleHostCandidates(parentPid);
        const matches = candidates.filter(candidate => markedArgs.test(candidate.commandLine ?? ''));
        evidence = `${error ? 'incomplete' : 'complete'} query in ${Date.now() - queryStarted} ms, observed match count ${matches.length}, candidates ${JSON.stringify(candidates)}`;
        if (error) throw error;
        const [host] = matches;
        if (matches.length !== 1 || !host) throw new Error('Expected exactly one marked console host');
        expect(session.exited).toBe(false);
        // The mock captures the production script and reports ESRCH. Only the checked copy runs.
        await expect(endConsoleHostProcess(host.pid, host.creationTime)).rejects.toMatchObject({ code: 'ESRCH' });
        expect(alive(host.pid)).toBe(true);
        expect(captured.scripts).toHaveLength(1);
        await checkHandleKill(captured.scripts[0] ?? '', host);
        await expect.poll(() => session.exited, { timeout: 10_000 }).toBe(true);
      } finally {
        await session.kill();
      }
    } catch (cause) {
      throw new Error(`${scope}: ${evidence} (elapsed ${Date.now() - started} ms)`, { cause });
    }
  }, 150_000); // Allow the bounded lookup, the separate end command and session cleanup.
});
