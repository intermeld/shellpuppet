import { readFileSync, readdirSync } from 'node:fs';

/** Linux start tick is field 22; state is field 3 after the final command bracket. */
export function linuxProcessIdentity(stat: string): { state: string; startTick: string } | null {
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  const state = fields[0];
  const startTick = fields[19];
  return state !== undefined && /^[A-Z]$/.test(state) && startTick !== undefined && /^\d+$/.test(startTick)
    ? { state, startTick } : null;
}

export function readLinuxProcessIdentity(pid: number): { state: string; startTick: string } | null {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  try { return linuxProcessIdentity(readFileSync(`/proc/${String(pid)}/stat`, 'utf8')); }
  catch { return null; }
}

/** True for a live worker, false when all workers have ended, null when unreadable. */
export function readLinuxWorkerLiveness(pid: number, reader: {
  list(path: string): string[];
  read(path: string): string;
} = {
  list: path => readdirSync(path),
  read: path => readFileSync(path, 'utf8'),
}): boolean | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const directory = `/proc/${String(pid)}/task`;
  let tasks: string[];
  try { tasks = reader.list(directory); }
  catch { return null; }

  let unreadable = false;
  for (const task of tasks) {
    if (task === String(pid)) continue;
    if (!/^\d+$/.test(task)) { unreadable = true; continue; }
    let stat: string;
    try { stat = reader.read(`${directory}/${task}/stat`); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      unreadable = true;
      continue;
    }
    const identity = linuxProcessIdentity(stat);
    if (identity === null) { unreadable = true; continue; }
    if (identity.state !== 'Z' && identity.state !== 'X') return true;
  }
  return unreadable ? null : false;
}
