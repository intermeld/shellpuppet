/**
 * Loaded by NODE_OPTIONS for the isolated macOS CI pass, including its Node
 * subprocesses. Never write to a daemon or CLI's stdout/stderr. In particular,
 * do not record spawn arguments, environment, profile paths or raw stacks.
 */
import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import { access, appendFile } from 'node:fs/promises';
import { constants } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { setImmediate } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { threadId } from 'node:worker_threads';
import { macBrowserBundle } from './ci-macos-browser-signing.mjs';
import { watchCaptureStartup } from './ci-macos-browser-hold.mjs';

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

function requestSigning(executable, pid, observedAtMs, trigger) {
  try {
    const browser = macBrowserBundle(executable);
    if (process.platform !== 'darwin' || !browser) return;
    record('capture signing requested', { pid, observedAtMs, executable: browser.name, trigger });
    // Let the capture's own exit listeners run before creating a diagnostic
    // process. Its own bounded lifetime lets it finish if the worker exits.
    setImmediate(() => {
      try {
        const helper = spawn(process.execPath, [fileURLToPath(new URL('./ci-macos-browser-signing.mjs', import.meta.url)),
          'failure', join(dirname(log), 'vitest-macos-capture-signing.jsonl'), executable, String(pid ?? 0),
          String(observedAtMs), trigger], {
          env: { ...process.env, NODE_OPTIONS: '' }, detached: true, stdio: 'ignore',
        });
        helper.once('error', () => record('capture signing unavailable', { pid, observedAtMs }));
        helper.unref();
      } catch { record('capture signing unavailable', { pid, observedAtMs }); }
    });
  } catch { /* Diagnostics must never affect capture termination. */ }
}

function requestHold(executable, pid, observedAtMs, holdMs) {
  try {
    record('capture hold requested', { pid, observedAtMs, holdMs });
    const helper = spawn(process.execPath, [fileURLToPath(new URL('./ci-macos-browser-hold.mjs', import.meta.url)),
      join(dirname(log), 'vitest-macos-capture-hold.jsonl'), executable, String(pid), String(process.pid),
      String(observedAtMs), String(holdMs)], { env: { ...process.env, NODE_OPTIONS: '' }, detached: true, stdio: 'ignore' });
    helper.once('error', () => record('capture hold unavailable', { pid, observedAtMs, holdMs }));
    helper.unref();
  } catch { record('capture hold unavailable', { pid, observedAtMs, holdMs }); }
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
        const browser = process.platform === 'darwin' ? macBrowserBundle(options.file) : null;
        record('capture spawn', { pid, pgid: options.detached ? pid : parentGroup,
          detached: Boolean(options.detached), executable: browser?.name });
        if (browser && pid === null) requestSigning(options.file, pid, Date.now(), 'spawn-failed');
        const profile = options.args.find(arg => typeof arg === 'string' && arg.startsWith('--user-data-dir='));
        if (browser && pid !== null && profile) {
          watchCaptureStartup(this, profile.slice('--user-data-dir='.length),
            (observedAtMs, holdMs) => requestHold(options.file, pid, observedAtMs, holdMs));
        }
        this.once('exit', (code, signal) => {
          const observedAtMs = Date.now();
          // A test wrapper may replace the structured startup error before
          // it reaches the HTTP response. Read just the pipe counter at exit.
          record('capture exit', { pid, code, signal, stderrBytes: this.stderr?.bytesRead ?? null });
          if (!browser) return;
          // Start the signing check immediately on a SIGKILL. Other startup
          // failures lack the endpoint file when our exit listener runs,
          // before the capture's awaited profile cleanup can remove it.
          if (signal === 'SIGKILL') requestSigning(options.file, pid, observedAtMs, 'SIGKILL');
          else {
            if (profile) void access(join(profile.slice('--user-data-dir='.length), 'DevToolsActivePort'))
              .catch(() => requestSigning(options.file, pid, observedAtMs, 'no-endpoint'));
          }
        });
      }
    } catch { /* Diagnostics must not change a successful spawn. */ }
    return result;
  };
}
