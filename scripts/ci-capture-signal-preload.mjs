/**
 * Loaded by NODE_OPTIONS for the isolated macOS CI pass, including its Node
 * subprocesses. Never write to a daemon or CLI's stdout/stderr. In particular,
 * do not record spawn arguments, environment, profile paths or raw stacks.
 */
import { ChildProcess, spawnSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { constants } from 'node:os';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { threadId } from 'node:worker_threads';

const log = process.env.SP_CI_CAPTURE_SIGNAL_LOG;
const rootUrl = new URL('../', import.meta.url);
const root = fileURLToPath(rootUrl).replaceAll('\\', '/');
let writes = Promise.resolve();

function record(event, details) {
  try {
    const line = JSON.stringify({ atMs: Date.now(), event, senderPid: process.pid,
      parentPid: process.ppid, threadId, ...details }) + '\n';
    // Serialize writes within each Node thread without blocking capture work.
    writes = writes.then(() => appendFile(log, line)).catch(() => undefined);
  } catch { /* A diagnostic must not change the test or the kill outcome. */ }
}

function callSites() {
  try {
    const stack = new Error().stack;
    return (typeof stack === 'string' ? stack : '').split('\n').slice(3).flatMap(frame => {
      const relative = frame.replaceAll('\\', '/').split(root)[1] ?? frame.split(rootUrl.href)[1];
      const site = relative?.match(/^(?:src|dist|test|scripts|node_modules)\/[\w@./-]+:\d+:\d+/)?.[0];
      return site && !site.startsWith('scripts/ci-capture-signal-preload.mjs:') ? [site] : [];
    }).slice(0, 5);
  } catch { return []; } // A custom Error.prepareStackTrace may throw.
}

let nextSignal = 0;
function traceSignal(api, original, receiver, args) {
  let attempt;
  try {
    const [targetPid, signal = 'SIGTERM'] = api === 'process.kill' ? args :
      [Object.getOwnPropertyDescriptor(receiver, 'pid')?.value, args[0]];
    if (signal !== 0) {
      attempt = ++nextSignal;
      record('signal attempt', { attempt, api, targetPid: Number.isInteger(targetPid) ? targetPid : null,
        signal: Number.isInteger(signal) || (typeof signal === 'string' && Object.hasOwn(constants.signals, signal)) ? signal : 'unknown',
        callSites: callSites() });
    }
  } catch { /* Diagnostics must never prevent the original call. */ }
  let sent;
  try {
    sent = Reflect.apply(original, receiver, args);
  } catch (error) {
    try {
      if (attempt !== undefined) {
        const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
        record('signal result', { attempt, sent: false,
          code: typeof code === 'string' && /^[A-Z0-9_]+$/.exec(code)?.[0] === code ? code : 'unknown' });
      }
    } catch { /* Preserve the original exception even if inspection fails. */ }
    throw error;
  }
  if (attempt !== undefined) record('signal result', { attempt, sent: typeof sent === 'boolean' ? sent : null });
  return sent;
}

// Obtain the inherited process group at preload startup, before installing
// any hooks or beginning a capture's timing budget.
function inheritedGroup() {
  if (process.platform !== 'darwin') return null;
  try {
    const result = spawnSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8', timeout: 1_000 });
    const group = Number(result.stdout?.trim());
    return Number.isInteger(group) && group > 0 ? group : null;
  } catch { return null; }
}

if (log) {
  const parentGroup = inheritedGroup();
  record('node process', { pgid: parentGroup });
  const processKill = process.kill;
  process.kill = function (...args) {
    return traceSignal('process.kill', processKill, this, args);
  };

  const childKill = ChildProcess.prototype.kill;
  ChildProcess.prototype.kill = function (...args) {
    return traceSignal('ChildProcess.kill', childKill, this, args);
  };

  const childSpawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (...args) {
    const result = Reflect.apply(childSpawn, this, args);
    try {
      const options = args[0];
      const capture = Array.isArray(options.args) && options.args.includes('--headless=new') &&
        options.args.includes('--remote-debugging-port=0');
      if (capture) {
        const pid = this.pid ?? null;
        record('capture spawn', { pid, pgid: options.detached ? pid : parentGroup, detached: Boolean(options.detached) });
        this.once('exit', (code, signal) => record('capture exit', { pid, code, signal }));
      }
    } catch { /* Diagnostics must not change a successful spawn. */ }
    return result;
  };
}
