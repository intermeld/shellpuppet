/**
 * A daemon that is alive but slow to answer is busy, not gone (design §2.3).
 * Clearing its state file, or starting a second daemon beside it, would leave
 * every session in the first unreachable for any new client, while the first
 * kept running. These pin that a client and a starting daemon both tell a busy
 * daemon from a dead one, that a client never moves to another daemon while
 * the one it holds is alive and that a running daemon publishes its state
 * file again when the file goes missing, holds no record or names a daemon
 * that has gone.
 */

import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverDaemon, ensureDaemon, request, type DaemonConnection } from '../../src/client/http.js';
import {
  daemonStatePath,
  inspectDaemonState,
  readDaemonState,
  removeDaemonStateIf,
  removeDaemonStateIfNotARecord,
} from '../../src/daemon/paths.js';
import { AlreadyRunningError, Daemon } from '../../src/daemon/server.js';
import { acquireHomeOwner, type HomeOwner } from '../../src/daemon/homeOwner.js';
import { NULL_LOGGER } from '../../src/core/types.js';
import { eventually, makeTempHome, removeTempHome, repoRoot } from './helpers.js';

const fixtures = path.join(repoRoot, 'test', 'integration', 'fixtures');
const STAND_IN = path.join(fixtures, 'slow-health.mjs');
const RECORD_SPAWN = path.join(fixtures, 'record-spawn.mjs');
const publishDuringStop = pathToFileURL(path.join(fixtures, 'publish-during-stop.mjs')).href;
const discoverProbe = `import { discoverDaemon } from ${JSON.stringify(pathToFileURL(path.join(repoRoot, 'dist', 'client', 'http.js')).href)}; await discoverDaemon({home: process.env.SHELLPUPPET_HOME});`;

function probeDiscovery(home: string, killAfterCheck = false): number | null {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', discoverProbe], {
    env: { ...process.env, SHELLPUPPET_HOME: home, NODE_OPTIONS: '--import=' + publishDuringStop,
      ...(killAfterCheck ? { SP_TEST_KILL_AFTER_CHECK: '1' } : {}) },
    encoding: 'utf8', timeout: 20_000,
  });
  if (result.error) throw result.error;
  return result.status;
}

const children: ChildProcess[] = [];
const daemons: Daemon[] = [];
const homes: string[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined);
  for (const child of children.splice(0)) child.kill();
  for (const home of homes.splice(0)) removeTempHome(home);
});

function tempHome(): string {
  const home = makeTempHome('shellpuppet-liveness-');
  homes.push(home);
  return home;
}

