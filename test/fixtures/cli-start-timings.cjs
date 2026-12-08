// Preloaded into the CLI verbs and standalone daemons in two integration cases.
// Write only stage names and elapsed times, including on a watchdog kill.
const cp = require('node:child_process');
const { channel } = require('node:diagnostics_channel');
const { existsSync, writeSync } = require('node:fs');
const { basename, dirname, join } = require('node:path');
const { syncBuiltinESMExports } = require('node:module');

function mark(stage) {
  writeSync(2, `[start timing] ${stage} at ${Math.round(performance.now())} ms\n`);
}
const fixture = basename(dirname(process.argv[1])) === 'daemon';
mark('Node ready');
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
channel('child_process').subscribe(({ process: child }) => {
  const began = Math.round(performance.now());
  child.once('spawn', () => {
    if (basename(child.spawnfile).toLowerCase() === 'powershell.exe') {
      const stage = fixture ? 'daemon permission reader' : 'stop observer';
      mark(`${stage} spawned (requested at ${began} ms)`);
      child.stdout?.once('data', () => mark(`${stage} first reply`));
      return;
    }
    if (child.spawnfile !== process.execPath) return;
    if (fixture) {
      mark(`browser stand-in spawned (requested at ${began} ms)`);
      return;
    }
    mark(`daemon spawned (requested at ${began} ms)`);
    const file = join(process.env.SHELLPUPPET_HOME, 'daemon.json');
    const interval = setInterval(() => {
      if (existsSync(file)) {
        mark('discovery observed');
        clearInterval(interval);
      }
    }, 50).unref();
    child.once('exit', () => mark('daemon exited'));
  });
});
