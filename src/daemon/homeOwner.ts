/**
 * Hold publication rights independently of daemon.json. The listening daemon
 * keeps this non-empty directory until its last record write. A contender
 * can therefore distinguish a missing discovery file from an unowned home.
 */
import { existsSync, lstatSync, mkdirSync, opendirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ensureRemovalHome, readHomeRecord, type VerifiedHome } from './paths.js';
import { processExists } from './liveness.js';
import { removalIdentity } from './removalIdentity.js';

const CLEANUP_WAIT_MS = 5_000;
export const DISCOVERY_CLEANUP_EXIT = 75;

export class DiscoveryCleanupError extends Error {
  constructor(home: string) {
    super(`Discovery cleanup still holds the ShellPuppet home "${home}". ` +
      'Check the system process list for ShellPuppet commands using this home. When cleanup finishes, start again.');
    this.name = 'DiscoveryCleanupError';
  }
}

export class AlreadyRunningError extends Error {
  constructor(readonly state: { pid: number; port: number }) {
    super(`A daemon is already running (pid ${String(state.pid)}, port ${String(state.port)}).`);
    this.name = 'AlreadyRunningError';
  }
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function removeEmpty(directory: string): void {
  try { rmdirSync(directory); }
  catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(codeOf(error) ?? '')) throw error;
  }
}

/** Remove only the observed owner's marker. A new owner's directory is
 * always published non-empty, so a late rmdir cannot retire its lease. */
function retire(directory: string, marker: string, leaveBusyDirectory = false): void {
  try { unlinkSync(join(directory, marker)); }
  catch (error) { if (codeOf(error) !== 'ENOENT') throw error; }
  try { removeEmpty(directory); }
  catch (error) {
    // Ownership ended at unlink. Windows can still hold the empty directory
    // open. A contender can remove it once that handle closes.
    if (!leaveBusyDirectory || codeOf(error) !== 'EBUSY') throw error;
  }
}

/** An unrelated process can inherit a dead owner's pid. Binding its old
 * port proves the listening owner is gone even when that pid exists. */
function portIsFree(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const probe = createServer(socket => socket.destroy());
    probe.once('error', () => resolve(false));
    probe.listen({ host: '127.0.0.1', port, exclusive: true }, () => probe.close(() => resolve(true)));
  });
}

/** Return when this exact cleanup marker can be retired. A probe failure alone
 * cannot prove that a process which is still holding its port has exited. */
async function waitForCleanup(home: VerifiedHome, marker: string, pid: number, port: number,
  deadline: number, wait: boolean, checkStarting: () => void): Promise<void> {
  const entry = join('daemon-owner', marker);
  let recorded: string;
  try { recorded = readHomeRecord(home, entry); }
  catch (error) { if (codeOf(error) === 'ENOENT') return; throw error; }
  if (recorded && !/^start-v1:[a-f0-9]{64}$/.test(recorded)) throw new Error('Unrecognised cleanup owner identity.');
  let nextLookup = 0;
  for (;;) {
    checkStarting();
    const now = performance.now();
    if (recorded && now < deadline && now >= nextLookup) {
      const current = await removalIdentity(pid, Math.ceil(deadline - now)).catch(() => null);
      if (current !== null && current !== recorded && performance.now() < deadline) return;
      nextLookup = performance.now() + 1_000;
    }
    try { lstatSync(join(home.verifiedHome(), entry)); }
    catch (error) { if (codeOf(error) === 'ENOENT') return; throw error; }
    if (!wait) throw new AlreadyRunningError({ pid, port });
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new DiscoveryCleanupError(home.homePath);
    await new Promise(resolve => setTimeout(resolve, Math.min(20, remaining)));
    checkStarting();
    if (!processExists(pid) || await portIsFree(port)) return;
  }
}

export interface HomeOwner {
  held: () => boolean;
  release: () => void;
}