/** Start a stand-in daemon and wait for the port it listens on. */
async function standIn(
  delay: number | 'never',
  other: 'destroy' | 'answer' = 'destroy',
): Promise<{ port: number; pid: number; child: ChildProcess }> {
  const child = spawn(process.execPath, [STAND_IN, String(delay), other], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  const line = await new Promise<string>((resolve, reject) => {
    child.once('error', reject);
    child.stdout?.once('data', (chunk: Buffer) => resolve(chunk.toString('utf8')));
  });
  const { port, pid } = JSON.parse(line) as { port: number; pid: number };
  return { port, pid, child };
}

function writeState(home: string, port: number, pid: number): void {
  fs.writeFileSync(
    daemonStatePath(home),
    JSON.stringify({
      port,
      token: 'incumbent-token',
      pid,
      version: '0.0.0-stand-in',
      startedAt: new Date().toISOString(),
    }),
  );
}

const spawnedMarker = (home: string): string => path.join(home, 'spawned');

/**
 * Make a file unreadable but still removable: on Windows by denying its data to
 * Everyone (by SID, so no account name has to resolve), elsewhere by mode 000.
 * Reports whether this process can no longer read it (root still can).
 */
function denyRead(file: string): boolean {
  try {
    if (process.platform === 'win32') {
      execFileSync('icacls', [file, '/deny', '*S-1-1-0:(RD)'], { windowsHide: true, stdio: 'ignore' });
    } else {
      fs.chmodSync(file, 0o000);
    }
    fs.readFileSync(file);
    return false;
  } catch {
    return true;
  }
}

function allowRead(file: string): void {
  if (!fs.existsSync(file)) return;
  if (process.platform === 'win32') {
    execFileSync('icacls', [file, '/remove:d', '*S-1-1-0'], { windowsHide: true, stdio: 'ignore' });
  } else {
    fs.chmodSync(file, 0o600);
  }
}

describe('a client meeting a daemon that is slow to answer', () => {
  it('waits for it rather than clearing its state or starting a second daemon', async () => {
    const home = tempHome();
    const incumbent = await standIn(2_500);
    writeState(home, incumbent.port, incumbent.pid);

    const connection = await ensureDaemon({ home, daemonEntry: RECORD_SPAWN });

    expect(connection.port).toBe(incumbent.port);
    expect(readDaemonState(home)?.pid).toBe(incumbent.pid);
    expect(fs.existsSync(spawnedMarker(home))).toBe(false);
  }, 30_000);

  it('reports a live daemon that never answers as busy, and still leaves it alone', async () => {
    const home = tempHome();
    const incumbent = await standIn('never');
    writeState(home, incumbent.port, incumbent.pid);

    await expect(ensureDaemon({ home, daemonEntry: RECORD_SPAWN })).rejects.toThrow(
      /did not answer/,
    );

    expect(readDaemonState(home)?.pid).toBe(incumbent.pid);
    expect(fs.existsSync(spawnedMarker(home))).toBe(false);
  }, 40_000);

  it('clears a daemon that goes while it is given longer to answer, rather than reporting it busy', async () => {
    const home = tempHome();
    const incumbent = await standIn('never');
    writeState(home, incumbent.port, incumbent.pid);
    // After the first health check and the liveness probe (about 1.5 s), during
    // the longer waits.
    const killer = setTimeout(() => incumbent.child.kill(), 2_500);
    try {
      expect(await discoverDaemon({ home })).toBeNull();
    } finally {
      clearTimeout(killer);
    }
    expect(fs.existsSync(daemonStatePath(home))).toBe(false);
  }, 40_000);

  it('clears a record whose pid is alive but whose port refuses (a pid reused after a reboot)', async () => {
    const home = tempHome();
    const closed = await standIn(0);
    closed.child.kill();
    await eventually(() => closed.child.exitCode !== null || closed.child.signalCode !== null);
    // This test's own process stands in for whatever now owns the old pid.
    writeState(home, closed.port, process.pid);

    expect(await discoverDaemon({ home })).toBeNull();
    expect(fs.existsSync(daemonStatePath(home))).toBe(false);
  }, 30_000);

  it('clears a record whose port accepts but whose pid has gone (a reused port)', async () => {
    const home = tempHome();
    const gone = await standIn(0);
    gone.child.kill();
    await eventually(() => gone.child.exitCode !== null || gone.child.signalCode !== null);
    // Something else listens on a port, but never answers as a daemon would.
    const squatter = await standIn('never');
    writeState(home, squatter.port, gone.pid);

    expect(await discoverDaemon({ home })).toBeNull();
    expect(fs.existsSync(daemonStatePath(home))).toBe(false);
  }, 30_000);

  it('still clears the state of a daemon that has gone', async () => {
    const home = tempHome();
    const gone = await standIn(0);
    gone.child.kill();
    await eventually(() => gone.child.exitCode !== null || gone.child.signalCode !== null);
    writeState(home, gone.port, gone.pid);

    expect(await discoverDaemon({ home })).toBeNull();
    expect(fs.existsSync(daemonStatePath(home))).toBe(false);
  }, 30_000);

  it.each([
    ['invalid restart source', { restartFrom: 'invalid' }],
    ['empty restart candidates', { restartFrom: null, restartCandidates: [] }],
  ])('clears a dead client discovery record with %s', async (_label, fields) => {
    const home = tempHome();
    fs.writeFileSync(daemonStatePath(home), JSON.stringify({
      port: 1, pid: 2_147_483_647, token: 'source-token',
      version: '0.0.0', startedAt: new Date().toISOString(), ...fields,
    }));

    expect(await discoverDaemon({ home })).toBeNull();
    expect(fs.existsSync(daemonStatePath(home))).toBe(false);
  }, 30_000);

  it('serialises stale client cleanup with a handoff publisher', () => {
    const home = tempHome();
    writeState(home, 1, 2_147_483_647);
    const target = daemonStatePath(home);
    const handoff = { restartFrom: '4b69cd42-a7d5-4032-a9b8-7b42533f627f' };
    fs.writeFileSync(target + '.replacement', JSON.stringify(handoff));

    expect(probeDiscovery(home)).toBe(0);
    expect(fs.existsSync(target + '.replacement')).toBe(true);
    fs.renameSync(target + '.replacement', target);
    expect(inspectDaemonState(home)).toEqual({ kind: 'restart-handoff', handoff });
  }, 30_000);

  it('discovers the successor and its restart source after cleanup dies at unlink', async () => {
    const home = tempHome();
    writeState(home, 1, 2_147_483_647);
    const target = daemonStatePath(home);
    const successor = await standIn(0, 'answer');
    const restartFrom = '4b69cd42-a7d5-4032-a9b8-7b42533f627f';
    const replacement = { port: successor.port, pid: successor.pid, token: 'incumbent-token',
      version: '0.0.0-stand-in', startedAt: new Date().toISOString(), restartFrom };
    fs.writeFileSync(target + '.replacement', JSON.stringify(replacement));

    expect(probeDiscovery(home, true)).toBe(77);
    expect(fs.existsSync(target)).toBe(true);
    const publisher = await acquireHomeOwner({ homePath: home, verifiedHome: () => home },
      successor.port, randomUUID());
    try { fs.renameSync(target + '.replacement', target); }
    finally { publisher.release(); }
    expect((await discoverDaemon({ home }))?.port).toBe(successor.port);
    expect(readDaemonState(home)?.restartFrom).toBe(restartFrom);
  }, 30_000);
});

describe('clearing a stale record', () => {
  it('removes the state file only while it still names the daemon being cleared', () => {
    const home = tempHome();
    writeState(home, 4_242, 4_242);

    removeDaemonStateIf(home, { pid: 4_243, port: 4_242 });
    removeDaemonStateIf(home, { pid: 4_242, port: 4_243 });
    expect(readDaemonState(home)?.pid).toBe(4_242);

    removeDaemonStateIf(home, { pid: 4_242, port: 4_242 });
    expect(fs.existsSync(daemonStatePath(home))).toBe(false);
  });

  it('does not unlink a restartFrom record even when its daemon identity matches', () => {
    const home = tempHome();
    const record = { port: 4_242, pid: 4_242, token: 'source-token', version: '0.0.0',
      startedAt: new Date().toISOString(), restartFrom: '4b69cd42-a7d5-4032-a9b8-7b42533f627f' };
    fs.writeFileSync(daemonStatePath(home), JSON.stringify(record));
    removeDaemonStateIf(home, record);
    expect(readDaemonState(home)).toEqual(record);
  });

  it('removes a normal stopped record whose restartFrom is null', () => {
    const home = tempHome();
    const record = { port: 4_242, pid: 4_242, token: 'source-token', version: '0.0.0',
      startedAt: new Date().toISOString(), restartFrom: null };
    fs.writeFileSync(daemonStatePath(home), JSON.stringify(record));
    removeDaemonStateIf(home, record);
    expect(readDaemonState(home)).toBeNull();
  });

  it('tells a record, a file that holds none, a missing file and a failed read apart', () => {
    const home = tempHome();
    expect(inspectDaemonState(home).kind).toBe('missing');

    fs.writeFileSync(daemonStatePath(home), '');
    expect(inspectDaemonState(home)).toEqual({ kind: 'not-a-record', raw: '' });
    fs.writeFileSync(daemonStatePath(home), JSON.stringify({ port: '1', token: 't', pid: 1 }));
    expect(inspectDaemonState(home).kind).toBe('not-a-record');

    writeState(home, 4_242, 4_242);
    expect(inspectDaemonState(home).kind).toBe('record');

    // A read that fails says nothing about what the file holds.
    fs.rmSync(daemonStatePath(home));
    fs.mkdirSync(daemonStatePath(home));
    expect(inspectDaemonState(home).kind).toBe('unreadable');
  });

  it('removes a file that holds no record only while it still holds the same content', () => {
    const home = tempHome();
    fs.writeFileSync(daemonStatePath(home), 'not a record');

    removeDaemonStateIfNotARecord(home, 'other content');
    expect(fs.readFileSync(daemonStatePath(home), 'utf8')).toBe('not a record');

    // A record claimed in its place in the meantime stays.
    writeState(home, 4_242, 4_242);
    removeDaemonStateIfNotARecord(home, 'not a record');
    expect(readDaemonState(home)?.pid).toBe(4_242);

    fs.writeFileSync(daemonStatePath(home), 'not a record');
    removeDaemonStateIfNotARecord(home, 'not a record');
    expect(fs.existsSync(daemonStatePath(home))).toBe(false);
  });
});

describe('a daemon starting beside one that is slow to answer', () => {
  it('defers to the live incumbent and leaves its state alone', async () => {
    const home = tempHome();
    const incumbent = await standIn('never');
    writeState(home, incumbent.port, incumbent.pid);

    const rival = new Daemon({ home, logger: NULL_LOGGER });
    daemons.push(rival);
    await expect(rival.start()).rejects.toBeInstanceOf(AlreadyRunningError);

    expect(readDaemonState(home)?.pid).toBe(incumbent.pid);
  }, 40_000);
});

describe('a daemon starting beside a file that holds no record', () => {
  it('clears the file and claims it', async () => {
    const home = tempHome();
    fs.writeFileSync(daemonStatePath(home), '{"port":');

    const daemon = new Daemon({ home, logger: NULL_LOGGER });
    daemons.push(daemon);
    await daemon.start();

    expect(readDaemonState(home)?.pid).toBe(process.pid);
  }, 30_000);
});

describe('a daemon starting during discovery cleanup', () => {
  it.each(['live', 'legacy', 'reused'] as const)('bounds discovery cleanup contention for a %s owner', async kind => {
    const home = tempHome();
    const verified = { homePath: home, verifiedHome: () => home };
    const cleanup = createServer(socket => socket.destroy());
    const starter = createServer(socket => socket.destroy());
    await Promise.all([cleanup, starter].map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))));
    const address = cleanup.address();
    const rival = starter.address();
    if (!address || typeof address === 'string' || !rival || typeof rival === 'string') throw new Error('No owner port.');
    const id = randomUUID();
    const directory = path.join(home, 'daemon-owner');
    const marker = path.join(directory, [process.pid, address.port, id, 'removal'].join('.'));
    const owner = kind === 'live' ? await acquireHomeOwner(verified, address.port, id, 'removal') : undefined;
    if (!owner) {
      fs.mkdirSync(directory);
      fs.writeFileSync(marker, kind === 'legacy' ? '' : 'start-v1:' + '0'.repeat(64));
    }
    const pending = acquireHomeOwner(verified, rival.port, randomUUID());
    const guard = new AbortController();
    try {
      const result = await Promise.race([pending.catch((e: unknown) => e), delay(9_000, 'still pending', { signal: guard.signal })]);
      if (kind === 'reused') {
        expect(result).toHaveProperty('held');
        expect((await pending).held()).toBe(true);
        expect(fs.existsSync(marker)).toBe(false);
      } else {
        expect(result).toBeInstanceOf(Error);
        expect((result as Error).message).toContain('Discovery cleanup still holds');
        expect((result as Error).message).toContain(home);
        expect((result as Error).message).toContain('process list');
        expect(fs.existsSync(marker)).toBe(true);
        if (owner) {
          expect(owner.held()).toBe(true);
          expect(fs.readFileSync(marker, 'utf8')).toMatch(/^start-v1:[a-f0-9]{64}$/);
        }
      }
    } finally {
      guard.abort();
      if (owner) owner.release();
      else if (fs.existsSync(marker)) { fs.unlinkSync(marker); fs.rmdirSync(directory); }
      (await pending.catch(() => undefined))?.release();
      await Promise.all([cleanup, starter].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    }
  }, 30_000);

  const modes = process.platform === 'win32' ? ['direct', 'filtered wrapper'] : ['direct'];
  it.each(modes)('reports discovery cleanup to the %s start client without a process ID', async mode => {
    const home = tempHome();
    if (mode === 'filtered wrapper') {
      const wrapper = path.join(repoRoot, 'test', 'fixtures', 'daemon-start-filtered.mjs');
      fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
        viewer: { launchMode: 'no-window' }, daemon: { startWith: [process.execPath, wrapper] },
      }));
    }
    const listener = createServer(socket => socket.destroy());
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('No cleanup port.');
    const owner = await acquireHomeOwner({ homePath: home, verifiedHome: () => home }, address.port, randomUUID(), 'removal');
    try {
      // The cleanup process cannot service a user-space handshake during this call.
      const args = [path.join(repoRoot, 'dist/cli/index.js'), 'daemon', 'start'];
      if (mode === 'direct') args.push('--direct');
      const result = spawnSync(process.execPath, args, {
        env: { ...process.env, SHELLPUPPET_HOME: home }, encoding: 'utf8', timeout: 60_000, windowsHide: true,
      });
      if (result.error) throw result.error;
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Discovery cleanup still holds');
      expect(result.stderr).toContain(home);
      expect(result.stderr).toContain('process list');
      expect(result.stderr).not.toMatch(/\b(?:pid|port) \d+|stop it/i);
      expect(result.stderr).toContain('start again');
      expect(owner.held()).toBe(true);
      expect(readDaemonState(home)).toBeNull();
      expect(fs.readdirSync(home).filter(name => /^daemon-start\.[a-f0-9]{64}$/.test(name))).toEqual([]);
    } finally {
      owner.release();
      await new Promise<void>(resolve => listener.close(() => resolve()));
    }
  }, 70_000);

  it.each([
    { end: 'the removal marker is released', release: true },
    { end: 'the abandoned removal marker\'s port becomes free', release: false },
  ])('holds a publisher until $end', async ({ release }) => {
    const home = tempHome();
    const cleanupPort = createServer(socket => socket.destroy());
    const daemonPort = createServer(socket => socket.destroy());
    await Promise.all([cleanupPort, daemonPort].map(server =>
      new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))));
    const cleanupAddress = cleanupPort.address();
    const daemonAddress = daemonPort.address();
    if (cleanupAddress === null || typeof cleanupAddress === 'string' ||
        daemonAddress === null || typeof daemonAddress === 'string') throw new Error('No owner port.');
    const verified = { homePath: home, verifiedHome: () => home };
    const removal = await acquireHomeOwner(verified, cleanupAddress.port, randomUUID(), 'removal');
    const pending = acquireHomeOwner(verified, daemonAddress.port, randomUUID());
    try {
      // Keep cleanup live past the former one-second acquisition deadline.
      expect(await Promise.race([pending, delay(1_100, 'waiting')])).toBe('waiting');
      expect(removal.held()).toBe(true);
      if (release) removal.release();
      else await new Promise<void>(resolve => cleanupPort.close(() => resolve()));
      expect((await pending).held()).toBe(true);
      expect(removal.held()).toBe(false);
      removal.release();
      expect((await pending).held()).toBe(true);
    } finally {
      if (removal.held()) removal.release();
      (await pending.catch(() => undefined))?.release();
      await Promise.all([cleanupPort, daemonPort].filter(server => server.listening).map(server =>
        new Promise<void>(resolve => server.close(() => resolve()))));
    }
  }, 30_000);

  it('waits briefly for the removal owner and starts normally', async () => {
    const home = tempHome();
    const listener = createServer(socket => socket.destroy());
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    if (address === null || typeof address === 'string') throw new Error('No cleanup port.');
    const owner = await acquireHomeOwner({ homePath: home, verifiedHome: () => home },
      address.port, randomUUID(), 'removal');
    const daemon = new Daemon({ home, logger: NULL_LOGGER });
    daemons.push(daemon);
    const startedAt = performance.now();
    const starting = daemon.start();
    let settled = false;
    void starting.then(() => { settled = true; }, () => { settled = true; });
    try {
      // Startup must reach ownership contention, even if its home permission
      // check takes longer than the old 200 ms release timer.
      const entries = () => fs.readdirSync(home).filter(name => name.startsWith('daemon-owner'));
      await eventually(() => settled || entries().some(name => name.startsWith('daemon-owner.')),
        25_000, 20, 'daemon ownership contention', () => ({ entries: entries(), settled }));
      if (settled) await starting;
      expect(owner.held(), `cleanup marker at ${Math.round(performance.now() - startedAt)} ms`).toBe(true);
      expect(readDaemonState(home)).toBeNull();
      owner.release();
      expect(owner.held()).toBe(false);
      await starting;
      expect(readDaemonState(home)?.pid).toBe(process.pid);
    } finally {
      try { if (owner.held()) owner.release(); }
      finally {
        await starting.catch(() => undefined);
        await new Promise<void>(resolve => listener.close(() => resolve()));
      }
    }
  }, 30_000);

  it.skipIf(process.platform !== 'win32')('recovers a released owner directory held open on Windows', async () => {
    const home = tempHome();
    const verified = { homePath: home, verifiedHome: () => home };
    const cleanup = createServer(socket => socket.destroy());
    const starter = createServer(socket => socket.destroy());
    await Promise.all([cleanup, starter].map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))));
    const address = cleanup.address();
    const rival = starter.address();
    if (!address || typeof address === 'string' || !rival || typeof rival === 'string') throw new Error('No owner port.');
    const owner = await acquireHomeOwner(verified, address.port, randomUUID(), 'removal');
    const directory = path.join(home, 'daemon-owner');
    // A process with this directory as its cwd produces the native EBUSY
    // from rmdir, even when the marker has already been unlinked.
    const holder = spawn(process.execPath, ['-e', 'console.log("ready"); process.stdin.resume()'], {
      cwd: directory, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
    });
    const exited = once(holder, 'exit');
    let pending: Promise<HomeOwner> | undefined;
    try {
      const ready = await Promise.race([once(holder.stdout, 'data'), exited]);
      expect(String(ready[0]).trim()).toBe('ready');
      owner.release();
      expect(owner.held()).toBe(false);
      expect(fs.readdirSync(directory)).toEqual([]);
      expect(() => fs.rmdirSync(directory)).toThrow(expect.objectContaining({ code: 'EBUSY' }));

      // This acquisition reaches the empty-directory rmdir synchronously,
      // while the child is still alive and holding the directory open.
      pending = acquireHomeOwner(verified, rival.port, randomUUID());
      void pending.catch(() => undefined);
      expect(fs.readdirSync(directory)).toEqual([]);
      holder.stdin.end();
      await exited;
      const successor = await pending;
      expect(successor.held()).toBe(true);
      owner.release();
      expect(successor.held()).toBe(true);
    } finally {
      holder.stdin.end();
      try {
        await exited;
        if (owner.held()) owner.release();
        (await pending?.catch(() => undefined))?.release();
      } finally {
        await Promise.all([cleanup, starter].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
      }
    }
  }, 30_000);
});

