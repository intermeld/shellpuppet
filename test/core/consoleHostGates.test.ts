/**
 * Each identity check has to be able to refuse on its own. A stand-in answers
 * Get-Process with a chosen name and start time, and records whether Kill ran.
 * No process is started. Removing either check lets the stand-in be killed.
 */

import type { ExecFileException } from 'node:child_process';
import { createInterface } from 'node:readline';
import { describe, expect, it, vi } from 'vitest';
import { CONSOLE_HOST_QUERY_TIMEOUT_MS, endConsoleHostProcess } from '../../src/core/windowsConsoleHost.js';

const captured = vi.hoisted(() => ({
  scripts: [] as string[],
  endTimeout: 0,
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
      if (file === 'powershell.exe' && script.includes('$proc.Kill()') && !script.includes('ShellPuppetStandIn')) {
        captured.scripts.push(script);
        captured.endTimeout = (opts as { timeout: number }).timeout;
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

/** Not a live pid. The stand-in answers for it, so nothing is looked up. */
const STAND_IN_PID = 2_147_483_646;

interface StandIn {
  name: string;
  startMs: number;
  /** Reading the handle throws, as an open that Windows refuses. */
  handleThrows?: boolean;
  /** Reading the handle gives a zero pointer rather than a handle. */
  handleZero?: boolean;
}

/** The production end script, captured without running it. */
async function captureScript(creationTime?: number): Promise<string | undefined> {
  captured.scripts = [];
  await endConsoleHostProcess(STAND_IN_PID, creationTime).then(
    () => undefined,
    () => undefined,
  );
  return captured.scripts[0];
}

/**
 * Run the captured end against a Get-Process that returns this stand-in.
 * Kill records a flag and ends no process.
 */
function standInScript(script: string, standIn: StandIn, index: number): string {
  if (!/^[A-Za-z0-9]+$/.test(standIn.name)) throw new Error('stand-in name is not a token');
  // A ScriptProperty that throws is swallowed and the read yields null.
  // A null handle is the open failing. A real process throws instead, which
  // the end catches the same way.
  const handleValue =
    standIn.handleThrows === true ? '$null' : standIn.handleZero === true ? '[IntPtr]::Zero' : '[IntPtr]64';
  const prelude = [
    '$global:ShellPuppetStandInKilled = $false',
    `$global:ShellPuppetStandInName = '${standIn.name}'`,
    `$global:ShellPuppetStandInStart = [DateTimeOffset]::FromUnixTimeMilliseconds(${String(standIn.startMs)}).UtcDateTime`,
    'function Get-Process {',
    '  [CmdletBinding()]',
    '  param([int]$Id)',
    '  $p = New-Object psobject',
    '  $p | Add-Member -MemberType ScriptProperty -Name ProcessName -Value { $global:ShellPuppetStandInName }',
    '  $p | Add-Member -MemberType ScriptProperty -Name StartTime -Value { $global:ShellPuppetStandInStart }',
    `  $p | Add-Member -MemberType ScriptProperty -Name Handle -Value { ${handleValue} }`,
    '  $p | Add-Member -MemberType ScriptMethod -Name Kill -Value { $global:ShellPuppetStandInKilled = $true }',
    '  return $p',
    '}',
  ].join('\n');
  // Scope each case as a separate invocation. Only the final process exit is
  // replaced so the next case can use the same Windows PowerShell engine.
  const body = script.replace(/\nexit 0\s*$/, '\nWrite-Output "KILLED $global:ShellPuppetStandInKilled"');
  return `Write-Output "CASE ${String(index)}"\n& {\n${prelude}\n${body}\n}`;
}

const listedStart = 1_700_000_000_000;
const host = { name: 'conhost', startMs: listedStart };
const cases = [
  ['matching host', listedStart, host, true, 0],
  ['different name', listedStart, { ...host, name: 'node' }, false, 3],
  ['different start time', 1, host, false, 3],
  ['old skip sentinel', -1, host, false, 3],
  ['handle open failed', listedStart, { ...host, handleThrows: true }, false, 2],
  ['zero handle', listedStart, { ...host, handleZero: true }, false, 2],
] as const;

describe.skipIf(process.platform !== 'win32')('console host identity gates', () => {
  it('checks each identity and handle against the captured end script', async () => {
    const scripts = ['Write-Output "READY"'];
    for (const [, expected, standIn] of cases) {
      const script = await captureScript(expected);
      if (!script) throw new Error('the end did not build a script');
      scripts.push(standInScript(script, standIn, scripts.length - 1));
    }
    const run = captured.execFile;
    if (!run) throw new Error('the real execFile was not captured');
    const began = performance.now();
    const elapsed = () => Math.round(performance.now() - began);
    const reports = await new Promise<string>((resolve, reject) => {
      let spawned: number | undefined;
      let ready: number | undefined;
      let current = 'engine start';
      let timer: ReturnType<typeof setTimeout>;
      const child = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', scripts.join('\n')],
        { windowsHide: true }, (error, stdout, stderr) => {
          clearTimeout(timer);
          if (!error) { resolve(stdout); return; }
          reject(new Error(`PowerShell stand-in failed during ${current}. Spawn ${String(spawned ?? 'pending')} ms, ` +
            `engine ready ${String(ready ?? 'pending')} ms, total ${String(elapsed())} ms. ${stderr.trim()}`));
        });
      timer = setTimeout(() => child.kill(), CONSOLE_HOST_QUERY_TIMEOUT_MS);
      child.once('spawn', () => { spawned = elapsed(); });
      createInterface({ input: child.stdout! }).on('line', line => {
        if (line === 'READY') {
          ready = elapsed();
          current = 'identity checks';
          clearTimeout(timer);
          timer = setTimeout(() => child.kill(), captured.endTimeout);
        } else if (line.startsWith('CASE ')) current = line;
      });
    });
    const results = reports.trim().split(/^CASE \d+\r?\n/m).slice(1);
    expect(results).toHaveLength(cases.length);
    for (const [index, [name, , , killed, status]] of cases.entries()) {
      expect.soft(results[index]?.trim().split(/\r?\n/), name).toEqual([
        `${String(STAND_IN_PID)} ${String(status)}`, `KILLED ${killed ? 'True' : 'False'}`,
      ]);
    }
  }, CONSOLE_HOST_QUERY_TIMEOUT_MS * 2);

  it('refuses a missing creation time before building an end script', async () => {
    captured.scripts = [];
    await expect(endConsoleHostProcess(STAND_IN_PID)).rejects.toMatchObject({ code: 'ESRCH' });
    expect(captured.scripts).toEqual([]);
  });
});
