import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SessionManager } from '../../src/core/manager.js';
import { compilePolicy } from '../../src/core/policy.js';
import { Session } from '../../src/core/session.js';
import {
  queryConsoleHostCim, registerConsoleHostWindow, whenConsoleHostBatchSettled, type SpawnWindow,
} from '../../src/core/windowsConsoleHost.js';
import { eventually, interactiveShell, processAlive } from './helpers.js';

interface MarkedHost { pid: number; width: number; created: number }

/** Read the host's deliberately distinct initial width independently of the daemon's clock. */
async function markedHosts(rows = 31): Promise<MarkedHost[]> {
  const script = [
    `$hosts = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=${String(process.pid)} AND (Name='conhost.exe' OR Name='OpenConsole.exe')" |`,
    `  ForEach-Object { if ($_.CommandLine -match " --headless .*--width (1[23]7) --height ${rows}(?: |$)") {`,
    '    [pscustomobject]@{ pid = $_.ProcessId; width = [int]$Matches[1];',
    '      created = [DateTimeOffset]::new($_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds() } } })',
    'ConvertTo-Json -InputObject $hosts -Compress',
  ].join('\n');
  const stdout = await queryConsoleHostCim(script);
  return JSON.parse(stdout) as MarkedHost[];
}

it.skipIf(process.platform !== 'win32')('releases the host when a console client outlives the tree walk', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'console-close-'));
  const marker = join(directory, 'closed');
  const program = [
    "process.on('SIGHUP', () => {",
    "require('node:fs').writeFileSync(process.env.CLOSE_MARKER, String(process.pid))",
    'process.exit(0)',
    '})',
    "console.log('attached', process.pid)",
    'setTimeout(() => process.exit(1), 120000)',
  ].join(';');
  const isolated = { registerConsoleHostWindow() {}, queueConsoleHostEnd() {} };
  let session: Session | undefined;
  let neighbour: Session | undefined;
  try {
    session = new Session('target', {
      command: process.execPath, args: ['-e', `"${program}"`], shell: true, cols: 127, rows: 32,
      env: { CLOSE_MARKER: marker },
    }, {
      ...isolated,
      // Leave a real client attached, as when an intermediate parent has
      // exited. Wait for the native record to be gone before returning.
      treeKiller: async roots => {
        expect(roots).toEqual([session?.pid]);
        process.kill(roots[0]!);
        await eventually(() => session?.programEnded === true);
        return null;
      },
    });
    neighbour = new Session('neighbour', { ...interactiveShell(), cols: 137, rows: 32 }, isolated);
    await eventually(() => /attached \d+/.test(session?.getScreen() ?? ''));
    const client = Number(/attached (\d+)/.exec(session.getScreen())?.[1]);
    expect(client).toBeGreaterThan(0);
    const hosts = await markedHosts(32);
    const target = hosts.find(host => host.width === 127);
    const other = hosts.find(host => host.width === 137);
    if (!target || !other) throw new Error(`Missing test terminals: ${JSON.stringify(hosts)}`);
    await session.kill();
    await eventually(() => existsSync(marker) && !processAlive(client));
    expect(readFileSync(marker, 'utf8')).toBe(String(client));
    await eventually(() => !processAlive(target.pid), 5_000, 50, 'host to exit after the last client');
    expect(processAlive(other.pid)).toBe(true);
    await neighbour.write('echo still-here\r');
    await eventually(() => neighbour?.getScreen().includes('still-here') === true);
  } finally {
    await session?.kill();
    await neighbour?.kill();
    rmSync(directory, { recursive: true, force: true });
  }
}, 150_000);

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
