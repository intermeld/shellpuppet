/**
 * The daemon keeps screenshot profiles in a folder of its own home and clears
 * that folder of leftovers as it starts (design §5): a capture whose profile
 * Windows would not let go of leaves it behind, and without the sweep such
 * folders would pile up for as long as the machine is used.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CaptureOptions } from '../../src/daemon/screenshot.js';
import { api, makeTempHome, removeTempHome, startTestDaemon } from './helpers.js';

/**
 * Where the daemon keeps them, and an age well past the sweep's threshold of
 * ten minutes, spelled out here rather than imported: the folder is part of
 * the home's documented layout.
 */
const profilesIn = (home: string): string => path.join(home, 'capture-profiles');
const OLD_MS = 11 * 60_000;

function aged(dir: string, ageMs: number): string {
  fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Default', 'Preferences'), '{}');
  const then = new Date(Date.now() - ageMs);
  fs.utimesSync(dir, then, then);
  return dir;
}

describe('capture profiles', () => {
  it('are swept from the home as the daemon starts, leaving anything else', async () => {
    const home = makeTempHome('shellpuppet-sweep-');
    const root = profilesIn(home);
    const leftover = aged(path.join(root, 'shellpuppet-capture-Lft0v1'), OLD_MS);
    const recent = aged(path.join(root, 'shellpuppet-capture-Rcnt01'), 0);
    const unrelated = aged(path.join(root, 'kept-by-someone'), OLD_MS);
    const td = await startTestDaemon({ home });
    try {
      await expect.poll(() => fs.existsSync(leftover), { timeout: 10_000 }).toBe(false);
      expect(fs.existsSync(recent)).toBe(true);
      expect(fs.existsSync(unrelated)).toBe(true);
    } finally {
      await td.stop();
    }
  });

  it('removes a recent leftover after a quick restart without touching a current capture', async () => {
    const home = makeTempHome('shellpuppet-restart-sweep-');
    const root = profilesIn(home);
    const first = await startTestDaemon({ home });
    const leftover = aged(path.join(root, 'shellpuppet-capture-Rcnt02'), 0);
    await first.daemon.stop();
    // The first sweep on the replacement must skip this folder. Its next
    // eligibility is close enough for this test to observe without waiting
    // ten minutes.
    const nearlyOld = new Date(Date.now() - (10 * 60_000 - 20_000));
    fs.utimesSync(leftover, nearlyOld, nearlyOld);
    const inUse = path.join(root, 'shellpuppet-capture-Actv01');
    const old = aged(path.join(root, 'shellpuppet-capture-Old001'), OLD_MS);
    let finishCapture: (() => void) | undefined;
    let second: Awaited<ReturnType<typeof startTestDaemon>> | undefined;
    try {
      second = await startTestDaemon({
        home,
        viewer: { browserPath: process.execPath },
        capture: () => {
          aged(inUse, 0);
          return new Promise(resolve => {
            finishCapture = () => resolve({ png: Buffer.from('x'), width: 1, height: 1, rows: [] });
          });
        },
      });
      await expect.poll(() => fs.existsSync(old), { timeout: 10_000 }).toBe(false);
      expect(fs.existsSync(leftover)).toBe(true);
      const started = await api(second.port, second.token, '/sessions', {
        body: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 200)'], shell: false },
      });
      const shot = api(second.port, second.token, `/sessions/${String(started.body['id'])}/screenshot`, {
        body: { width: 400, height: 300 },
      });
      await expect.poll(() => fs.existsSync(inUse), { timeout: 10_000 }).toBe(true);
      await expect.poll(() => fs.existsSync(leftover), { timeout: 30_000 }).toBe(false);
      expect(fs.existsSync(inUse)).toBe(true);
      finishCapture?.();
      expect((await shot).status).toBe(200);
    } finally {
      finishCapture?.();
      if (second) await second.stop();
      else removeTempHome(home);
    }
  }, 75_000);

  it("are made in the daemon's own folder for them", async () => {
    const seen: (string | undefined)[] = [];
    const td = await startTestDaemon({
      // Any existing file passes for a browser: the seam below is what runs.
      viewer: { browserPath: process.execPath },
      capture: (options: CaptureOptions) => {
        seen.push(options.profileRoot);
        return Promise.resolve({ png: Buffer.from('x'), width: 1, height: 1, rows: [] });
      },
    });
    try {
      const started = await api(td.port, td.token, '/sessions', {
        body: {
          command: process.execPath,
          args: ['-e', 'setInterval(() => {}, 200)'],
          shell: false,
        },
      });
      const shot = await api(td.port, td.token, `/sessions/${String(started.body['id'])}/screenshot`, {
        body: { width: 400, height: 300 },
      });
      expect(shot.status).toBe(200);
      expect(seen).toEqual([profilesIn(td.home)]);
    } finally {
      await td.stop();
    }
  });
});
