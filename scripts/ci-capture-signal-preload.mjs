/**
 * Loaded by NODE_OPTIONS for the isolated macOS CI pass, including its Node
 * subprocesses. Never write to a daemon or CLI's stdout/stderr. In particular,
 * do not record spawn arguments, environment, profile paths or raw stacks.
 */
import { ChildProcess, spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { constants, freemem } from 'node:os';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { threadId } from 'node:worker_threads';

const log = process.env.SP_CI_CAPTURE_SIGNAL_LOG;
const rootUrl = new URL('../', import.meta.url);
const root = fileURLToPath(rootUrl).replaceAll('\\', '/');

function record(event, details) {
  try {
    appendFileSync(log, JSON.stringify({ atMs: Date.now(), event, senderPid: process.pid,
      parentPid: process.ppid, threadId, ...details }) + '\n');
  } catch { /* A diagnostic must not change the test or the kill outcome. */ }
}

function callSites() {
  const stack = new Error().stack;
  return (typeof stack === 'string' ? stack : '').split('\n').slice(3).flatMap(frame => {
    const relative = frame.replaceAll('\\', '/').split(root)[1] ?? frame.split(rootUrl.href)[1];
    const site = relative?.match(/^(?:src|dist|test|scripts|node_modules)\/[\w@./-]+:\d+:\d+/)?.[0];
    return site && !site.startsWith('scripts/ci-capture-signal-preload.mjs:') ? [site] : [];
  }).slice(0, 5);
}

let nextSignal = 0;
function traceSignal(api, targetPid, signal, issue) {
  if (signal === 0) return issue(); // Liveness query, not a signal delivery.
  const attempt = ++nextSignal;
  record('signal attempt', { attempt, api, targetPid: Number.isInteger(targetPid) ? targetPid : null,
    signal: Number.isInteger(signal) || (typeof signal === 'string' && Object.hasOwn(constants.signals, signal)) ? signal : 'unknown',
    callSites: callSites() });
  try {
    const sent = issue();
    record('signal result', { attempt, sent });
    return sent;
  } catch (error) {
    record('signal result', { attempt, sent: false,
      code: typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'unknown' });
    throw error;
  }
}

// A non-detached POSIX spawn inherits its parent's process group. Obtain the
// group once before launching a capture, even if the child exits immediately.
let parentGroup;
function inheritedGroup() {
  if (parentGroup === undefined) {
    const result = process.platform === 'darwin'
      ? spawnSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8', timeout: 1_000 })
      : null;
    const group = Number(result?.stdout?.trim());
    parentGroup = Number.isInteger(group) && group > 0 ? group : null;
  }
  return parentGroup;
}

if (log) {
  record('node process', {});
  const processKill = process.kill;
  process.kill = function (pid, signal = 'SIGTERM') {
    return traceSignal('process.kill', pid, signal, () => processKill.call(this, pid, signal));
  };

  const childKill = ChildProcess.prototype.kill;
  ChildProcess.prototype.kill = function (signal = 'SIGTERM') {
    return traceSignal('ChildProcess.kill', this.pid, signal, () => childKill.call(this, signal));
  };

  const childSpawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    const capture = Array.isArray(options.args) && options.args.includes('--headless=new') &&
      options.args.includes('--remote-debugging-port=0');
    const pgid = capture && !options.detached ? inheritedGroup() : null;
    const result = childSpawn.call(this, options);
    if (capture) {
      const pid = this.pid ?? null;
      record('capture spawn', { pid, pgid: options.detached ? pid : pgid,
        detached: Boolean(options.detached), freeMiB: Math.round(freemem() / 1024 ** 2) });
      this.once('exit', (code, signal) => record('capture exit', { pid, code, signal,
        freeMiB: Math.round(freemem() / 1024 ** 2) }));
    }
    return result;
  };
}
