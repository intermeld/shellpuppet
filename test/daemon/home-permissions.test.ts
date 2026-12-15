import * as fs from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfigPermissions } from '../../src/daemon/configWatcher.js';
import { ensureWatchedHome, HomeIdentityError } from '../../src/daemon/paths.js';
import { makeTempHome, removeTempHome } from '../integration/helpers.js';

afterEach(() => vi.useRealTimers());

function simulatedStartup(reader: ConfigPermissions, line: string | undefined, delay: number): void {
  Object.defineProperty(reader, 'startReader', { value: () => {
    setTimeout(() => {
      (reader as unknown as { reply?: (value?: string) => void }).reply?.(line);
    }, delay);
  } });
}

it.skipIf(process.platform !== 'win32')('waits for a slow Windows home ACL reader within its bounded startup limit', async () => {
  const home = makeTempHome();
  const reader = new ConfigPermissions(home);
  simulatedStartup(reader, 'S-1-5-21-100|S-1-5-21-100', 20_000);
  vi.useFakeTimers();
  try {
    const pending = reader.secureHome();
    const completed = pending.then(value => ({ value }), error => ({ error: error as Error }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await completed).toEqual({ value: fs.realpathSync.native(home) });
  } finally { reader.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('fails closed at the startup limit and reports a safe timeout cause', async () => {
  const home = makeTempHome();
  const reader = new ConfigPermissions(home);
  simulatedStartup(reader, 'S-1-5-21-100|S-1-5-21-100', 31_000);
  vi.useFakeTimers();
  try {
    const pending = reader.secureHome();
    const failed = pending.then(() => undefined, error => error as HomeIdentityError);
    await vi.advanceTimersByTimeAsync(30_000);
    const failure = await failed;
    expect(failure).toBeInstanceOf(HomeIdentityError);
    expect(failure?.message).toContain('PowerShell home ACL check: timed out after 30 seconds');
    expect((failure?.cause as Error | undefined)?.message).toContain('timed out after 30 seconds');
    expect(() => reader.verifiedHome()).toThrow(HomeIdentityError);
    expect(() => reader.homePath).toThrow(HomeIdentityError);
  } finally { reader.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('refuses a failed private file ACL and keeps the home path out of the error', async () => {
  const home = makeTempHome();
  const reader = new ConfigPermissions(home);
  simulatedStartup(reader, 'ACL_ERROR|private file ACL', 0);
  try {
    const failure = await reader.secureHome().then(() => undefined, error => error as HomeIdentityError);
    expect(failure).toBeInstanceOf(HomeIdentityError);
    expect(failure?.message).toContain('private file ACL: ACL verification failed');
    expect((failure?.cause as Error | undefined)?.message).toBe('private file ACL: ACL verification failed');
    expect(failure?.message).not.toContain(home);
    expect(() => reader.verifiedHome()).toThrow(HomeIdentityError);
  } finally { reader.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('does not expose an unexpected reader exception or accept an unverified home', async () => {
  const home = makeTempHome();
  const secret = join(home, 'private-file');
  try {
    const failure = await ensureWatchedHome(home, () => Promise.reject(new Error(`failed at ${secret}`)))
      .then(() => undefined, error => error as HomeIdentityError);
    expect(failure).toBeInstanceOf(HomeIdentityError);
    expect(failure?.message).toContain('failed before verification');
    expect(failure?.message).not.toContain(home);
    expect(String(failure?.cause)).not.toContain(secret);
  } finally { removeTempHome(home); }
});
