import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { SessionManager } from '../../src/core/manager.js';
import { compilePolicy } from '../../src/core/policy.js';
import {
  registerConsoleHostWindow, whenConsoleHostBatchSettled, type SpawnWindow,
} from '../../src/core/windowsConsoleHost.js';
import { eventually, interactiveShell } from './helpers.js';

interface MarkedHost { pid: number; width: number; created: number }

/** Read the host's deliberately distinct initial width independently of the daemon's clock. */
async function markedHosts(): Promise<MarkedHost[]> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$hosts = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=${String(process.pid)} AND (Name='conhost.exe' OR Name='OpenConsole.exe')" |`,
    '  ForEach-Object { if ($_.CommandLine -match " --headless .*--width (1[23]7) --height 31 ") {',
    '    [pscustomobject]@{ pid = $_.ProcessId; width = [int]$Matches[1];',
    '      created = [DateTimeOffset]::new($_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds() } } })',
    'ConvertTo-Json -InputObject $hosts -Compress',
  ].join('\n');
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 45_000 });
  return JSON.parse(stdout) as MarkedHost[];
}

it.skipIf(process.platform !== 'win32')('releases only its own host when CIM dates it just outside the spawn window', async () => {
  const windows = new Map<string, SpawnWindow>();
  const manager = new SessionManager(compilePolicy(undefined), undefined, {
    registerConsoleHostWindow(id, window, platform) {
      windows.set(id, window);
      registerConsoleHostWindow(id, window, platform);
    },
  });
  try {
    const first = manager.create({ ...interactiveShell(), cols: 127, rows: 31 });
    manager.create({ ...interactiveShell(), cols: 137, rows: 31 });
    const before = await markedHosts();
    const target = before.find(host => host.width === 127);
    const neighbour = before.find(host => host.width === 137);
    const window = windows.get(first.id);
    if (!target || !neighbour || !window) throw new Error(`Missing test terminals: ${JSON.stringify(before)}`);
    // Make the clock mismatch deterministic. Both observations refer to real,
    // live hosts. Only the recorded lower bound of the first spawn changes.
    window.t0 = target.created + 1;
    window.t1 = Math.max(window.t1, window.t0);
    await first.write('exit\r');
    await eventually(() => first.exited);
    await whenConsoleHostBatchSettled();
    let remaining: MarkedHost[] = [];
    await eventually(async () => {
      remaining = await markedHosts();
      return !remaining.some(host => host.pid === target.pid && host.created === target.created);
    }, 30_000, 250, 'the first terminal to release its host', () => remaining);
    expect(remaining).toEqual([neighbour]);
  } finally {
    await manager.killAll();
    await whenConsoleHostBatchSettled();
  }
}, 180_000);
