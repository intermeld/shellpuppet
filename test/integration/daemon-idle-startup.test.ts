import { afterEach, expect, it, vi } from 'vitest';
import { ConfigWatcher } from '../../src/daemon/configWatcher.js';
import { Daemon } from '../../src/daemon/server.js';
import { NULL_LOGGER } from '../../src/core/types.js';
import { eventually, makeTempHome, removeTempHome } from './helpers.js';

let daemon: Daemon | undefined;
let home: string | undefined;

afterEach(async () => {
  if (daemon) await daemon.stop();
  if (home) removeTempHome(home);
  daemon = undefined;
  home = undefined;
  vi.restoreAllMocks();
});

it('starts its idle clock only after the config watcher has finished starting', async () => {
  const watcherStart = Object.getOwnPropertyDescriptor(ConfigWatcher.prototype, 'start')?.value as ConfigWatcher['start'];
  vi.spyOn(ConfigWatcher.prototype, 'start').mockImplementation(async function (this: ConfigWatcher) {
    await watcherStart.call(this);
    // The old daemon arms its 100 ms idle interval before this async stage.
    await new Promise(resolve => setTimeout(resolve, 900));
  });

  let stopReason: string | null = null;
  home = makeTempHome('shellpuppet-idle-startup-');
  daemon = new Daemon({ home, logger: NULL_LOGGER, idleMs: 600, idleCheckIntervalMs: 100,
    onSelfStop: reason => { stopReason = reason; } });

  await daemon.start();
  expect(daemon['stopping']).toBe(false);
  expect(stopReason).toBeNull();
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(daemon['stopping']).toBe(false);
  await eventually(() => stopReason === 'idle', 10_000);
});
