import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { linuxProcessIdentity } from '../core/linuxProcess.js';

let ownIdentity: string | undefined;

async function processStart(pid: number, signal: AbortSignal): Promise<string> {
  if (process.platform === 'linux') {
    const options = { encoding: 'utf8', signal } as const;
    const stat = await readFile(`/proc/${String(pid)}/stat`, options);
    const tick = linuxProcessIdentity(stat)?.startTick;
    if (!tick) throw new Error('Could not read the cleanup process start tick.');
    const boot = await readFile('/proc/sys/kernel/random/boot_id', options);
    return boot.trim() + '/' + tick;
  }

  const windows = process.platform === 'win32';
  const program = windows
    ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '/bin/ps';
  const args = windows
    ? ['-NoProfile', '-NonInteractive', '-Command', `[System.Diagnostics.Process]::GetProcessById(${String(pid)}).StartTime.ToUniversalTime().Ticks`]
    : ['-p', String(pid), '-o', 'lstart='];
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(program, args, { windowsHide: true, maxBuffer: 4096, env: windows ? process.env : { LC_ALL: 'C', TZ: 'UTC0' } },
      (error, output) => {
        if (error) reject(new Error('Could not read the cleanup process start time.', { cause: error }));
        else resolve(output);
      });
    signal.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
  });
  const start = stdout.trim();
  if (!start || (windows && !/^\d+$/.test(start))) throw new Error('Could not read the cleanup process start time.');
  return start;
}

/** The OS can identify a suspended cleaner. Its query need not acknowledge cancellation. */
export async function removalIdentity(pid: number, timeout: number): Promise<string> {
  if (pid === process.pid && ownIdentity) return ownIdentity;
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid cleanup process ID.');
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Cleanup process identity query timed out.'));
      controller.abort();
    }, timeout);
  });
  try {
    const start = await Promise.race([processStart(pid, controller.signal), expired]);
    const identity = 'start-v1:' + createHash('sha256').update(process.platform + '/' + start).digest('hex');
    if (pid === process.pid) ownIdentity = identity;
    return identity;
  } finally { clearTimeout(timer); }
}
