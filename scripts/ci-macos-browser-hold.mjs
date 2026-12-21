/** Observe a slow capture child while it is still alive, before teardown. */
import { access, appendFile } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { macBrowserBundle, runTool } from './ci-macos-browser-signing.mjs';

// Most captures start in seconds. Only inspect children still lacking their
// endpoint, twice in a 90-second budget. Neither timer keeps the worker alive.
export function watchCaptureStartup(child, profile, request, delays = [15_000, 60_000]) {
  const timers = [];
  const stop = () => timers.forEach(clearTimeout);
  const running = () => child.exitCode === null && child.signalCode === null;
  child.once('exit', stop);
  for (const delay of delays) {
    const timer = setTimeout(async () => {
      if (!running()) return stop();
      try {
        await access(join(profile, 'DevToolsActivePort'));
        stop();
      } catch (error) {
        if (error?.code === 'ENOENT' && running()) {
          try { request(Date.now(), delay); } catch { /* Best effort. */ }
        }
      }
    }, delay);
    timer.unref();
    timers.push(timer);
  }
}

function count(value) {
  const number = Number(value);
  return /^\d{1,15}$/.test(value ?? '') && Number.isSafeInteger(number) ? number : null;
}

function cpuMilliseconds(value) {
  if (!/^\d{1,3}(?::\d{2}){1,2}\.\d{2}$/.test(value)) return null;
  const parts = value.split(':').map(Number);
  return Math.round(parts.reduce((seconds, part) => seconds * 60 + part, 0) * 1000);
}

// Darwin ps appends modifiers such as s and + to the primary state.
function processState(value) {
  return /^[RUSITHZ]/.test(value ?? '') ? value[0] : null;
}

function processSnapshot(result, parent, name) {
  if (result.exitCode !== 0) return null;
  const match = /^\s*(\d+)\s+(?:(\S+)\s+)?(\d+)\s+(\S+)\s+([^\r\n]+)\s*$/.exec(result.stdout ?? '');
  if (!match || count(match[1]) !== parent || posix.basename(match[5].trim()) !== name) return null;
  return { state: processState(match[2]), rssKiB: count(match[3]), cpuMs: cpuMilliseconds(match[4]) };
}

function childSnapshot(result, pid, parent) {
  const unavailable = { childCount: null, singleChild: null };
  if (result.exitCode !== 0) return unavailable;
  const rows = (result.stdout ?? '').trim().split(/\r?\n/).map(line => line.trim().split(/\s+/));
  const browser = rows.find(row => count(row[0]) === pid && count(row[1]) === parent);
  if (!browser) return unavailable;
  const children = rows.filter(row => count(row[1]) === pid);
  if (children.length !== 1) return { childCount: children.length, singleChild: null };
  // Darwin ps prints flags in hex. fork clears P_EXEC and exec sets it.
  // Check the known browser image as a positive control for the flag.
  const executed = row => {
    // A blank state leaves just the flags after the group. No native
    // state starts with a hexadecimal digit.
    const flags = row[4] ?? row[3];
    return /^[\da-f]{1,8}$/i.test(flags ?? '') ? (Number.parseInt(flags, 16) & 0x4000) !== 0 : null;
  };
  const [child, , group, state] = children[0];
  return { childCount: 1, singleChild: { pid: count(child), pgid: count(group),
    state: processState(state), exec: executed(browser) ? executed(children[0]) : null } };
}

function threadCount(result, pid) {
  if (result.exitCode !== 0) return null;
  // macOS ps -M prints its own header and one row per thread. The user
  // field may be blank after the first row. Reject incomplete or unexpected
  // output rather than mistake unavailable thread information for zero.
  const [header, ...rows] = (result.stdout ?? '').trim().split(/\r?\n/);
  if (!/^USER\s+PID\b/.test(header) || rows.length === 0) return null;
  const threadRow = new RegExp(`^\\s*(?:\\S+\\s+)?${pid}\\s+`);
  return rows.every(row => threadRow.test(row)) ? rows.length : null;
}

function memoryFreePercent(result) {
  if (result.exitCode !== 0) return null;
  const percentage = count(/System-wide memory free percentage:\s*(\d{1,3})%/i.exec(result.stdout ?? '')?.[1]);
  return percentage !== null && percentage <= 100 ? percentage : null;
}

function vmCounters(result) {
  if (result.exitCode !== 0) return null;
  const output = result.stdout ?? '';
  const field = name => count(new RegExp(`^${name}:\\s*(\\d+)\\.?\\s*$`, 'm').exec(output)?.[1]);
  return { pageSize: count(/page size of (\d+) bytes/.exec(output)?.[1]), pageouts: field('Pageouts'),
    swapins: field('Swapins'), swapouts: field('Swapouts'), compressedPages: field('Pages occupied by compressor') };
}

export async function inspectBrowserHold(executable, pid, parent, run = runTool) {
  const browser = macBrowserBundle(executable);
  if (!browser || !Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(parent) || parent <= 0) return null;
  const snapshot = await run('/bin/ps', ['-ww', '-p', String(pid), '-o', 'ppid=,state=,rss=,time=,comm=']);
  const observedProcess = processSnapshot(snapshot, parent, browser.name);
  // The child may have exited in the meantime. Check its parent and image
  // before collecting further process information.
  if (!observedProcess) return { executable: browser.name, process: null, snapshotState: snapshot.exitCode === 0 ? 'identity-unconfirmed' : 'unavailable' };
  // A capture can still succeed during these observations. Use only status
  // queries: sampling stacks would suspend the browser and consume its budget.
  const [threads, children, memory, vm] = await Promise.all([
    run('/bin/ps', ['-M', '-c', '-p', String(pid)], 262_144),
    run('/bin/ps', ['-ax', '-o', 'pid=,ppid=,pgid=,state=,flags='], 262_144),
    run('/usr/bin/memory_pressure', ['-Q']),
    run('/usr/bin/vm_stat', []),
  ]);
  return { executable: browser.name, process: observedProcess, snapshotState: 'matched', ...childSnapshot(children, pid, parent),
    threadCount: threadCount(threads, pid), memoryFreePercent: memoryFreePercent(memory), vm: vmCounters(vm) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , log, executable, pidArg, parentArg, time, delay] = process.argv;
  const pid = count(pidArg);
  const parent = count(parentArg);
  const context = { pid, parent, observedAtMs: count(time), holdMs: count(delay) };
  const limit = setTimeout(() => process.exit(1), 15_000);
  limit.unref();
  try {
    const checkedAtMs = Date.now();
    const result = await inspectBrowserHold(executable, pid, parent);
    await appendFile(log, JSON.stringify({ ...context, checkedAtMs, finishedAtMs: Date.now(), ...result }) + '\n');
  } catch { process.exitCode = 1; } // No raw tool diagnostics.
  finally { clearTimeout(limit); }
}
