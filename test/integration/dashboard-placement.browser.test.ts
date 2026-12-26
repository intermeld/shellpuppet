import { execFile, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { boundsSchema, parseDashboardLayout, type DashboardPlacement, type SavedDashboardLayout, type WindowBounds } from '../../src/daemon/dashboardLayout.js';
import { writePrivateRecord } from '../../src/daemon/paths.js';
import { findBrowser, launchDashboard } from '../../src/daemon/viewerLauncher.js';
import { closeBounds, measured, workArea } from '../../src/daemon/windowPlacement.js';
import { api, eventually, makeTempHome, removeTempHome, startTestDaemon, type TestDaemon } from './helpers.js';

// Take an independent Windows reading before writing the saved fixture.
// A separate read-only command never sees a window title, PID or browser grant.
async function desktop(): Promise<WindowBounds[]> {
  if (process.platform !== 'win32') return [];
  const exe = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const read = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$areas = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
  $a = $_.WorkingArea
  @{ x=$a.X; y=$a.Y; width=$a.Width; height=$a.Height }
})
ConvertTo-Json -Compress -InputObject $areas`;
  const { stdout } = await promisify(execFile)(exe, ['-NoProfile', '-NonInteractive', '-Command', read],
    { windowsHide: true, shell: false, timeout: 15_000 });
  return boundsSchema.array().min(1).parse(JSON.parse(stdout));
}

const ids = ['w-one', 'w-two', 'w-three', 'w-four', 'w-five'];
type Row = { id: string; placement?: DashboardPlacement; placementResult?: string; placementObservedAt?: string };

function fixture(areas: WindowBounds[]): SavedDashboardLayout {
  return {
    version: 2, outgoingInstanceId: randomUUID(), savedAt: new Date().toISOString(), restorePending: true,
    newSessionsWindow: ids[0]!, parked: [],
    windows: ids.map((id, i) => {
      const area = areas.length ? areas[i % areas.length]! : { x: 0, y: 0, width: 1280, height: 800 };
      const width = Math.min(760 + 18 * i, area.width - 20);
      const height = Math.min(480 + 12 * i, area.height - 20);
      const x = area.x + Math.min(area.width - width, 50 + 32 * i);
      const y = area.y + Math.min(area.height - height, 60 + 18 * i);
      const normalBounds = { x, y, width, height };
      const maximised = i >= 3;
      const frame = maximised ? area : normalBounds;
      return { id, entries: [], placement: {
        display: areas.length ? { width: area.width, height: area.height, availLeft: area.x, availTop: area.y,
          availWidth: area.width, availHeight: area.height } : null,
        position: { x: frame.x, y: frame.y }, size: { width: frame.width, height: frame.height },
        state: maximised ? 'maximised' : 'normal', normalBounds,
      } };
    }),
  };
}

// Run on an interactive desktop. Use only a private, fresh profile.
it('places three normal and two maximised app windows across the available displays', async context => {
  if (process.platform === 'linux' && !process.env['DISPLAY'] && !process.env['WAYLAND_DISPLAY']) {
    context.skip('Real app windows need a display: neither DISPLAY nor WAYLAND_DISPLAY is set.');
  }
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  const home = makeTempHome('shellpuppet-placement-browser-');
  const profileDir = join(home, 'unique-viewer-profile');
  const owned = new Set<ChildProcess>();
  let td: TestDaemon | undefined;
  let saved: SavedDashboardLayout | undefined;
  let windows: Row[] = [];
  let printed = false;
  function printOutcomes() {
    if (printed) return;
    printed = true;
    for (const id of ids) {
      const actual = windows.find(w => w.id === id);
      console.error(JSON.stringify({ id, target: saved?.windows.find(w => w.id === id)?.placement,
        outcome: actual?.placementResult ?? 'No result', placementObservedAt: actual?.placementObservedAt ?? null,
        observed: actual?.placementObservedAt ? actual.placement : null }));
    }
  }
  context.onTestFailed(printOutcomes);
  try {
    saved = fixture(await desktop());
    writePrivateRecord(join(home, 'dashboard-layout.json'), saved);
    td = await startTestDaemon({ home, viewer: { browserPath: browser, profileDir }, launcher: (url, root, config, logger, deps) =>
      launchDashboard(url, root, config, logger, { ...deps, onBrowserStarted(child, exe, profile) {
        if (profile === profileDir) {
          owned.add(child);
          child.once('exit', () => owned.delete(child));
        }
        deps?.onBrowserStarted?.(child, exe, profile);
      } }) });
    const { port, token } = td;
    try {
      await eventually(async () => {
        const response = await api(port, token, '/dashboard/layout');
        windows = response.body['windows'] as Row[];
        return ids.every(id => windows.some(w => w.id === id && w.placementResult));
      }, 90_000, 150, 'placement outcomes for all five app windows');
    } finally {
      printOutcomes();
    }
    expect(windows.map(w => w.id)).toEqual(ids);
    for (const [index, row] of windows.entries()) {
      const requested = saved.windows[index]!.placement!;
      if (process.platform !== 'win32') {
        expect(row.placementResult, row.id).toMatch(/browser|current|verify/i);
        if (row.placementResult?.startsWith('Used browser placement')) expect(row.placementObservedAt, row.id).toBeDefined();
        continue;
      }
      // A verified move must already have recorded its own observation.
      expect(row.placementObservedAt, row.id).toBeDefined();
      const observed = row.placement!;
      const rect = measured(observed)!;
      const area = workArea(observed);
      expect(rect, row.id).toBeDefined();
      expect(area, row.id).toBeDefined();
      expect(closeBounds(area!, workArea(requested)!), row.id).toBe(true);
      expect(observed.state, row.id).toBe(requested.state);
      expect(observed.normalBounds, row.id).toEqual(requested.normalBounds);
      if (requested.state === 'normal') {
        expect(row.placementResult, row.id).toBe('Restored');
        expect(closeBounds(rect, requested.normalBounds!), row.id).toBe(true);
      } else {
        if (row.placementResult === 'Restored') {
          // A maximised Chrome frame may extend past the work area.
          expect(rect.x).toBeLessThanOrEqual(area!.x + 3);
          expect(rect.y).toBeLessThanOrEqual(area!.y + 3);
          expect(rect.x + rect.width).toBeGreaterThanOrEqual(area!.x + area!.width - 3);
          expect(rect.y + rect.height).toBeGreaterThanOrEqual(area!.y + area!.height - 3);
        } else {
          expect(row.placementResult, row.id).toBe('Fills the screen. Not maximised, to keep the keyboard where you are working.');
          expect(closeBounds(rect, area!), row.id).toBe(true);
        }
      }
    }
    if (process.platform === 'win32') {
      await td.daemon.stop();
      const next = parseDashboardLayout(readFileSync(join(home, 'dashboard-layout.json'), 'utf8'));
      for (const [index, row] of windows.entries()) {
        const requested = saved.windows[index]!.placement!;
        const persisted = next.windows.find(w => w.id === row.id);
        expect(persisted?.placementObservedAt, row.id).toBeDefined();
        expect(persisted?.placement?.state, row.id).toBe(row.placement!.state);
        const frame = measured(persisted!.placement!)!;
        expect(closeBounds(frame, measured(row.placement!)!), row.id).toBe(true);
        expect(persisted?.placement?.normalBounds, row.id).toEqual(requested.normalBounds);
        if (requested.state === 'normal') expect(frame, row.id).toEqual(requested.normalBounds);
      }
    }
  } finally {
    try { await td?.daemon.stop(); } finally {
      // The only children eligible for cleanup were started for this fresh profile.
      for (const child of owned) if (child.exitCode === null && child.signalCode === null) child.kill();
      removeTempHome(home);
    }
  }
}, 120_000);
