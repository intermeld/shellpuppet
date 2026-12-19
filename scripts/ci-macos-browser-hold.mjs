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

function processSnapshot(result, parent, name) {
  if (result.exitCode !== 0) return null;
  const match = /^\s*(\d+)\s+(\S+)\s+(\d+)\s+(\S+)\s+([^\r\n]+)\s*$/.exec(result.stdout ?? '');
  if (!match || count(match[1]) !== parent || posix.basename(match[5].trim()) !== name) return null;
  return { state: /^[RSDUITZX]/.test(match[2]) ? match[2][0] : 'unknown', rssKiB: count(match[3]), cpuMs: cpuMilliseconds(match[4]) };
}

function childCount(result, pid) {
  if (result.exitCode !== 0) return null;
  return (result.stdout ?? '').split(/\r?\n/).filter(line => {
    const match = /^\s*\d+\s+(\d+)\s*$/.exec(line);
    return match && count(match[1]) === pid;
  }).length;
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

// Recognise only fixed symbol names in call-graph lines. Do not record stack
// addresses, raw frames, paths, other symbols or any sample report header.
const framePatterns = {
  'security-assessment': /^(?:SecAssessment\w*|SecTrustEvaluate\w*|__SecTrustEvaluate\w*)\b/,
  'code-signing': /^(?:SecStaticCodeCheckValidity\w*|SecCodeCheckValidity\w*|csops\w*|amfi_check_dyld_policy_self|__mac_syscall)\b/,
  'dynamic-loader': /^(?:dyld4::|dyld3::|dlopen\b|__dyld_start\b)/,
  'graphics': /^(?:MTLCopyAllDevices\b|MTLCreateSystemDefaultDevice\b|IOGPUDeviceCreateWithOptions\b|IOServiceOpen\b|_NXCreateWindow\b|\[NSWindow\b)/,
  'ipc-wait': /^(?:mach_msg\w*|xpc_connection_send_message_with_reply_sync|__ulock_wait\w*)\b/,
  'file-io': /^(?:open\b|openat\b|__open\w*|read\b|pread\b|__read\w*|stat\b|__stat\w*|fcntl\b|fsync\b)/,
  'initialisation': /^(?:(?:[\w]+::)*ChromeMain\w*\b|(?:[\w]+::)*BrowserMain\w*\b|ProfileManager::|first_run::)/,
};

function sampleFrames(result) {
  if (result.exitCode !== 0) return { sampleGraphPresent: false, sampleFrames: [], mainThreadFrames: null };
  const graph = (result.stdout ?? '').split('Call graph:')[1]?.split(/Total number in stack|Binary Images:/)[0] ?? '';
  const seen = new Set();
  const main = new Set();
  let mainFound = false;
  let onMain = false;
  for (const line of graph.split(/\r?\n/)) {
    if (/^\s*\d+\s+Thread_/.test(line)) {
      onMain = /\b(?:com\.apple\.main-thread|Main Thread)\b/.test(line);
      mainFound ||= onMain;
      continue;
    }
    const frame = /^\s*[+!|:\s-]*\d+\s+(.+)$/.exec(line)?.[1];
    if (!frame) continue;
    for (const [name, pattern] of Object.entries(framePatterns)) {
      if (pattern.test(frame)) {
        seen.add(name);
        if (onMain) main.add(name);
      }
    }
  }
  return { sampleGraphPresent: graph.trim() !== '', sampleFrames: [...seen].sort(), mainThreadFrames: mainFound ? [...main].sort() : null };
}

export async function inspectBrowserHold(executable, pid, parent, run = runTool) {
  const browser = macBrowserBundle(executable);
  if (!browser || !Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(parent) || parent <= 0) return null;
  const snapshot = await run('/bin/ps', ['-ww', '-p', String(pid), '-o', 'ppid=,state=,rss=,time=,comm=']);
  const observedProcess = processSnapshot(snapshot, parent, browser.name);
  // The child may have exited in the meantime. Check its parent and image
  // before sampling, so a stale PID cannot intentionally target another job.
  if (!observedProcess) return { executable: browser.name, process: null, snapshotState: snapshot.exitCode === 0 ? 'identity-unconfirmed' : 'unavailable' };
  const [sample, children, memory, vm] = await Promise.all([
    run('/usr/bin/sample', [String(pid), '1', '10', '-file', '/dev/stdout'], 1_048_576),
    run('/bin/ps', ['-ax', '-o', 'pid=,ppid='], 262_144),
    run('/usr/bin/memory_pressure', ['-Q']),
    run('/usr/bin/vm_stat', []),
  ]);
  return { executable: browser.name, process: observedProcess, snapshotState: 'matched', childCount: childCount(children, pid),
    memoryFreePercent: memoryFreePercent(memory), vm: vmCounters(vm), sampleExitCode: Number.isInteger(sample.exitCode) && sample.exitCode >= 0 && sample.exitCode <= 255 ? sample.exitCode : null,
    ...sampleFrames(sample) };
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
  } catch { process.exitCode = 1; } // No raw stack or tool diagnostics.
  finally { clearTimeout(limit); }
}
