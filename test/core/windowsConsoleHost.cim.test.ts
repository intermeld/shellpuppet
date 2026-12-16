import type { ExecFileException, ExecFileOptions } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { listConsoleHosts } from '../../src/core/windowsConsoleHost.js';

const failure = vi.hoisted(() => ({ id: 'HRESULT 0x80041032', repeat: false }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile(
      file: string,
      command: readonly string[],
      options: ExecFileOptions,
      callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
    ) {
      const script = [
        '$script:cimAttempts = 0',
        'function Get-CimInstance {',
        '  [CmdletBinding()] param([string]$ClassName, [string]$Filter)',
        '  $script:cimAttempts++',
        '  $partial = [pscustomobject]@{ ProcessId = 18; ParentProcessId = 4000;',
        "    Name = 'conhost.exe'; CreationDate = [datetime]::new(621355968010000000, 'Utc') }",
        '  if ($script:cimAttempts -eq 1 -or ' + (failure.repeat ? '$true' : '$false') + ') {',
        '    $partial',
        "    Write-Error -Message 'Injected CIM failure' -ErrorId '" + failure.id + "'",
        '    return',
        '  }',
        '  $partial.ProcessId = 19',
        "  $partial.Name = 'OpenConsole.exe'",
        '  $partial',
        '}',
        command[3],
      ].join('\n');
      return actual.execFile(file, ['-NoProfile', '-NonInteractive', '-Command', script],
        { ...options, encoding: 'utf8' }, callback);
    },
  };
});

describe.skipIf(process.platform !== 'win32')('console host CIM cancellation', () => {
  it('retries a cancelled query and discards its partial results', async () => {
    failure.id = 'HRESULT 0x80041032';
    failure.repeat = false;
    await expect(listConsoleHosts(4000)).resolves.toEqual([
      { pid: 19, parentPid: 4000, name: 'OpenConsole.exe', creationTime: 1_000 },
    ]);
  }, 15_000);

  it('rejects partial results after a second cancellation', async () => {
    failure.id = 'HRESULT 0x80041032';
    failure.repeat = true;
    await expect(listConsoleHosts(4000)).rejects.toThrow('Console host CIM query was cancelled twice (0x80041032).');
  }, 15_000);

  it('rejects a different CIM failure on the first attempt', async () => {
    failure.id = 'HRESULT 0x8004106C';
    failure.repeat = false;
    await expect(listConsoleHosts(4000)).rejects.toThrow('Injected CIM failure');
  }, 15_000);
});
