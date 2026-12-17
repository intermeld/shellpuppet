import { execFile, fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { windowsPowerShellInspector, type ReadProcessName } from './windowsProcessName.js';

const require = createRequire(import.meta.url);
const run = promisify(execFile);
const SHARED_IMAGE_WAIT_MS = 250;

/** Inspect only the clients attached to this PTY. The helper detaches its own
 * console, so it must run in a child. It never reads or writes console input. */
async function consoleClients(root: number, deadline: number, signal?: AbortSignal): Promise<number[]> {
  const timeout = Math.ceil(deadline - performance.now());
  if (root <= 0 || timeout <= 0 || signal?.aborted) return [];
  const file = require.resolve('node-pty/lib/conpty_console_list_agent.js');
  const child = fork(file, [String(root)], {
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, timeout, signal,
  });
  return new Promise(resolve => {
    child.once('error', () => resolve([]));
    child.once('exit', () => resolve([]));
    child.once('message', (message: { consoleProcessList?: number[] }) => {
      const clients = message?.consoleProcessList;
      resolve(Array.isArray(clients) && clients.every(pid => Number.isSafeInteger(pid) && pid > 0)
        ? clients.filter(pid => pid !== child.pid) : []);
    });
  });
}

/** Take the candidate PID before typing. On confirmation, identify a wrapped
 * executable and take a fresh console snapshot after that lookup. */
export async function powerShellInputOwner(root: number, shell: string, wrapped: boolean,
  deadline: number, signal?: AbortSignal, knownShell?: number, beforeSnapshot?: () => void,
  readName?: ReadProcessName): Promise<number | undefined> {
  try {
    if (wrapped && knownShell !== undefined) {
      // A cold reader can still be compiling or starting. Leave time for the
      // one-shot image lookup and the fresh console snapshot.
      const readerDeadline = Math.min(deadline, performance.now() + SHARED_IMAGE_WAIT_MS);
      const name = await readName?.(knownShell, readerDeadline, signal);
      const identified = name === undefined ? await isShellProcess(knownShell, shell, deadline, signal) : name === shell;
      if (!identified) return undefined;
    }
    beforeSnapshot?.();
    const clients = await consoleClients(root, deadline, signal);
    if (!clients.includes(root) || clients.length !== (wrapped ? 2 : 1)) return undefined;
    const pid = wrapped ? clients.find(client => client !== root) : root;
    return knownShell === undefined || pid === knownShell ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** Query Process prints session ID, process ID, then the complete image name.
 * A missing or ambiguous PID leaves identification to the alternate query. */
export function queriedProcessImage(stdout: string, pid: number): string | undefined {
  const rows = stdout.trimEnd().split(/\r?\n/u);
  if (rows.length !== 2) return undefined;
  const fields = rows[1]!.trim().split(/\s+/u);
  const token = String(pid);
  const at = fields.indexOf(token);
  if (at < 1 || !/^\d+$/u.test(fields[at - 1]!) || fields.lastIndexOf(token) !== at) return undefined;
  return fields.slice(at + 1).join(' ').toLowerCase() || undefined;
}

async function isShellProcess(pid: number, shell: string, deadline: number, signal?: AbortSignal): Promise<boolean> {
  const system32 = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
  const query = join(system32, 'qprocess.exe');
  let timeout = Math.ceil(deadline - performance.now());
  if (timeout <= 0 || signal?.aborted) return false;
  if (existsSync(query)) {
    try {
      const { stdout } = await run(query, [String(pid)], { windowsHide: true, encoding: 'utf8', timeout, signal });
      const image = queriedProcessImage(stdout, pid);
      if (image !== undefined) return image === shell + '.exe';
    } catch { /* Query Process can be unavailable or restricted on this installation. */ }
    timeout = Math.ceil(deadline - performance.now());
    if (timeout <= 0 || signal?.aborted) return false;
  }
  // Both inspectors resolve independently of the session's PATH, cwd and profile.
  const script = `[Console]::Write([Diagnostics.Process]::GetProcessById(${String(pid)}).ProcessName)`;
  const { stdout } = await run(windowsPowerShellInspector(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, encoding: 'utf8', timeout, signal });
  return stdout.trim().toLowerCase() === shell;
}
