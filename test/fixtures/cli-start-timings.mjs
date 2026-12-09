// Test-only observations. The restart client and its detached daemon write
// milestones against the same monotonic clock. No reply, URL or argv is saved.
import cp from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { appendFileSync, writeFileSync, writeSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname } from 'node:path';
import { readLinuxProcessIdentity } from '../../dist/core/linuxProcess.js';

const role = basename(dirname(process.argv[1] ?? ''));
const file = process.env.SP_TEST_START_TIMINGS;
const origin = process.env.SP_TEST_START_ORIGIN_NS;
const processReadyAt = Date.now();
const elapsed = () => origin ? Number((process.hrtime.bigint() - BigInt(origin)) / 1_000_000n) : Math.round(performance.now());
function mark(stage) {
  const line = `[${role} +${elapsed()} ms] ${stage}\n`;
  if (file) appendFileSync(file, line, { mode: 0o600 });
  else writeSync(2, line);
}

if (role === 'cli' || role === 'daemon') mark('Node ready');
if (role === 'daemon') {
  const { ConfigPermissions } = await import('../../dist/daemon/configWatcher.js');
  const secureHome = ConfigPermissions.prototype.secureHome;
  ConfigPermissions.prototype.secureHome = async function () {
    mark('home permission check started');
    try {
      const result = await secureHome.call(this);
      mark('home permission check passed');
      return result;
    } catch (error) {
      mark('home permission check failed');
      throw error;
    }
  };
} else if (role === 'cli') {
  const execFileSync = cp.execFileSync;
  cp.execFileSync = function (file, args, options) {
    if (!options?.env?.SP_PRIVATE_HOME) return execFileSync.apply(this, arguments);
    mark('home permission check started');
    try {
      const result = execFileSync.apply(this, arguments);
      mark('home permission check passed');
      return result;
    } catch (error) {
      mark('home permission check failed');
      throw error;
    }
  };
  syncBuiltinESMExports();
  channel('undici:request:create').subscribe(({ request }) => {
    if (request.path === '/health') mark('health request');
  });
  channel('undici:request:headers').subscribe(({ request, response }) => {
    if (request.path === '/health') mark(`health HTTP ${response.statusCode}`);
  });
}

channel('child_process').subscribe(({ process: child }) => {
  if (role !== 'cli' && role !== 'daemon') return;
  const began = elapsed();
  child.once('spawn', () => {
    if (basename(child.spawnfile).toLowerCase() === 'powershell.exe') {
      const stage = role === 'daemon' ? 'permission reader' : 'stop observer';
      mark(`${stage} spawned (requested at ${began} ms)`);
      child.stdout?.once('data', () => mark(`${stage} first output`));
    } else if (child.spawnfile === process.execPath) {
      const stage = role === 'daemon' ? 'browser stand-in' : 'daemon';
      if (role === 'cli' && file && basename(dirname(child.spawnargs[1] ?? '')) === 'daemon') {
        writeFileSync(`${file}.pid`, JSON.stringify({
          pid: child.pid, requestedAt: processReadyAt, spawnedAt: Date.now(), startTick: readLinuxProcessIdentity(child.pid)?.startTick ?? null,
        }), { mode: 0o600 });
      }
      mark(`${stage} spawned (requested at ${began} ms)`);
      child.once('exit', () => mark(`${stage} exited`));
    }
  });
});
