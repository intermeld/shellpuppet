/**
 * Every screenshot runs a headless browser in a profile folder of its own
 * (design §5), removed when the capture ends. On Windows a browser's last
 * processes can hold files in it for a while after the browser has exited,
 * longer under load, so removal can fail. These pin that such a folder is
 * tried again later, and that a sweep removes leftovers, never anything that
 * is not a capture profile, and never one a capture may still be using.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_CAPTURE_TIMEOUT_MS,
  STALE_PROFILE_AGE_MS,
  captureProfileRoot,
  removeCaptureProfile,
  sweepCaptureProfiles,
} from '../../src/daemon/screenshot.js';
import type { Logger } from '../../src/core/types.js';

type Lookup = (file: string, args: string[], options: unknown, done: (error: Error | null, text?: string) => void) => void;
const lookup = vi.hoisted(() => vi.fn<Lookup>());
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), execFile: lookup,
}));
afterEach(() => { vi.restoreAllMocks(); lookup.mockReset(); });

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shellpuppet-profiles-'));
afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function recordingLogger(): { logger: Logger; warnings: string[] } {
  const warnings: string[] = [];
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (message, meta) => warnings.push(message + JSON.stringify(meta ?? {})),
    error: (message, meta) => warnings.push(message + JSON.stringify(meta ?? {})),
  };
  return { logger, warnings };
}

/** A folder holding a file and a subfolder, as a browser profile does. */
function profileLike(dir: string, ageMs = 0): string {
  fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Default', 'Preferences'), '{}');
  if (ageMs > 0) {
    const then = new Date(Date.now() - ageMs);
    fs.utimesSync(dir, then, then);
  }
  return dir;
}

describe('removeCaptureProfile', () => {
  it('releases the capture after one second and retries only once the slow removal fails', async () => {
    vi.useFakeTimers();
    try {
      const { logger, warnings } = recordingLogger();
      let fail!: (error: Error) => void;
      const slow = new Promise<void>((_, reject) => { fail = reject; });
      const remove = vi.fn<() => Promise<void>>().mockReturnValueOnce(slow).mockResolvedValue(undefined);
      const finished = vi.fn();
      const result = removeCaptureProfile(tempDir, logger, [20], remove).then(finished);

      await vi.advanceTimersByTimeAsync(999);
      expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(finished).toHaveBeenCalledWith(false);
      expect(warnings).toEqual(['capture profile removal still in progress{"timeoutMs":1000}']);
      await vi.advanceTimersByTimeAsync(100);
      expect(remove).toHaveBeenCalledTimes(1);

      fail(new Error('still in use'));
      await vi.advanceTimersByTimeAsync(20);
      expect(remove).toHaveBeenCalledTimes(2);
      await result;
    } finally {
      vi.useRealTimers();
    }
  });

  it('tries a folder it could not remove again, until it goes', async () => {
    const dir = profileLike(path.join(tempDir, 'shellpuppet-capture-retry1'));
    const { logger, warnings } = recordingLogger();
    let calls = 0;
    const busyTwice = async (target: string): Promise<void> => {
      calls += 1;
      if (calls <= 2) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      await fs.promises.rm(target, { recursive: true, force: true });
    };
    const firstWorked = await removeCaptureProfile(dir, logger, [20, 20], busyTwice);
    expect(firstWorked).toBe(false);
    await expect.poll(() => fs.existsSync(dir), { timeout: 5_000 }).toBe(false);
    expect(calls).toBe(3);
    expect(warnings).toEqual([]);
  });

  it('leaves a folder that stays busy for the next sweep, and says so once', async () => {
    const dir = profileLike(path.join(tempDir, 'shellpuppet-capture-retry2'));
    const { logger, warnings } = recordingLogger();
    let calls = 0;
    const alwaysBusy = (): Promise<void> => {
      calls += 1;
      return Promise.reject(Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }));
    };
    await removeCaptureProfile(dir, logger, [20, 20], alwaysBusy);
    await expect.poll(() => calls, { timeout: 5_000 }).toBe(3);
    await expect.poll(() => warnings.length, { timeout: 5_000 }).toBe(1);
    expect(warnings[0]).toContain('next daemon start');
    expect(warnings[0]).not.toContain(dir);
    expect(warnings[0]).not.toContain('EBUSY');
    expect(fs.existsSync(dir)).toBe(true);
  });
});

