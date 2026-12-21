// Preload only in the monitor. Keep its real filter and replace sudo with
// short-lived, unprivileged children, including when a probe cannot load.
import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import process from 'node:process';

const { spawn } = childProcess;
childProcess.spawn = (command, args, options) => {
  if (command === process.execPath) return spawn(command, args, options);
  if (command !== '/usr/bin/sudo') throw new Error('Unexpected tracer command');
  appendFileSync(join(process.env.RUNNER_TEMP, 'commands.jsonl'), JSON.stringify(args) + '\n');
  const missing = process.env.MISSING_PROBE;
  const unmatched = missing && args.at(-1).includes(missing) && !args.includes('-Z');
  return spawn(process.execPath, ['-e', unmatched ? 'process.exit(1)' :
    'console.log("ready"); setTimeout(() => {}, 8000)'], options);
};
syncBuiltinESMExports();
