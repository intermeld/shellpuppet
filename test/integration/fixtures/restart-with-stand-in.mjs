import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

// The CLI chooses the start mode and owns the lock and hold. Substitute only
// its direct daemon entry, leaving a mistaken wrapper invocation untouched.
const entry = fileURLToPath(new URL('../../../dist/daemon/index.js', import.meta.url));
const standIn = fileURLToPath(new URL('./hold-daemon.mjs', import.meta.url));
const spawn = childProcess.spawn;
childProcess.spawn = function(command, args, options) {
  if (command !== process.execPath || args?.length !== 1 || args[0] !== entry) {
    return spawn.apply(this, arguments);
  }
  const child = spawn.call(this, command, [standIn], options);
  appendFileSync(join(process.env.SHELLPUPPET_HOME, 'restart-spawns'), String(child.pid) + '\n');
  return child;
};
syncBuiltinESMExports();
