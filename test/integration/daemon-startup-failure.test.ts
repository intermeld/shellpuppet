import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { NULL_LOGGER } from '../../src/core/types.js';
import { ConfigPermissions, ConfigWatcher } from '../../src/daemon/configWatcher.js';
import { daemonStatePath, readDaemonState, writePrivateRecord } from '../../src/daemon/paths.js';
import { Daemon } from '../../src/daemon/server.js';
import { makeTempHome, removeTempHome } from './helpers.js';

let daemon: Daemon | undefined;
let home: string | undefined;

function acceptsConnection(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      socket.destroy();
      if (error.code === 'ECONNREFUSED') resolve(false);
      else reject(error);
    });
  });
}

afterEach(async () => {
  if (daemon) await daemon.stop();
  if (home) removeTempHome(home);
  daemon = undefined;
  home = undefined;
  vi.restoreAllMocks();
});

it.each([false, true])('rejects another start and releases the live daemon on stop (stale boot flag: %s)', async stale => {
  home = makeTempHome('shellpuppet-startup-failure-');
  daemon = new Daemon({ home, logger: NULL_LOGGER });
  const { port } = await daemon.start();
  const permissions = daemon['configPermissions'];
  const owner = daemon['homeOwner']!;
  const record = readFileSync(daemonStatePath(home), 'utf8');
  const boot = vi.spyOn(ConfigPermissions.prototype, 'readBoot').mockRejectedValue(new Error('Unexpected second boot read'));

  await expect(daemon.start()).rejects.toThrow('A daemon instance can only be started once.');
  expect(boot).not.toHaveBeenCalled();
  expect(daemon['configPermissions']).toBe(permissions);
  expect(daemon['readingBootConfig']).toBe(false);
  expect(await acceptsConnection(port)).toBe(true);
  expect(readFileSync(daemonStatePath(home), 'utf8')).toBe(record);
  expect(owner.held()).toBe(true);

  // Also exercise the independent shutdown guard with the flag seen in the review.
  if (stale) daemon['readingBootConfig'] = true;
  await daemon.stop();
  expect(daemon['captureStop'].signal.aborted).toBe(true);
  expect(daemon['server'].listening).toBe(false);
  expect(await acceptsConnection(port)).toBe(false);
  expect(existsSync(daemonStatePath(home))).toBe(false);
  expect(daemon['homeOwner']).toBeUndefined();
  expect(owner.held()).toBe(false);
  expect(existsSync(join(home, 'daemon-owner'))).toBe(false);

  await expect(daemon.start()).rejects.toThrow('A daemon instance can only be started once.');
  expect(boot).not.toHaveBeenCalled();
  expect(daemon['configPermissions']).toBe(permissions);
  expect(daemon['readingBootConfig']).toBe(stale);
  expect(existsSync(daemonStatePath(home))).toBe(false);
});

it('closes a published listener when watcher startup fails', async () => {
  const failure = new Error('watcher startup failed');
  vi.spyOn(ConfigWatcher.prototype, 'start').mockRejectedValue(failure);
  const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
  const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
  home = makeTempHome('shellpuppet-startup-failure-');
  daemon = new Daemon({ home, logger: NULL_LOGGER });

  await expect(daemon.start()).rejects.toBe(failure);
  const port = daemon['portValue'];
  expect(port).toEqual(expect.any(Number));
  expect(daemon['server'].listening).toBe(false);
  expect(readDaemonState(home)).toBeNull();
  expect(daemon['homeOwner']).toBeUndefined();
  expect(daemon['idleTimer']).toBeNull();
  expect(clearIntervalSpy).toHaveBeenCalledWith(daemon['statePublishTimer']);
  expect(clearIntervalSpy).toHaveBeenCalledWith(daemon['promptScanTimer']);
  expect(clearTimeoutSpy).toHaveBeenCalledWith(daemon['raceCheckTimer']);

  expect(await acceptsConnection(port!)).toBe(false);
});

it('removes its published record when the post-publication hook fails', async () => {
  const failure = new Error('post-publication hook failed');
  home = makeTempHome('shellpuppet-startup-failure-');
  daemon = new Daemon({ home, logger: NULL_LOGGER, afterPublish: () => Promise.reject(failure) });

  await expect(daemon.start()).rejects.toBe(failure);
  expect(daemon['server'].listening).toBe(false);
  expect(readDaemonState(home)).toBeNull();
  expect(daemon['homeOwner']).toBeUndefined();
  expect(await acceptsConnection(daemon['portValue']!)).toBe(false);
});

it('does not remove a replacement discovery record after a failed start', async () => {
  const failure = new Error('post-publication hook failed');
  home = makeTempHome('shellpuppet-startup-failure-');
  const foreignInstanceId = randomUUID();
  daemon = new Daemon({ home, logger: NULL_LOGGER, afterPublish: () => {
    const ours = readDaemonState(home!)!;
    writePrivateRecord(daemonStatePath(home!), { ...ours, instanceId: foreignInstanceId });
    return Promise.reject(failure);
  } });

  await expect(daemon.start()).rejects.toBe(failure);
  expect(daemon['server'].listening).toBe(false);
  expect(readDaemonState(home)?.instanceId).toBe(foreignInstanceId);
  expect(daemon['homeOwner']).toBeUndefined();
  expect(await acceptsConnection(daemon['portValue']!)).toBe(false);
});
