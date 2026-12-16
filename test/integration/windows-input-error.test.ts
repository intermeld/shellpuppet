/**
 * A failed write on a live Windows terminal's pipes must not take the daemon
 * down. node-pty 1.2.0-beta.18 listens for no error on the socket it writes
 * input through, and throws an output-socket error while its own handler is
 * the socket's only listener, so each would be an uncaught exception; a
 * worker error after it has connected is swallowed, so the listener here is
 * what records it. The input pipe refuses a write once
 * the console host has closed its end (`write EAGAIN`): the last test makes
 * that happen for real by ending the session's own console host. The others
 * emit the errors libuv and the worker would deliver, on the session's own
 * objects, and check that input after a failed input pipe is refused, not
 * lost, over the API and in the viewer. A failed output socket closes the
 * terminal with an exit that carries no code while the program runs on; the
 * session ends that program at once, and says in true words why it ended.
 */

import { execFile } from 'node:child_process';
import type * as net from 'node:net';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionManager } from '../../src/core/manager.js';
import { compilePolicy } from '../../src/core/policy.js';
import { SessionInputFailedError, TREE_KILL_TIMEOUT_MS, taskkillTrees } from '../../src/core/session.js';
import type { Session, TreeKiller } from '../../src/core/session.js';
import type { Logger } from '../../src/core/types.js';
import { CONSOLE_HOST_QUERY_TIMEOUT_MS, endConsoleHostProcess, listConsoleHosts } from '../../src/core/windowsConsoleHost.js';
import type { ConsoleHostProcess } from '../../src/core/windowsConsoleHost.js';
import type { Auditor } from '../../src/daemon/audit.js';
import { captureViewer } from './browserCapture.js';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { api, connectWs, eventually, interactiveShell, processAlive, removeTempHome, startTestDaemon } from './helpers.js';
import type { TestDaemon } from './helpers.js';

const managers: SessionManager[] = [];
const daemons: TestDaemon[] = [];
afterEach(async () => {
  while (managers.length > 0) await managers.pop()?.killAll();
  // Each test owns one manager or one in-process daemon. Stop the latter
  // directly so its bounded tree kill and host sweep do not have to wait
  // for the test helper's HTTP list and DELETE requests first.
  for (const { daemon, home } of daemons.splice(0)) {
    try {
      await daemon.stop();
    } finally {
      removeTempHome(home);
    }
  }
});

type Warning = { message: string; meta?: Record<string, unknown> };

function managerWithLog(): { manager: SessionManager; warnings: Warning[] } {
  const warnings: Warning[] = [];
  const ignore = (): void => undefined;
  const logger: Logger = { debug: ignore, info: ignore, error: ignore, warn: (message, meta) => warnings.push({ message, meta }) };
  const manager = new SessionManager(compilePolicy(undefined), logger);
  managers.push(manager);
  return { manager, warnings };
}

type Agent = {
  inSocket?: NodeJS.EventEmitter;
  outSocket?: net.Socket;
  exitCode?: number;
  _conoutSocketWorker?: { _worker?: NodeJS.EventEmitter };
};
function agentOf(session: Session): Agent {
  const agent = (session as unknown as { pty: { _agent?: Agent } }).pty._agent;
  if (agent === undefined) throw new Error('no Windows agent on this terminal');
  return agent;
}

function refusal(): Error {
  return Object.assign(new Error('write EAGAIN'), { code: 'EAGAIN', errno: -4088, syscall: 'write' });
}

/** A logger that keeps every line, at every level. */
function recordingLogger(): { logger: Logger; entries: Warning[] } {
  const entries: Warning[] = [];
  const keep = (message: string, meta?: Record<string, unknown>): void => {
    entries.push({ message, meta });
  };
  return { logger: { debug: keep, info: keep, warn: keep, error: keep }, entries };
}

/** Start the platform's shell on a test daemon; its id. */
async function startShell(td: TestDaemon): Promise<string> {
  const started = await api(td.port, td.token, '/sessions', { body: { ...interactiveShell(), cols: 80, rows: 24 } });
  expect(started.status).toBe(200);
  return String(started.body['id']);
}

function sessionOf(td: TestDaemon, id: string): Session {
  const session = (td.daemon as unknown as { manager: SessionManager }).manager.get(id);
  if (session === undefined) throw new Error(`no session ${id}`);
  return session;
}

