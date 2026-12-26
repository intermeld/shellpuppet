import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect } from 'vitest';
import { eventually, type TestDaemon } from './helpers.js';

// These real PTY programs have no children. On Windows let them finish
// before fixture cleanup, avoiding a machine-wide taskkill walk per session.
// An explicit DELETE during the test still has a live program to kill.
const idle = `const fs = require('node:fs');
if (process.argv[2]) console.log(process.argv[2]);
setInterval(() => { if (fs.existsSync(process.argv[1])) process.exit(0); }, 50);`;

function exitFile(td: TestDaemon): string {
  return path.join(td.home, 'finish-idle-nodes');
}

export function idleNodeArgs(td: TestDaemon, marker?: string): string[] {
  if (process.platform !== 'win32') {
    const output = marker ? `console.log(${JSON.stringify(marker)}); ` : '';
    return ['-e', output + 'setInterval(() => {}, 200)'];
  }
  return ['-e', idle, exitFile(td), ...(marker ? [marker] : [])];
}

export async function finishIdleNodes(td: TestDaemon): Promise<void> {
  if (process.platform !== 'win32') return;
  const manager = td.daemon['manager'];
  const file = exitFile(td);
  const sessions = manager.list().map(({ id }) => manager.get(id)!)
    .filter(session => session.args[1] === idle && session.args[2] === file);
  if (!sessions.length) return;
  fs.writeFileSync(file, '', { flag: 'wx' });
  try {
    await eventually(() => sessions.every(session => session.exited), 10_000, 50, 'idle Node programs to exit');
    for (const session of sessions) expect(session.exitCode).toBe(0);
  } finally {
    fs.unlinkSync(file);
  }
}

export async function stopAfterIdleNodes(td: TestDaemon): Promise<void> {
  try { await finishIdleNodes(td); }
  finally { await td.stop(); }
}
