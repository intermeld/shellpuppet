import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import process from 'node:process';

// A competing publisher attempts to replace discovery at the unlink boundary.
// It can proceed only when the remover has not claimed publication ownership.
const target = join(process.env.SHELLPUPPET_HOME, 'daemon.json');
const stage = target + '.replacement';
const owner = join(process.env.SHELLPUPPET_HOME, 'daemon-owner');
const unlink = fs.unlinkSync;
let attempted = false;
fs.unlinkSync = file => {
  if (file === target && !attempted) {
    attempted = true;
    if (process.env.SP_TEST_KILL_AFTER_CHECK === '1') process.exit(77);
    if (fs.existsSync(stage) && !fs.existsSync(owner)) fs.renameSync(stage, target);
  }
  return unlink(file);
};
syncBuiltinESMExports();
