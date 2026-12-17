import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { NULL_LOGGER } from '../../src/core/types.js';
import { ConfigWatcher } from '../../src/daemon/configWatcher.js';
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
