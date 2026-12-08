import { readFileSync } from 'node:fs';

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
