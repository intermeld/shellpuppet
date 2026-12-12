import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { readLinuxProcessIdentity } from '../core/linuxProcess.js';

const run = promisify(execFile);
let ownIdentity: string | undefined;

/** The OS can identify a process even while its cleanup callback is suspended. */
export async function removalIdentity(pid: number, timeout: number): Promise<string> {
  if (pid === process.pid && ownIdentity) return ownIdentity;
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid cleanup process ID.');
  let start: string;
  if (process.platform === 'linux') {
    const tick = readLinuxProcessIdentity(pid)?.startTick;
    if (!tick) throw new Error('Could not read the cleanup process start tick.');
    start = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() + '/' + tick;
  } else if (process.platform === 'win32') {
    const shell = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = `[System.Diagnostics.Process]::GetProcessById(${String(pid)}).StartTime.ToUniversalTime().Ticks`;
    const { stdout } = await run(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout, maxBuffer: 4096 });
    start = stdout.trim();
    if (!/^\d+$/.test(start)) throw new Error('Could not read the cleanup process start time.');
  } else {
    const { stdout } = await run('/bin/ps', ['-p', String(pid), '-o', 'lstart='],
      { env: { LC_ALL: 'C', TZ: 'UTC0' }, timeout, maxBuffer: 4096 });
    start = stdout.trim();
    if (!start) throw new Error('Could not read the cleanup process start time.');
  }
  const identity = 'start-v1:' + createHash('sha256').update(process.platform + '/' + start).digest('hex');
  if (pid === process.pid) ownIdentity = identity;
  return identity;
}
