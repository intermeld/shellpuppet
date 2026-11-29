import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';

// Start the ordinary CLI during the final part of the five-second hold.
// Its one ten-second client deadline also pays for a real cold daemon start.
const home = process.env.SHELLPUPPET_HOME;
const hold = path.join(home, 'restart-hold.json');
const expiresAt = JSON.parse(fs.readFileSync(hold, 'utf8')).expiresAt;
const read = fs.readFileSync;
const spawn = childProcess.spawn;
let observed = false;
fs.readFileSync = function(file, ...args) {
  const value = read.call(this, file, ...args);
  if (!observed && file === hold && Date.now() < expiresAt) {
    observed = true;
    fs.writeFileSync(path.join(home, 'peer-saw-hold'), 'yes');
  }
  return value;
};
childProcess.spawn = function(command, args, ...options) {
  if (command === process.execPath && args.some(arg => /[\\/]daemon[\\/]index\.js$/.test(arg))) {
    fs.writeFileSync(path.join(home, 'peer-start-decision'), String(Date.now()));
  }
  return spawn.call(this, command, args, ...options);
};
syncBuiltinESMExports();
await import('../../../dist/client/http.js');
await delay(Math.max(0, expiresAt - Date.now() - 2000));
