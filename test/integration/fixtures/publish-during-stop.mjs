import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';

// A competing publisher attempts to replace discovery at the unlink boundary.
// It can proceed only when the remover has not claimed publication ownership.
const target = join(process.env.SHELLPUPPET_HOME, 'daemon.json');
const targetDirectory = fs.realpathSync.native(dirname(target));
const stage = target + '.replacement';
const owner = join(process.env.SHELLPUPPET_HOME, 'daemon-owner');
const unlink = fs.unlinkSync;
let attempted = false;
fs.unlinkSync = file => {
  let isTarget = false;
  if (typeof file === 'string' && basename(file) === basename(target)) {
    try { isTarget = fs.realpathSync.native(dirname(file)) === targetDirectory; }
    catch { /* A missing directory cannot hold the target. */ }
  }
  if (isTarget && !attempted) {
    attempted = true;
    if (process.env.SP_TEST_KILL_AFTER_CHECK === '1') process.exit(77);
    if (fs.existsSync(stage) && !fs.existsSync(owner)) fs.renameSync(stage, target);
  }
  return unlink(file);
};
syncBuiltinESMExports();
