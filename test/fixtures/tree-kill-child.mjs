import { renameSync, writeFileSync } from 'node:fs';

const pidFile = process.argv[2];
// A shell-only kill must leave this fixture running even if the PTY hangs up.
if (process.platform !== 'win32') process.on('SIGHUP', () => {});
// Bound the fixture's lifetime if a regression leaves it behind.
setTimeout(() => {}, 60_000);
writeFileSync(`${pidFile}.tmp`, String(process.pid));
renameSync(`${pidFile}.tmp`, pidFile);
