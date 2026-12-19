// Exercise the real monitor using only an owned, unprivileged Node child.
import process from 'node:process';
import { superviseTracer } from '../../scripts/ci-macos-capture-monitor.mjs';

const [, , state, signals, limit = '10000'] = process.argv;
await superviseTracer({ state, name: 'dtrace', signals, command: process.execPath,
  args: ['-e', 'console.log("ready"); setTimeout(() => {}, 12000)'], limitMs: Number(limit) });
