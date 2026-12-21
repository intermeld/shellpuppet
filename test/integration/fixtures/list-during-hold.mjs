import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import process from 'node:process';

// Load the client before publishing the five-second hold. Waiting until only
// two seconds remained let a delayed list command miss the hold entirely.
const timing = { probeStarted: Date.now(), firstCheck: null, decision: null };
const home = process.env.SHELLPUPPET_HOME;
const hold = path.join(home, 'restart-hold.json');
const record = () => fs.writeFileSync(path.join(home, 'peer-timing.json'), JSON.stringify(timing));
await import('../../../dist/client/http.js');
timing.stopStarted = Date.now();
record();
childProcess.execFileSync(process.execPath, [process.argv[1], 'daemon', 'stop', '--hold', '5'], { timeout: 35_000 });
timing.stopFinished = Date.now();
timing.published = fs.statSync(hold).mtimeMs;
timing.expiresAt = JSON.parse(fs.readFileSync(hold, 'utf8')).expiresAt;
record();

// Exclude the fixture's own read. Record even a late first check and never
// let a subsequent spawn hide an early decision.
const read = fs.readFileSync;
const spawn = childProcess.spawn;
fs.readFileSync = function(file, ...args) {
  const value = read.call(this, file, ...args);
  if (file === hold && timing.firstCheck === null) {
    timing.firstCheck = Date.now();
    record();
  }
  return value;
};
childProcess.spawn = function(command, args, ...options) {
  if (timing.decision === null && command === process.execPath && args.some(arg => /[\\/]daemon[\\/]index\.js$/.test(arg))) {
    timing.decision = Date.now();
    record();
  }
  return spawn.call(this, command, args, ...options);
};
syncBuiltinESMExports();