/** End the session's output socket with an error that is not EIO, as a dying output worker does. */
function failOutput(session: Session): void {
  const output = agentOf(session).outSocket;
  if (output === undefined) throw new Error('no output socket');
  output.destroy(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', errno: -4077, syscall: 'read' }));
}

// A tree walk can use its full allowance before node-pty records the exit.
const OUTPUT_EXIT_MS = TREE_KILL_TIMEOUT_MS + 5_000;

/**
 * Open the session's viewer page in headless Chromium and read its hint line:
 * once it contains `expected`, or 15 s after the page shows its identity bar,
 * which it does once its socket is open. With `type`, the page types a key a
 * second meanwhile, as a person would; with `readOnly` it opens a watch-only
 * link, whose bytes the daemon drops before it would answer them.
 * `whenWatching` runs once the page is one of the session's watchers.
 */
async function viewerHint(
  browser: string,
  td: TestDaemon,
  session: Session,
  options: { expected: string; type?: boolean; readOnly?: boolean; whenWatching?: () => void },
): Promise<string> {
  const minted = await api(td.port, td.token, `/sessions/${session.id}/viewer`, {
    body: { readOnly: options.readOnly === true },
  });
  expect(minted.status).toBe(200);
  const capture = captureViewer({
    browser,
    viewerUrl: String(minted.body['viewerUrl']),
    width: 900,
    height: 600,
    drive: true,
    timeoutMs: 60_000,
    probe: `(() => {
      const hint = document.getElementById('mode-hint');
      const identity = document.getElementById('identity');
      const typing = document.querySelector('.xterm-helper-textarea');
      if (!hint || !identity || !typing || identity.hidden) return null;
      const st = (window.__probe = window.__probe || { since: Date.now(), at: 0 });
      if (hint.textContent.includes(${JSON.stringify(options.expected)}) || Date.now() - st.since > 15000) {
        return hint.textContent;
      }
      if (${String(options.type === true)} && Date.now() - st.at >= 1000) {
        st.at = Date.now();
        typing.dispatchEvent(new InputEvent('input', { data: 'a', inputType: 'insertText' }));
      }
      return null;
    })()`,
  });
  if (options.whenWatching !== undefined) {
    // Surface a failed navigation immediately if there can be no watcher.
    await Promise.race([eventually(() => session.watchers > 0, 30_000, 50, 'viewer stream to attach'),
      capture.then(() => { throw new Error('viewer finished before its stream attached'); })]);
    options.whenWatching();
  }
  return String((await capture).probe);
}

// One successful CIM query took 109 s on a loaded Windows host.
const OWNED_HOSTS_MS = 120_000;
const REAL_REFUSAL_ATTEMPTS = 3;
const REAL_REFUSAL_OUTPUT_MS = 15_000;
const REAL_REFUSAL_RACE_MS = 25_000;
const REAL_REFUSAL_EXIT_MS = 5_000;
const REAL_REFUSAL_WARNING_MS = 500;
const REAL_REFUSAL_SCHEDULING_MARGIN_MS = 60_000;
const REAL_REFUSAL_TEST_MS = REAL_REFUSAL_ATTEMPTS * (
  CONSOLE_HOST_QUERY_TIMEOUT_MS + REAL_REFUSAL_OUTPUT_MS + OWNED_HOSTS_MS +
  REAL_REFUSAL_RACE_MS + REAL_REFUSAL_EXIT_MS + REAL_REFUSAL_WARNING_MS
) + REAL_REFUSAL_SCHEDULING_MARGIN_MS;

/**
 * Only an exclusion list. Listing by name is much cheaper than a second
 * CIM query. A reused id can only exclude a host, never authorise a kill.
 */
async function existingConsoleHosts(): Promise<Set<number>> {
  const start = performance.now();
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "[Diagnostics.Process]::GetProcessesByName('conhost') | ForEach-Object { $_.Id }",
  ].join('\n');
  try {
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: CONSOLE_HOST_QUERY_TIMEOUT_MS });
    const ids = stdout.trim() === '' ? [] : stdout.trim().split(/\s+/).map(Number);
    if (ids.every(pid => Number.isInteger(pid) && pid > 0)) return new Set(ids);
  } catch {
    // Fail before creating a shell if the exclusion list is unavailable.
  }
  throw new Error(`Could not list existing console hosts before shell start in ${Math.round(performance.now() - start)} ms`);
}