export async function acquireHomeOwner(home: VerifiedHome, port: number, instanceId: string,
  purpose: 'daemon' | 'removal' = 'daemon', pending?: { cancel?: () => void }): Promise<HomeOwner> {
  const base = home.homePath;
  const directory = join(base, 'daemon-owner');
  const staging = join(base, 'daemon-owner.' + instanceId);
  const marker = [process.pid, port, instanceId, ...(purpose === 'removal' ? ['removal'] : [])].join('.');
  const identity = purpose === 'removal' ? await removalIdentity(process.pid, CLEANUP_WAIT_MS) : '';
  let cleanupDeadline: number | undefined;
  let cancelled = false;
  const checkStarting = () => {
    if (cancelled) throw new Error('Daemon stopped during startup.');
  };
  const discard = () => { home.verifiedHome(); retire(staging, marker); };
  home.verifiedHome();
  mkdirSync(staging, { mode: 0o700 });
  // A port or cleanup probe can outlast stop(). Release only our private
  // staging marker during shutdown and never resume the takeover afterwards.
  if (pending) pending.cancel = () => { cancelled = true; discard(); };
  try {
    writeFileSync(join(staging, marker), identity, { flag: 'wx', mode: 0o600 });
    for (;;) {
      checkStarting();
      home.verifiedHome();
      try {
        renameSync(staging, directory);
        return {
          held: () => {
            try {
              home.verifiedHome();
              const held = existsSync(join(directory, marker));
              home.verifiedHome();
              return held;
            } catch { return false; }
          },
          release: () => { home.verifiedHome(); retire(directory, marker, true); },
        };
      } catch (error) {
        // On Windows rename can return EPERM when the target already exists.
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY'].includes(codeOf(error) ?? '')) throw error;
        home.verifiedHome();
        const markers: string[] = [];
        try {
          const dir = opendirSync(directory);
          try {
            home.verifiedHome();
            for (let entry = dir.readSync(); entry; entry = dir.readSync()) markers.push(entry.name);
          } finally { dir.closeSync(); }
        } catch (readError) {
          if (codeOf(readError) === 'ENOENT' && codeOf(error) !== 'EACCES') {
            // Avoid looping if rename itself was denied, independent of a contender.
            if (['EPERM', 'EBUSY'].includes(codeOf(error) ?? '')) throw error;
            continue;
          }
          throw readError;
        }
        home.verifiedHome();
        const incumbent = markers[0];
        if (incumbent === undefined) {
          // A cleaner may have left an empty directory, or Windows may still
          // have a handle open to it. Retry within the existing cleanup budget.
          try { removeEmpty(directory); }
          catch (error) {
            if (codeOf(error) !== 'EBUSY') throw error;
            cleanupDeadline ??= performance.now() + CLEANUP_WAIT_MS;
            const remaining = cleanupDeadline - performance.now();
            if (remaining <= 0) throw error;
            await new Promise(resolve => setTimeout(resolve, Math.min(20, remaining)));
          }
          continue;
        }
        const fields = /^(\d+)\.(\d+)\.([a-f0-9-]{36})(\.removal)?$/.exec(incumbent);
        if (markers.length !== 1 || !fields) throw new Error('Unrecognised daemon-owner record.', { cause: error });
        const pid = Number(fields[1]);
        const oldPort = Number(fields[2]);
        // Our own successful bind may already prove this old port was free.
        const live = port !== oldPort && processExists(pid) && !(await portIsFree(oldPort));
        checkStarting();
        home.verifiedHome();
        if (live) {
          if (!fields[4]) throw new AlreadyRunningError({ pid, port: oldPort });
          cleanupDeadline ??= performance.now() + CLEANUP_WAIT_MS;
          await waitForCleanup(home, incumbent, pid, oldPort, cleanupDeadline, purpose === 'daemon', checkStarting);
          checkStarting();
          home.verifiedHome();
        }
        retire(directory, incumbent, true);
      }
    }
  } finally {
    if (pending) delete pending.cancel;
    // On success the staging directory was renamed.
    if (!cancelled) discard();
  }
}

/** A short-lived owner uses a bound port: a starter cannot retire its marker
 * while check and unlink are in progress, even though this process is a CLI. */
export async function withRemovalOwner(homePath: string, remove: (home: VerifiedHome) => void): Promise<boolean> {
  ensureRemovalHome(homePath);
  const canonical = realpathSync.native(homePath);
  const original = lstatSync(canonical, { bigint: true });
  const home: VerifiedHome = {
    homePath: canonical,
    verifiedHome: () => {
      const current = lstatSync(canonical, { bigint: true });
      if (!current.isDirectory() || current.dev !== original.dev || current.ino !== original.ino) {
        throw new Error('The ShellPuppet home changed during discovery cleanup.');
      }
      return canonical;
    },
  };
  const listener = createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => { listener.off('error', reject); resolve(); });
  });
  let owner: HomeOwner | undefined;
  try {
    const address = listener.address();
    if (address === null || typeof address === 'string') throw new Error('Could not bind discovery cleanup owner.');
    try { owner = await acquireHomeOwner(home, address.port, randomUUID(), 'removal'); }
    catch (error) { if (error instanceof AlreadyRunningError) return false; throw error; }
    remove(home);
    return true;
  } finally {
    try { owner?.release(); }
    finally { await new Promise<void>(resolve => listener.close(() => resolve())); }
  }
}
