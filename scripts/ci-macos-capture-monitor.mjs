/** Own the direct tracer invocation and its unprivileged output filter. */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';

// The isolated macOS step has a 23-minute cap; allow two minutes for setup
// and reporting. The tracer itself must also have this independent limit.
const lifetimeMs = 25 * 60_000;
const filterPath = fileURLToPath(new URL('./ci-macos-capture-filter.mjs', import.meta.url));

function closed(child) {
  child.on('error', () => { /* No raw tool errors in CI. */ });
  return new Promise(done => child.once('close', done));
}

function signalOwned(child, signal) {
  if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    try { child.kill(signal); } catch { /* Await the independently bounded command. */ }
  }
}

export async function superviseTracer({ state, name, signals, command, args, limitMs = lifetimeMs }) {
  let output, tracer, filter, timer, poll;
  let tracerClosed = Promise.resolve(), filterClosed = Promise.resolve();
  let stopping = false;
  const stop = () => {
    if (tracer && !stopping) {
      stopping = true;
      // Because this is our own child handle, we can request TERM even if
      // the privileged tracer's ancestry could not be established. sudo
      // relays catchable signals to its command when it runs a child.
      signalOwned(tracer, 'SIGTERM');
    }
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    output = openSync(signals, 'w');
    filter = spawn(process.execPath, [filterPath, name], { stdio: ['pipe', output, 'ignore'] });
    filterClosed = closed(filter);
    filter.stdin.on('error', stop);
    tracer = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    tracerClosed = closed(tracer);
    tracer.stdout.on('error', stop);
    tracer.stdout.pipe(filter.stdin);
    void filterClosed.then(stop);
    // Publish the direct invocation PID before any external process walk.
    writeFileSync(join(state, 'invocation.tmp'), `${tracer.pid ?? 0} ${name}\n`);
    renameSync(join(state, 'invocation.tmp'), join(state, 'invocation'));
    timer = setTimeout(stop, limitMs);
    poll = setInterval(() => { if (existsSync(join(state, 'stop'))) stop(); }, 100);
    await tracerClosed;
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
    stop();
    await tracerClosed;
    // The filter normally drains to EOF. Bound its drain even if it stalls.
    filter?.stdin.end();
    const drain = setTimeout(() => signalOwned(filter, 'SIGKILL'), 2_000);
    await filterClosed;
    clearTimeout(drain);
    if (output !== undefined) closeSync(output);
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    // A controller may remove the state only after both close events.
    writeFileSync(join(state, 'done'), 'complete\n');
  }
}

// Only WNOHANG (bit 0) rules out blocking. Selector zero is valid, so
// track an outstanding call separately from its signed target.
const waitProbes = `
    syscall::wait4:entry, syscall::wait4_nocancel:entry
    /execname == "Google Chrome for Testing" && (arg2 & 1) == 0/ {
      self->waiting = 1;
      self->child = (int)arg0;
      printf("wait4-entry\\t%d\\t%d\\t%d\\n", pid, self->child, walltimestamp / 1000000);
    }
    syscall::wait4:return, syscall::wait4_nocancel:return /self->waiting/ {
      printf("wait4-return\\t%d\\t%d\\t%d\\n", pid, self->child, walltimestamp / 1000000);
      self->waiting = 0;
      self->child = 0;
    }`;

function tracerArguments(name, mode) {
  // Both programs require the signal probe and their own expiry timer,
  // which must still fire if the supervisor exits.
  if (name === 'dtrace') return ['-n', '/usr/sbin/dtrace', '-q', '-n', `
    dtrace:::BEGIN { started = timestamp; printf("ready\\n"); }
    profile:::tick-1sec /timestamp - started >= ${lifetimeMs * 1_000_000}/ { exit(0); }
    ${mode === 'signals-only' ? '' : waitProbes}
    proc:::signal-send /args[2] == 9 || args[2] == 15/ {
      printf("%d\\t%s\\t%d\\t%d\\t%s\\n", pid, execname, args[1]->pr_pid, args[2],
        stringof(args[1]->pr_fname));
    }`];
  // eslogger has no native time limit. sudo's own command timeout applies
  // even if the supervisor is gone. If policy disallows it, sudo refuses
  // to launch eslogger; never fall back to an unlimited privileged process.
  if (name === 'eslogger') return ['-n', '-T', String(lifetimeMs / 1000), '/usr/bin/eslogger', 'signal'];
  throw new Error('Unknown tracer.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , state, name, signals, mode] = process.argv;
  try {
    await superviseTracer({ state, name, signals, command: '/usr/bin/sudo', args: tracerArguments(name, mode) });
  } catch { process.exitCode = 1; }
}
