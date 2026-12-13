import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { NULL_LOGGER, type Logger } from './types.js';
import { windowsReaderJob } from './windowsReaderJob.js';

const EOF_GRACE_MS = 250;
const CLOSE_TIMEOUT_MS = 1000;
const closingReaders = new Set<Promise<void>>();
type Supervisor = ChildProcessByStdio<Writable, Readable, null>;

/** Include readers released by sessions already removed from the manager. */
export async function waitForClosingProcessNameReaders(): Promise<void> {
  await Promise.all(closingReaders);
}

export type ReadProcessName = (pid: number, deadline: number, signal?: AbortSignal) => Promise<string | undefined>;

export function windowsPowerShellInspector(): string {
  const modern = join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe');
  return existsSync(modern) ? modern : join(process.env['SystemRoot'] ?? 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

// Only numeric request IDs and PIDs enter this reader. Each reply comes from a
// new Process object, so a later request never reuses an earlier image name.
const script = [
  'while ($null -ne ($line = [Console]::ReadLine())) {',
  "  $fields = $line.Split(' '); $image = ''",
  '  try { $p = [Diagnostics.Process]::GetProcessById([int]$fields[1])',
  '    try { $image = $p.ProcessName } finally { $p.Dispose() }',
  '  } catch {}',
  "  [Console]::WriteLine($fields[0] + ' ' + $image)",
  '}',
].join('\n');

function waitForSupervisor(job: Supervisor, pid: number, logger: Logger): Promise<void> {
  return new Promise(resolve => {
    function retryByPid(reason: string) {
      clearTimeout(confirmation);
      if (job.exitCode !== null || job.signalCode !== null) return;
      logger.warn('process-name supervisor kill failed, retrying by PID', { pid, reason });
      // The supervisor owns the sole kill-on-close job handle. Ending it by
      // its recorded PID also ends the reader and every descendant in the job.
      try { process.kill(pid, 'SIGKILL'); }
      catch (error) { logger.warn('process-name supervisor PID kill failed', { pid, error: String(error) }); }
    }
    const grace = setTimeout(() => {
      let killed: boolean;
      try { killed = job.kill(); }
      catch (error) { retryByPid(String(error)); return; }
      if (!killed) retryByPid('kill returned false');
    }, EOF_GRACE_MS);
    const confirmation = setTimeout(() => retryByPid('no exit after kill'), 2 * EOF_GRACE_MS);
    const deadline = setTimeout(() => {
      logger.warn('process-name supervisor missed its shutdown deadline', { pid, timeoutMs: CLOSE_TIMEOUT_MS });
      job.stdin.destroy();
      job.stdout.destroy();
      job.unref();
      finish();
    }, CLOSE_TIMEOUT_MS);
    function finish() {
      clearTimeout(grace);
      clearTimeout(confirmation);
      clearTimeout(deadline);
      job.off('exit', finish);
      resolve();
    }
    job.once('exit', finish);
  });
}

function startReader(logger: Logger) {
  let child: Supervisor | undefined;
  const pending = new Map<number, (image?: string) => void>();
  let serial = 0;
  let open = true;
  function close() {
    if (!open) return;
    open = false;
    for (const finish of pending.values()) finish();
    const job = child;
    if (!job) return;
    job.stdin.end();
    if (job.pid === undefined || job.pid <= 0 || job.exitCode !== null || job.signalCode !== null) return;
    const closing = waitForSupervisor(job, job.pid, logger);
    closingReaders.add(closing);
    void closing.then(() => closingReaders.delete(closing));
  }
  const started = windowsReaderJob().then(file => {
    if (!open || !file) { close(); return; }
    const args = '-NoLogo -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(script, 'utf16le').toString('base64');
    child = spawn(file, [windowsPowerShellInspector(), args, String(EOF_GRACE_MS)],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    child.on('error', close);
    child.once('exit', close);
    child.stdin.on('error', close);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      const split = line.indexOf(' ');
      if (split > 0) pending.get(Number(line.slice(0, split)))?.(line.slice(split + 1).toLowerCase());
    });
    return child;
  }).catch(() => { close(); return undefined; });
  const read: ReadProcessName = (pid, deadline, signal) => {
    const remaining = Math.ceil(deadline - performance.now());
    if (!open || remaining <= 0 || signal?.aborted) return Promise.resolve(undefined);
    const id = ++serial;
    return new Promise(resolve => {
      function abort() { finish(); }
      function finish(image?: string) {
        pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        resolve(image);
      }
      const timer = setTimeout(abort, remaining);
      pending.set(id, finish);
      signal?.addEventListener('abort', abort, { once: true });
      void started.then(job => {
        if (pending.has(id)) job?.stdin.write(String(id) + ' ' + String(pid) + '\n');
      });
    });
  };
  return { read, close, get open() { return open; } };
}

let reader: ReturnType<typeof startReader> | undefined;
let clients = 0;

function currentReader(logger: Logger) {
  if (!reader?.open) reader = startReader(logger);
  return reader;
}

/** Warm one read-only inspector across concurrent wrapped PowerShell sessions.
 * Closing the final session ends its stdin. Closing the daemon also sends EOF. */
export function acquireProcessNameReader(logger: Logger = NULL_LOGGER): { read: ReadProcessName; release: () => void } {
  currentReader(logger);
  clients++;
  let released = false;
  return {
    read: async (pid, deadline, signal) => {
      if (released || signal?.aborted || performance.now() >= deadline) return undefined;
      try { return await currentReader(logger).read(pid, deadline, signal); } catch { return undefined; }
    },
    release() {
      if (released) return;
      released = true;
      if (--clients === 0) { reader?.close(); reader = undefined; }
    },
  };
}