describe('a client holding a connection to a live daemon', () => {
  it('does not move to the daemon the state file names when a request fails', async () => {
    const home = tempHome();
    const held = await standIn(0, 'destroy');
    const other = await standIn(0, 'answer');
    writeState(home, other.port, other.pid);

    const connection: DaemonConnection = {
      port: held.port,
      pid: held.pid,
      token: 'held-token',
      version: '0.0.0-stand-in',
      warnings: [],
    };
    await expect(request(connection, 'GET', '/sessions', undefined, { home })).rejects.toThrow();

    expect(connection.port).toBe(held.port);
    expect(connection.pid).toBe(held.pid);
  }, 30_000);
});

describe('a running daemon and its state file', () => {
  it('keeps a stale discovery record while its owner can still republish', async () => {
    const home = tempHome();
    const daemon = new Daemon({ home, logger: NULL_LOGGER, statePublishCheckMs: 60_000 });
    daemons.push(daemon);
    await daemon.start();
    writeState(home, 1, 2_147_483_647);

    expect(await discoverDaemon({ home })).toBeNull();
    expect(fs.existsSync(daemonStatePath(home))).toBe(true);
  }, 30_000);

  it('publishes the file again when it goes missing', async () => {
    const home = tempHome();
    const daemon = new Daemon({ home, logger: NULL_LOGGER, statePublishCheckMs: 100 });
    daemons.push(daemon);
    await daemon.start();

    fs.rmSync(daemonStatePath(home));
    await eventually(() => readDaemonState(home)?.pid === process.pid, 10_000);
  }, 30_000);

  it('leaves a file it cannot read in place when it stops', async (context) => {
    const home = tempHome();
    const daemon = new Daemon({ home, logger: NULL_LOGGER, statePublishCheckMs: 60_000 });
    daemons.push(daemon);
    await daemon.start();

    // Another daemon's record, which this one cannot read.
    fs.rmSync(daemonStatePath(home));
    writeState(home, 4_242, 4_242);
    if (!denyRead(daemonStatePath(home))) context.skip();
    try {
      await daemon.stop();
      expect(fs.existsSync(daemonStatePath(home))).toBe(true);
    } finally {
      allowRead(daemonStatePath(home));
    }
  }, 30_000);

  it('replaces a file that holds no daemon record', async () => {
    const home = tempHome();
    const daemon = new Daemon({ home, logger: NULL_LOGGER, statePublishCheckMs: 100 });
    daemons.push(daemon);
    await daemon.start();

    fs.writeFileSync(daemonStatePath(home), '');
    await eventually(() => readDaemonState(home)?.pid === process.pid, 10_000);
  }, 30_000);

  it('takes the file back from a daemon that has gone', async () => {
    const home = tempHome();
    const daemon = new Daemon({ home, logger: NULL_LOGGER, statePublishCheckMs: 100 });
    daemons.push(daemon);
    await daemon.start();

    const gone = await standIn(0);
    gone.child.kill();
    await eventually(() => gone.child.exitCode !== null || gone.child.signalCode !== null);
    fs.rmSync(daemonStatePath(home));
    writeState(home, gone.port, gone.pid);

    await eventually(() => readDaemonState(home)?.pid === process.pid, 10_000);
  }, 30_000);

  it('preserves a dead record carrying restart evidence during republication', async () => {
    const home = tempHome();
    const daemon = new Daemon({ home, logger: NULL_LOGGER, statePublishCheckMs: 100 });
    daemons.push(daemon);
    await daemon.start();
    const evidence = { port: 1, pid: 2_147_483_647, token: 'source-token',
      version: '0.0.0', startedAt: new Date().toISOString(),
      restartFrom: '4b69cd42-a7d5-4032-a9b8-7b42533f627f' };
    fs.writeFileSync(daemonStatePath(home), JSON.stringify(evidence));

    await new Promise(resolve => setTimeout(resolve, 500));
    expect(readDaemonState(home)).toEqual(evidence);
  }, 30_000);

  it('preserves a dead record carrying valid restart candidates during republication', async () => {
    const home = tempHome();
    const daemon = new Daemon({ home, logger: NULL_LOGGER, statePublishCheckMs: 100 });
    daemons.push(daemon);
    await daemon.start();
    const evidence = { port: 1, pid: 2_147_483_647, token: 'source-token',
      version: '0.0.0', startedAt: new Date().toISOString(), restartFrom: null,
      restartCandidates: ['4b69cd42-a7d5-4032-a9b8-7b42533f627f'] };
    fs.writeFileSync(daemonStatePath(home), JSON.stringify(evidence));

    await new Promise(resolve => setTimeout(resolve, 500));
    expect(readDaemonState(home)).toEqual(evidence);
  }, 30_000);

  it.each([
    ['invalid restart source', { restartFrom: 'invalid' }],
    ['empty restart candidates', { restartFrom: null, restartCandidates: [] }],
    ['malformed restart candidate', { restartFrom: null,
      restartCandidates: ['4b69cd42-a7d5-4032-a9b8-7b42533f627f', 'invalid'] }],
    ['non-canonical restart source', { restartFrom: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }],
    ['pending source without an identity', { restartFrom: null, restartSourcePending: true }],
  ])('republishes over a dead record with %s', async (_label, fields) => {
    const home = tempHome();
    const daemon = new Daemon({ home, logger: NULL_LOGGER, statePublishCheckMs: 100 });
    daemons.push(daemon);
    await daemon.start();
    fs.writeFileSync(daemonStatePath(home), JSON.stringify({
      port: 1, pid: 2_147_483_647, token: 'source-token',
      version: '0.0.0', startedAt: new Date().toISOString(), ...fields,
    }));

    await eventually(() => readDaemonState(home)?.pid === process.pid, 10_000);
  }, 30_000);

  it('leaves the file alone while it names another daemon that is alive, and says so once', async () => {
    const home = tempHome();
    const warnings: string[] = [];
    const logger = { ...NULL_LOGGER, warn: (message: string) => void warnings.push(message) };
    const daemon = new Daemon({ home, logger, statePublishCheckMs: 100 });
    daemons.push(daemon);
    await daemon.start();

    const other = await standIn(0, 'answer');
    fs.rmSync(daemonStatePath(home));
    writeState(home, other.port, other.pid);

    // Fifteen checks or so.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(readDaemonState(home)?.pid).toBe(other.pid);
    expect(warnings.filter((message) => message.includes('names another running daemon'))).toHaveLength(1);
  }, 30_000);
});