describe('sweepCaptureProfiles', () => {
  it('removes old capture profiles and nothing else', async () => {
    const root = captureProfileRoot(path.join(tempDir, 'home'));
    const old = STALE_PROFILE_AGE_MS + 60_000;
    const leftover = profileLike(path.join(root, 'shellpuppet-capture-a1B2c3'), old);
    const keep = {
      // A capture that may still be running.
      recent: profileLike(path.join(root, 'shellpuppet-capture-z9Y8x7')),
      // Not the name a capture gives its folder.
      longer: profileLike(path.join(root, 'shellpuppet-capture-a1B2c3d'), old),
      shorter: profileLike(path.join(root, 'shellpuppet-capture-a1B2c'), old),
      otherChars: profileLike(path.join(root, 'shellpuppet-capture-a1_2c3'), old),
      otherPrefix: profileLike(path.join(root, 'capture-a1B2c3'), old),
      unrelated: profileLike(path.join(root, 'notes'), old),
    };
    // A file with a capture's name is not a capture's folder.
    const file = path.join(root, 'shellpuppet-capture-f1l2e3');
    fs.writeFileSync(file, 'not a profile');
    const then = new Date(Date.now() - old);
    fs.utimesSync(file, then, then);

    const { logger, warnings } = recordingLogger();
    expect(await sweepCaptureProfiles(root, logger)).toBe(1);
    expect(fs.existsSync(leftover)).toBe(false);
    for (const [name, dir] of Object.entries(keep)) expect(fs.existsSync(dir), name).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
    expect(warnings).toEqual([]);
  });

  it('keeps a profile with an incomplete or invalid process record', async () => {
    const root = captureProfileRoot(path.join(tempDir, 'interrupted'));
    const { logger } = recordingLogger();
    const again = vi.fn();
    for (const [index, record] of ['', '123', '-1\n', '0\n', '9999999999\n'].entries()) {
      const dir = profileLike(path.join(root, 'shellpuppet-capture-guard' + String(index)));
      fs.writeFileSync(path.join(dir, '.shellpuppet-browser.pid'), record);
    }
    expect(await sweepCaptureProfiles(root, logger, 0, Date.now() + 60_000, again)).toBe(0);
    expect(again).toHaveBeenCalledTimes(5);
  });

  const day = 24 * 60 * 60_000;
  function interrupted(name: string, record: string) {
    const root = captureProfileRoot(path.join(tempDir, name));
    const dir = profileLike(path.join(root, 'shellpuppet-capture-' + name));
    const file = path.join(dir, '.shellpuppet-browser.pid');
    fs.writeFileSync(file, record);
    return { root, dir, file, written: fs.statSync(dir).mtimeMs };
  }

  it.each(['empty1', 'denied', 'reused', 'cutoff'])('checks %s only when the grace period ends', async name => {
    const { root, dir, written } = interrupted(name, name === 'empty1' ? '' : name === 'cutoff' ? '42' : String(process.pid) + '\n');
    const { logger } = recordingLogger();
    const again = vi.fn();
    lookup.mockImplementation((_file, _args, _options, done) =>
      done(null, process.platform === 'win32' ? '' : String(process.pid) + ' different program\n'));
    if (name === 'denied') vi.spyOn(fs.promises, 'readFile').mockRejectedValue(Object.assign(new Error(), { code: 'EACCES' }));
    expect(await sweepCaptureProfiles(root, logger, STALE_PROFILE_AGE_MS, written + day - 1, again)).toBe(0);
    expect.soft(again).toHaveBeenCalledWith(written + day);
    expect(lookup).not.toHaveBeenCalled();
    expect(await sweepCaptureProfiles(root, logger, STALE_PROFILE_AGE_MS, written + day)).toBe(1);
    expect(lookup).toHaveBeenCalledOnce();
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('keeps a live browser even with an empty record and a clock jump, without repeated lookups', async () => {
    const { root, dir, written } = interrupted('active', '');
    const { logger } = recordingLogger();
    const again = vi.fn();
    lookup.mockImplementation((_file, _args, _options, done) =>
      done(null, String(process.pid) + (process.platform === 'win32' ? '\r\n' : ' browser --user-data-dir=' + dir + '\n')));
    expect(await sweepCaptureProfiles(root, logger, STALE_PROFILE_AGE_MS, written - day, again)).toBe(0);
    expect(again).toHaveBeenCalledWith(written + STALE_PROFILE_AGE_MS);
    expect(lookup).not.toHaveBeenCalled();
    for (const age of [2 * day, 3 * day]) {
      expect(await sweepCaptureProfiles(root, logger, STALE_PROFILE_AGE_MS, written + age, again)).toBe(0);
      expect(again).toHaveBeenLastCalledWith(written + age + 300_000);
    }
    expect(lookup).toHaveBeenCalledOnce();
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('keeps the folder on an inconclusive process check and does not poll it', async () => {
    const { root, dir, written } = interrupted('failed', 'invalid');
    const { logger } = recordingLogger();
    const again = vi.fn();
    lookup.mockImplementation((_file, _args, _options, done) => done(new Error('unavailable')));
    for (const age of [day, 2 * day]) {
      expect(await sweepCaptureProfiles(root, logger, STALE_PROFILE_AGE_MS, written + age, again)).toBe(0);
    }
    expect(again).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledOnce();
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('waits far longer than any capture can run before taking a folder for a leftover', () => {
    // The capture budget's ceiling, plus the wait for the browser to exit.
    expect(STALE_PROFILE_AGE_MS).toBeGreaterThan(MAX_CAPTURE_TIMEOUT_MS + 10_000);
    // capture-profiles.test.ts ages its leftover eleven minutes.
    expect(STALE_PROFILE_AGE_MS).toBeLessThan(11 * 60_000);
  });

  it('finds nothing to do where no capture has run', async () => {
    const { logger } = recordingLogger();
    expect(await sweepCaptureProfiles(path.join(tempDir, 'never-made'), logger)).toBe(0);
  });

  it('keeps the profiles inside the home they belong to', () => {
    const home = path.join(tempDir, 'some-home');
    expect(path.dirname(captureProfileRoot(home))).toBe(home);
  });
});