/** A busy machine can cancel a CIM query. All attempts share one deadline. */
async function consoleHosts(): Promise<ConsoleHostProcess[]> {
  const start = performance.now();
  const deadline = start + OWNED_HOSTS_MS;
  let attempts = 0;
  while (attempts < 3) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) break;
    attempts++;
    try {
      const hosts = await listConsoleHosts(process.pid, remaining);
      if (performance.now() >= deadline) break;
      return hosts.filter(host => host.parentPid === process.pid && host.pid > 0 && host.name.toLowerCase() === 'conhost.exe');
    } catch {
      // Never use a partial list to decide which host to end.
    }
  }
  const elapsed = Math.round(performance.now() - start);
  throw new Error(`Could not list the worker's console hosts after shell start (attempts ${attempts}, elapsed ${elapsed} ms)`);
}

describe.skipIf(process.platform !== 'win32')('a failed write on a Windows terminal', () => {
  it('is taken by the session when its input is refused, logged once, and leaves its neighbour running', async () => {
    const { manager, warnings } = managerWithLog();
    const refused = manager.create({ ...interactiveShell(), cols: 80, rows: 24 });
    const neighbour = manager.create({ ...interactiveShell(), cols: 80, rows: 24 });
    const input = agentOf(refused).inSocket;
    if (input === undefined) throw new Error('no input socket');

    // With no listener, emit('error') throws the error back at its caller.
    expect(() => input.emit('error', refusal())).not.toThrow();
    expect(() => input.emit('error', refusal())).not.toThrow();

    const reports = warnings.filter((w) => w.message === 'session input failed');
    expect(reports).toHaveLength(1);
    expect(reports[0]?.meta).toMatchObject({ id: refused.id, error: 'Error: write EAGAIN' });

    // The neighbour still takes input and shows its output.
    await neighbour.write('echo still-here\r');
    await eventually(() => neighbour.getScreen().includes('still-here'));
  }, 60_000);

  it('is taken by the session when the output worker fails, and input still goes in', async () => {
    const { manager, warnings } = managerWithLog();
    const session = manager.create({ ...interactiveShell(), cols: 80, rows: 24 });
    const worker = agentOf(session)._conoutSocketWorker?._worker;
    if (worker === undefined) throw new Error('no output worker');

    expect(() => worker.emit('error', refusal())).not.toThrow();
    expect(warnings.filter((w) => w.message === 'session output failed')).toHaveLength(1);
    // Only the input pipe failing refuses input.
    await expect(session.write('echo still-typed\r')).resolves.toBeTypeOf('string');
  }, 60_000);

  it('is taken by the session when its output socket fails, with node-pty listening on it too', async () => {
    const { manager, warnings } = managerWithLog();
    const session = manager.create({ ...interactiveShell(), cols: 80, rows: 24 });
    // Output arrives only once the socket has connected, and node-pty puts
    // its own handler on the socket then. That handler throws any error but
    // EIO while it is the socket's only 'error' listener.
    await eventually(() => session.getScreen().trim() !== '');
    const output = agentOf(session).outSocket;
    if (output === undefined) throw new Error('no output socket');

    expect(() => output.emit('error', refusal())).not.toThrow();
    expect(warnings.filter((w) => w.message === 'session output failed')).toHaveLength(1);
  }, 60_000);

  it('refuses input once its input pipe has failed, rather than losing it', async () => {
    const { manager } = managerWithLog();
    const session = manager.create({ ...interactiveShell(), cols: 80, rows: 24 });
    const input = agentOf(session).inSocket;
    if (input === undefined) throw new Error('no input socket');

    input.emit('error', refusal());
    await expect(session.write('echo lost\r')).rejects.toThrow(
      /^Session s\d+'s input pipe has failed \(Error: write EAGAIN\), .*Kill the session and start it again\.$/,
    );
    // And every write after it, not only the first.
    await expect(session.write('echo lost\r')).rejects.toMatchObject({ name: 'SessionInputFailedError' });
  }, 60_000);

  it('refuses the rest of a long write when the input pipe fails part-way through it', async () => {
    const { manager } = managerWithLog();
    const session = manager.create({ ...interactiveShell(), cols: 80, rows: 24 });
    await eventually(() => session.getScreen().trim() !== '');
    const input = agentOf(session).inSocket;
    if (input === undefined) throw new Error('no input socket');
    // The pipe fails as the first piece goes in, as a refused write reports
    // itself after the write.
    const pty = (session as unknown as { pty: { write(data: string): void } }).pty;
    const write = pty.write.bind(pty);
    let pieces = 0;
    pty.write = (data: string): void => {
      pieces += 1;
      write(data);
      if (pieces === 1) input.emit('error', refusal());
    };

    await expect(session.write(`echo ${'x'.repeat(3_000)}`)).rejects.toMatchObject({ name: 'SessionInputFailedError' });
    expect(pieces).toBe(1);
  }, 60_000);

  it('answers input and keys with a 409 over HTTP once its input pipe has failed', async () => {
    const td = await startTestDaemon();
    daemons.push(td);
    const id = await startShell(td);
    const input = agentOf(sessionOf(td, id)).inSocket;
    if (input === undefined) throw new Error('no input socket');

    input.emit('error', refusal());
    const typed = await api(td.port, td.token, `/sessions/${id}/input`, { body: { data: 'echo lost\r' } });
    expect(typed.status).toBe(409);
    expect(String(typed.body['error'])).toBe(
      `Session ${id}'s input pipe has failed (Error: write EAGAIN), so input cannot reach its program. ` +
        'Kill the session and start it again.',
    );
    const pressed = await api(td.port, td.token, `/sessions/${id}/key`, { body: { key: 'enter' } });
    expect(pressed.status).toBe(409);
    expect(String(pressed.body['error'])).toBe(String(typed.body['error']));
  }, 60_000);

  it('tells a viewer once that its input has failed, and writes, audits and logs none of its keys', async () => {
    const { logger, entries } = recordingLogger();
    const audited: string[] = [];
    const audit: Auditor = { captureContent: false, record: (_actor, action) => audited.push(action) };
    const td = await startTestDaemon({ logger, audit });
    daemons.push(td);
    const id = await startShell(td);
    const session = sessionOf(td, id);
    await eventually(() => session.getScreen().trim() !== '');
    const viewer = await connectWs(td.port, id, td.token);
    const input = agentOf(session).inSocket;
    if (input === undefined) throw new Error('no input socket');

    input.emit('error', refusal());
    const auditedBefore = audited.length;
    const sourcesBefore = viewer.controls().filter((control) => control['type'] === 'input-source').length;
    for (const key of ['a', 'b', 'c']) viewer.ws.send(key);
    await eventually(
      () =>
        viewer.controls().some((control) => control['type'] === 'input-refused') ||
        entries.filter((entry) => entry.message === 'viewer input failed').length === 3,
      5_000,
    );
    // Time for any further frame or log line to arrive.
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(viewer.controls().filter((control) => control['type'] === 'input-refused')).toEqual([
      { type: 'input-refused', reason: 'input-failed' },
    ]);
    expect(audited.slice(auditedBefore)).toEqual([]);
    expect(viewer.controls().filter((control) => control['type'] === 'input-source')).toHaveLength(sourcesBefore);
    expect(entries.filter((entry) => entry.message === 'viewer input failed')).toEqual([]);
    expect(session.exited).toBe(false);

    // A viewer that joins afterwards is told as it connects, before it types.
    const joined = await connectWs(td.port, id, td.token);
    const identities = [viewer, joined].map((client) =>
      client.controls().find((control) => control['type'] === 'identity'),
    );
    expect(identities.map((identity) => identity?.['inputFailed'])).toEqual([false, true]);
    viewer.close();
    joined.close();
  }, 60_000);

  it("shows a person who opens the viewer afterwards that the session's input has failed, before they type", async (context) => {
    const browser = await findBrowser();
    if (browser === null) {
      context.skip();
      return;
    }
    const td = await startTestDaemon();
    daemons.push(td);
    const id = await startShell(td);
    const session = sessionOf(td, id);
    await eventually(() => session.getScreen().trim() !== '');
    const input = agentOf(session).inSocket;
    if (input === undefined) throw new Error('no input socket');
    input.emit('error', refusal());

    // A watch-only link: the page's automatic replies to the program, such as
    // a focus report, are dropped unanswered, so only joining can tell it.
    const hint = await viewerHint(browser, td, session, { expected: 'input has failed', readOnly: true });
    expect(hint).toBe("this session's input has failed; kill it and start it again");
  }, 120_000);

  it("shows the person typing at the viewer that the session's input has failed", async (context) => {
    const browser = await findBrowser();
    if (browser === null) {
      context.skip();
      return;
    }
    const td = await startTestDaemon();
    daemons.push(td);
    const id = await startShell(td);
    const session = sessionOf(td, id);
    await eventually(() => session.getScreen().trim() !== '');
    const input = agentOf(session).inSocket;
    if (input === undefined) throw new Error('no input socket');

    // The pipe fails once the page is watching, so only its typing tells it.
    const hint = await viewerHint(browser, td, session, {
      expected: 'input has failed',
      type: true,
      whenWatching: () => input.emit('error', refusal()),
    });
    expect(hint).toBe("this session's input has failed; kill it and start it again");
  }, 120_000);

  it('ends the program of a session whose output failed at once, with a tree kill, and says so once', async () => {
    const { logger, entries } = recordingLogger();
    const walked: number[][] = [];
    const treeKiller: TreeKiller = (pids) => {
      walked.push([...pids]);
      return taskkillTrees(pids);
    };
    const manager = new SessionManager(compilePolicy(undefined), logger, { treeKiller });
    managers.push(manager);
    const session = manager.create({ ...interactiveShell(), cols: 80, rows: 24 });
    await eventually(() => session.getScreen().trim() !== '');
    const pid = session.pid;

    // node-pty then closes the terminal and reports an exit with no code, and
    // the program would run on where nobody can read or type into it. The
    // code the exit reports is read from the exit itself: the session ends the
    // program at once, so node-pty may record its code before a poll looks.
    const reported = new Promise<number | null>((resolve) => session.onExit(resolve));
    failOutput(session);
    expect(await reported).toBeNull();
    // Nothing kills it here but the session itself.
    await eventually(() => !processAlive(pid), 30_000).catch(() => undefined);

    expect(processAlive(pid)).toBe(false);
    expect(walked).toEqual([[pid]]);
    expect(entries.filter((entry) => entry.message === 'session output failed: ending its program')).toHaveLength(1);
    // node-pty records the code of the program the session ended, which then
    // counts as ended; the session still reports no code of its own.
    await eventually(() => session.programEnded, 30_000);
    expect(agentOf(session).exitCode).not.toBeUndefined();
    expect(session.exitCode).toBeNull();
  }, 120_000);

  it('leaves out of the shutdown tree kill a program whose output failed, once node-pty has seen it end', async () => {
    const { logger } = recordingLogger();
    const walked: number[][] = [];
    const treeKiller: TreeKiller = (pids) => {
      walked.push([...pids]);
      return taskkillTrees(pids);
    };
    const manager = new SessionManager(compilePolicy(undefined), logger, { treeKiller });
    managers.push(manager);
    const session = manager.create({ ...interactiveShell(), cols: 80, rows: 24 });
    await eventually(() => session.getScreen().trim() !== '');
    const pid = session.pid;
    const agent = agentOf(session);
    failOutput(session);

    // The session ends the program, and node-pty records its code. Its pid is
    // free from then on, for Windows to give to another process.
    await eventually(() => agent.exitCode !== undefined, OUTPUT_EXIT_MS, 100,
      'node-pty to record the program exit after output failed and before shutdown');

    await manager.killAll();
    expect(walked).toEqual([[pid]]);
  }, 60_000);

  it('tells the viewer and the API in true words that a session ended because its output failed', async () => {
    const td = await startTestDaemon();
    daemons.push(td);
    const id = await startShell(td);
    const session = sessionOf(td, id);
    await eventually(() => session.getScreen().trim() !== '');
    const viewer = await connectWs(td.port, id, td.token);

    failOutput(session);
    const exited = await viewer.waitForControl((control) => control['type'] === 'exited', 10_000);
    await viewer.waitForData('[session ended', 5_000).catch(() => undefined);
    // The session ends the program at once, and node-pty then records that
    // program's code: what a person reads must not change when it does.
    await eventually(() => !processAlive(session.pid), 30_000);
    await eventually(() => agentOf(session).exitCode !== undefined, 30_000);
    const typed = await api(td.port, td.token, `/sessions/${id}/input`, { body: { data: 'x' } });
    const listed = await api(td.port, td.token, '/sessions', { method: 'GET' });

    expect(exited).toEqual({ type: 'exited', exitCode: null });
    expect(viewer.received()).toContain('[session ended: its output failed]');
    expect(typed.status).toBe(409);
    expect(String(typed.body['error'])).toBe(
      `Session ${id} has ended (its output failed) and no longer accepts input or geometry changes.`,
    );
    const summary = (listed.body['sessions'] as Array<Record<string, unknown>>).find((s) => s['id'] === id);
    expect(summary).toMatchObject({ exited: true, exitCode: null });
    viewer.close();
  }, 60_000);

  it('shows a person at the viewer that the session ended because its output failed', async (context) => {
    const browser = await findBrowser();
    if (browser === null) {
      context.skip();
      return;
    }
    const td = await startTestDaemon();
    daemons.push(td);
    const id = await startShell(td);
    const session = sessionOf(td, id);
    await eventually(() => session.getScreen().trim() !== '', 15_000, 100, 'the viewer shell to produce output');

    const hint = await viewerHint(browser, td, session, {
      expected: 'output failed',
      whenWatching: () => failOutput(session),
    });
    expect(hint).toBe('the session has ended: its output failed; it no longer accepts input');

    // The hint can arrive while the tree walk is still running. Check that
    // the output failure itself ends the program before shutdown can help.
    await eventually(() => session.programEnded && !processAlive(session.pid), OUTPUT_EXIT_MS, 100,
      'the failed output session to end its program and node-pty to record the exit');
  }, 120_000);

  // Every attempt gets fresh host queries, shell output, a race, an exit
  // wait and a warning check. The test limit also allows for scheduling.
  it('takes a real refusal, once the console host has gone', async () => {
    const { manager, warnings } = managerWithLog();
    const counts: string[] = [];
    for (let attempt = 1; attempt <= REAL_REFUSAL_ATTEMPTS; attempt++) {
      const before = await existingConsoleHosts();
      const session = manager.create({ ...interactiveShell(), cols: 80, rows: 24 });
      await eventually(() => session.getScreen().trim() !== '', REAL_REFUSAL_OUTPUT_MS, 100,
        'the shell to produce output before ending its console host');
      const added = (await consoleHosts()).filter((host) => !before.has(host.pid));
      expect(added.length, 'new console hosts owned by the test worker').toBe(1);
      expect(session.programEnded).toBe(false);

      // Ending this session's identity-checked console host closes its end
      // of the input pipe. Writes race the exit node-pty reports soon after.
      const host = added[0]!;
      let hostEnded = false;
      let writeAttemptsAfterHostEnded = 0;
      let refusedAfterHostEnded = 0;
      const pending: Promise<void>[] = [];
      const ending = endConsoleHostProcess(host.pid, host.creationTime);
      void ending.catch(() => undefined); // await below still reports a checked-kill failure
      const until = Date.now() + REAL_REFUSAL_RACE_MS; // checked PowerShell end may take up to 20 s
      // Start writes while the checked handle is being opened and used. The
      // PowerShell promise can settle after node-pty's exit notification, so
      // observe the host process itself during the race.
      while (Date.now() < until && refusedAfterHostEnded === 0) {
        if (!hostEnded && !processAlive(host.pid)) hostEnded = true;
        if (hostEnded && session.exited) break;
        const afterEnd = hostEnded;
        if (afterEnd) writeAttemptsAfterHostEnded++;
        pending.push(session.write('\x1b[O').then(() => undefined, (error: unknown) => {
          if (afterEnd && error instanceof SessionInputFailedError) refusedAfterHostEnded++;
        }));
        await new Promise((resolve) => setImmediate(resolve));
      }
      await ending;
      await Promise.all(pending);
      await eventually(() => session.exited, REAL_REFUSAL_EXIT_MS, 50,
        'the shell to exit after its console host was ended');
      await new Promise((resolve) => setTimeout(resolve, REAL_REFUSAL_WARNING_MS));
      const count = `attempt ${attempt}: writes=${pending.length}, after-end writes=${writeAttemptsAfterHostEnded}, input-failed refusals=${refusedAfterHostEnded}`;
      counts.push(count);
      process.stdout.write(`real refusal ${count}\n`);
      expect(warnings.filter((w) => w.message === 'session input failed' && w.meta?.['id'] === session.id).length).toBeLessThanOrEqual(1);
      if (writeAttemptsAfterHostEnded > 0 && refusedAfterHostEnded > 0) return;
    }
    expect.fail(`No post-end input refusal in ${REAL_REFUSAL_ATTEMPTS} attempts: ${counts.join('; ')}`);
  }, REAL_REFUSAL_TEST_MS);
});
