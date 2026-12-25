/**
 * A picture of the viewer, as a browser draws it (design §5).
 *
 * The daemon's text snapshot is what the agent reads; the viewer is what the
 * human sees, and the two can disagree: when the renderer is right and only
 * the page is wrong, no text tool can tell. This module opens the real viewer
 * page in the same Chromium the isolated viewer window uses, headless, drives
 * it over the DevTools protocol and returns the pixels plus the text of each
 * row xterm drew. It uses the WebSocket client the daemon already depends on,
 * and no bundled browser (viewerLauncher.ts says why).
 *
 * The page is opened in capture mode (`capture=1`): chrome hidden, the grid
 * held at the daemon's geometry, never a resize sent and a flag raised once
 * the first snapshot has been drawn, which is what this waits on. A
 * screenshot must not change what the program sees.
 *
 * Daemon-side only; logging through the injected logger.
 */

import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import WebSocket from 'ws';
import { NULL_LOGGER } from '../core/types.js';
import type { Logger } from '../core/types.js';
import { observedProcessExit } from './liveness.js';
import { QUIET_BROWSER_SWITCHES } from './viewerLauncher.js';

interface PageSetup {
  url: string;
  viewport?: { width: number; height: number };
  beforeNavigateScript?: string;
  beforeNavigate?: (page: {
    send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
    onEvent: (method: string, listener: (params: Record<string, unknown>) => void) => () => void;
  }) => Promise<void>;
  cpuThrottlingRate?: number;
  newWindow?: boolean;
}

interface CaptureTarget {
  targetId: string;
  sessionId: string;
}

export interface CaptureOptions {
  /** A Chromium-family binary, as `findBrowser()` reports it. */
  browser: string;
  /** The viewer URL, viewer grant included. Capture mode is added here. */
  viewerUrl: string;
  /** Browser window size in CSS pixels; the grid scales its font to fill it. */
  width: number;
  height: number;
  /** Viewport rows the reasoning filter hid; covered before the picture is taken. */
  hiddenRows?: readonly number[];
  /** Capture budget, starting at readiness if the interaction has its own setup budget. */
  timeoutMs?: number;
  /** Give a driven page a separate launch, navigation and readiness budget. */
  setupTimeoutMs?: number;
  /**
   * Open the page as a viewer that may drive the grid, as a human's window
   * does, rather than in capture mode. Readiness is then the probe below,
   * which such a call should always give.
   */
  drive?: boolean;
  /** Test-only: this local fixture can be loaded again before any interaction. */
  replayableFile?: boolean;
  /**
   * An expression evaluated in the page, whose value comes back as `probe`.
   * The picture waits for it to be truthy: after the first paint in capture
   * mode, as the whole of readiness when driving.
   */
  probe?: string;
  /** Script installed before navigation, for browser integration probes. */
  beforeNavigateScript?: string;
  /** Test-only DevTools setup before navigation, for network diagnostics. */
  beforeNavigate?: PageSetup['beforeNavigate'];
  /** Browser integration tests may slow the renderer to match CI runners. */
  cpuThrottlingRate?: number;
  /** A test-only expression read after a capture times out. */
  timeoutProbe?: string;
  /** Browser integration tests that need no pixels can finish at the probe. */
  probeOnly?: boolean;
  /** Test-only DevTools interaction after the readiness probe succeeds. */
  interact?: (page: {
    evaluate: (expression: string) => Promise<unknown>;
    openPage: (options: PageSetup) => Promise<CaptureTarget>;
    send: (method: string, params?: Record<string, unknown>, browserWideOrSession?: boolean | string) => Promise<unknown>;
    onEvent: (method: string, listener: (params: Record<string, unknown>) => void) => () => void;
  }) => Promise<unknown>;
  /**
   * The folder the capture's own browser profile is made in, created when
   * absent. The daemon passes `captureProfileRoot(home)`, which it sweeps of
   * leftovers; a direct caller that gives none gets the system's temporary
   * folder.
   */
  profileRoot?: string;
  logger?: Logger;
  /** Force the browser to stop when the daemon gives up its home. */
  stop?: AbortSignal;
  /** Test-only: receive bounded raw browser stderr for a private CI log. */
  onBrowserStartupStderr?: (tail: string) => void;
  /** Test-only: observe the browser process independently of its DevTools connection. */
  onBrowserSpawn?: (child: ChildProcess, profileDir: string) => void;
  /** Test-only: retain the setup failure that led to a replacement browser. */
  onBrowserRestart?: (failure: CaptureFailure) => void;
}

/**
 * A capture's browser profile is a fresh folder named with this prefix and
 * the six characters `mkdtemp` adds. A sweep removes only folders with
 * exactly that name, so it never touches anything ShellPuppet did not make.
 */
const PROFILE_PREFIX = 'shellpuppet-capture-';
const PROFILE_NAME = /^shellpuppet-capture-[A-Za-z0-9]{6}$/;
const BROWSER_PID = '.shellpuppet-browser.pid';

/** Where the daemon makes capture profiles: a folder of its own in its home. */
export function captureProfileRoot(home: string): string {
  return path.join(home, 'capture-profiles');
}

/**
 * When a profile folder that could not be removed as its capture ended is
 * tried again. On Windows a browser's last child processes can hold files in
 * it for a while after the browser itself has exited, longer under load.
 */
export const PROFILE_RETRY_DELAYS_MS = [30_000, 300_000];

/** Recursive removal took 150 s on a busy Windows host after the browser exited. */
const PROFILE_REMOVAL_WAIT_MS = 1_000;

/**
 * How old a leftover profile folder must be before a sweep removes it: far
 * longer than a capture can run (`MAX_CAPTURE_TIMEOUT_MS`, plus the wait for
 * the browser to exit), so a capture still running is never swept.
 */
export const STALE_PROFILE_AGE_MS = 10 * 60_000;

// A clock jump can age even a running capture. Remember our children and
// the result of the one ownership check for each ambiguous leftover.
const profileUsers = new Map<string, number[] | null>();
const PROFILE_GRACE_MS = 24 * 60 * 60_000;

/** Check the random folder name in Chromium's --user-data-dir argument.
 * This also covers interrupted writes and PID-only records from 0.5.28.
 * Only the first sweep after a day asks Windows for process information.
 * Subsequent sweeps use the existing signal-zero check on matching PIDs.
 */
function findProfileUsers(name: string): Promise<number[]> {
  const windows = process.platform === 'win32';
  const program = windows
    ? path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : '/bin/ps';
  const args = windows
    ? ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process -Filter "CommandLine LIKE \'%$env:SP_CAPTURE_NAME%\'" ' +
      '-Property ProcessId -ErrorAction Stop | ForEach-Object { $_.ProcessId }']
    : ['-axww', '-o', 'pid=,command='];
  return new Promise((resolve, reject) => {
    execFile(program, args, { windowsHide: true, timeout: 10_000, maxBuffer: 8 * 1024 * 1024,
      env: windows ? { ...process.env, SP_CAPTURE_NAME: name } : { LC_ALL: 'C' } }, (error, output) => {
      if (error) return reject(new Error('Could not list processes.', { cause: error }));
      if (!windows && !output.trim()) return reject(new Error('Missing process list.'));
      const rows = output.split(/\r?\n/).filter(row => windows ? !!row.trim() : row.includes(name));
      const pids = rows.map(row => Number(row.trim().split(/\s+/)[0]));
      if (pids.some(pid => !Number.isInteger(pid) || pid <= 0)) return reject(new Error('Invalid process list.'));
      resolve(pids);
    });
  });
}

/** A daemon can stop before its browser. A stored PID is only for a liveness check. */
async function profileMayBeInUse(dir: string): Promise<boolean> {
  const file = path.join(dir, BROWSER_PID);
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.size > 11) return true;
    const value = await fs.promises.readFile(file, 'utf8');
    const pid = Number(value);
    // Require the final newline so a partial write cannot identify a different PID.
    return !/^[1-9]\d*\n$/.test(value) || pid > 0x7fffffff || !observedProcessExit(pid, null);
  } catch (error) {
    // Profiles from earlier releases have no process record.
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/**
 * Remove a capture's profile folder. One that cannot be removed yet is tried
 * again after each of `retryDelaysMs`, on timers that never keep the process
 * alive, and one still there after the last is left for the sweep at the next
 * daemon start. Resolves with whether the first attempt removed it within
 * the capture's cleanup budget.
 */
export async function removeCaptureProfile(
  profileDir: string,
  logger: Logger,
  retryDelaysMs: readonly number[] = PROFILE_RETRY_DELAYS_MS,
  remove: (dir: string) => Promise<void> = async dir => {
    if (!fs.lstatSync(path.dirname(dir)).isDirectory()) throw new Error('Invalid capture profile root.');
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  },
): Promise<boolean> {
  const attempt = async (left: readonly number[]): Promise<boolean> => {
    try {
      await remove(profileDir);
      return true;
    } catch {
      const [delay, ...rest] = left;
      if (delay === undefined) {
        logger.warn('capture profile not removed; the next daemon start removes it');
        return false;
      }
      setTimeout(() => void attempt(rest), delay).unref();
      return false;
    }
  };
  // Only a failed removal schedules a retry. On timeout the first attempt
  // still owns the folder and can finish after the capture returns.
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      attempt(retryDelaysMs),
      new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => resolve('timeout'), PROFILE_REMOVAL_WAIT_MS);
      }),
    ]);
    if (result !== 'timeout') return result;
    logger.warn('capture profile removal still in progress', { timeoutMs: PROFILE_REMOVAL_WAIT_MS });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Remove the capture profiles left in `root`: only folders named as a capture
 * names them, and only those untouched for `minAgeMs`. `onSkipped` gives the
 * time when a recent or busy folder needs another check, so the daemon can return
 * for it. Resolves with how many were removed. Nothing here throws: a folder
 * that cannot be removed now is left for the next sweep.
 */
export async function sweepCaptureProfiles(
  root: string,
  logger: Logger,
  minAgeMs: number = STALE_PROFILE_AGE_MS,
  now: number = Date.now(),
  onSkipped?: (eligibleAt: number) => void,
): Promise<number> {
  let entries: fs.Dirent[];
  let parent: fs.Stats;
  try {
    parent = await fs.promises.lstat(root);
    if (!parent.isDirectory()) return 0;
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return 0; // No captures yet.
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !PROFILE_NAME.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    try {
      const folder = await fs.promises.lstat(dir);
      if (!folder.isDirectory()) continue;
      const { mtimeMs } = folder;
      if (now - mtimeMs < minAgeMs) {
        onSkipped?.(mtimeMs + minAgeMs);
        continue;
      }
      let users = profileUsers.get(dir);
      if (users === null) continue; // Failed lookup. Leave it for the next daemon start.
      if (!users && await profileMayBeInUse(dir)) {
        if (now - mtimeMs < PROFILE_GRACE_MS) {
          onSkipped?.(mtimeMs + PROFILE_GRACE_MS);
          continue;
        }
        profileUsers.set(dir, null);
        users = await findProfileUsers(entry.name);
        profileUsers.set(dir, users);
      }
      if (users?.some(pid => !observedProcessExit(pid, null))) {
        onSkipped?.(now + 5 * 60_000);
        continue;
      }
      // The process check can take seconds. Refuse a replacement or a fresh write.
      const current = await fs.promises.lstat(root);
      if (!current.isDirectory() || current.dev !== parent.dev || current.ino !== parent.ino) continue;
      const last = await fs.promises.lstat(dir);
      if (!last.isDirectory() || last.dev !== folder.dev || last.ino !== folder.ino || last.mtimeMs !== mtimeMs) continue;
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
      profileUsers.delete(dir);
      removed += 1;
    } catch {
      logger.warn('leftover capture profile not removed');
    }
  }
  if (removed > 0) logger.info('removed leftover capture profiles', { removed });
  return removed;
}

export interface Capture {
  png: Buffer;
  /** The picture's dimensions, read from the PNG itself. */
  width: number;
  height: number;
  /** What `probe` evaluated to, when one was given. */
  probe?: unknown;
  /**
   * The text of each viewport row as xterm drew it: right-trimmed, trailing
   * blank rows dropped. That is the same shape as the daemon snapshot's lines,
   * so the two can be compared directly.
   */
  rows: string[];
}

/**
 * Budget for a whole capture: starting the browser, connecting to DevTools,
 * loading the page, waiting for its first snapshot and the screenshot
 * itself. Cold starts dominate the figure and vary widely: a capture that
 * worked took 20.8 s on a cold Windows CI runner. So the default is 45 s,
 * about twice that.
 */
export const DEFAULT_CAPTURE_TIMEOUT_MS = 45_000;
/** The range a caller may ask for instead. */
export const MIN_CAPTURE_TIMEOUT_MS = 1_000;
export const MAX_CAPTURE_TIMEOUT_MS = 120_000;
const POLL_MS = 100;
const CREATE_TARGET_WAIT_MS = 5_000;
const BROWSER_GRACE_MS = 1_000;
const BROWSER_FORCE_EXIT_WAIT_MS = 2_000;
// Both signals request asynchronous termination of the same process on
// Windows. Under load, its exit event can arrive after the usual three seconds.
const WINDOWS_BROWSER_FORCE_EXIT_WAIT_MS = 9_000;

class CaptureTimeout extends Error {
  constructor(message: string, readonly method?: string, readonly durationMs?: number) { super(message); }
}
class DevToolsError extends Error {
  constructor(readonly method: string, readonly code: number | null, readonly durationMs: number,
    readonly remainingMs: number, readonly lostTarget: boolean, readonly lostContext: boolean) {
    super(`${method} returned a DevTools error after ${durationMs} ms (${remainingMs} ms remaining, code ${String(code)}).`);
  }
}

type RestartBlock = 'browser-exit-unconfirmed' | 'deadline-exhausted' | 'profile-cleanup-failed';

export class CaptureFailure extends Error {
  constructor(readonly stage: string, readonly method: string | undefined,
    readonly code: number | null, readonly elapsedMs: number, readonly remainingMs: number,
    readonly timings: Readonly<Record<string, number>>, readonly reason: string,
    diagnostics = '', restartBlocked?: RestartBlock, readonly browserStartup?: BrowserStartupDiagnostics) {
    super(`${reason}; capture stage=${stage}, elapsedMs=${elapsedMs}, remainingMs=${remainingMs}, ` +
      `method=${method ?? 'none'}, code=${String(code)}, timings=${JSON.stringify(timings)}` +
      (restartBlocked === undefined ? '' : `, restartBlocked=${restartBlocked}`) +
      (browserStartup === undefined ? '' : `, browserStartup=${JSON.stringify(browserStartup)}`) + diagnostics);
  }
}

export interface BrowserStartupDiagnostics {
  browserKind: 'chrome' | 'chromium' | 'edge' | 'brave' | 'vivaldi' | 'other';
  process: 'running' | 'exited' | 'spawn-failed';
  exitCode: number | null;
  signal: string | null;
  spawnErrorCode: string | null;
  profileEntries: number | null;
  profileMarkers: string[];
  portFile: 'absent' | 'empty' | 'malformed' | 'valid' | 'unreadable';
  stderrBytes: number;
  stderrTruncated: boolean;
  stderrHints: string[];
  stderrHintMs?: Record<string, number>;
  setupCommands?: SetupCommandTrace[];
}

interface SetupCommandTrace {
  method: string;
  startedMs: number;
  budgetMs: number;
  outcome: 'pending' | 'answered' | 'error' | 'timeout' | 'closed';
  durationMs?: number;
}

const STDERR_TAIL_BYTES = 8_192;
const PROFILE_MARKERS = ['DevToolsActivePort', 'SingletonLock', 'SingletonSocket', 'SingletonCookie',
  'Local State', 'Default', 'Crashpad'] as const;
const STDERR_HINTS: [string, RegExp][] = [
  ['profile-lock', /singleton|profile.*(?:lock|in use)/i],
  ['sandbox', /sandbox/i],
  ['gpu', /gpu|angle/i],
  ['keychain', /keychain|keyring/i],
  ['first-run', /first.run|first run/i],
  ['fonts', /fontconfig|font cache/i],
  ['shared-memory', /shared.memory|\/dev\/shm/i],
  ['dbus', /dbus|d-bus/i],
  ['crash-reporter', /crashpad|breakpad/i],
  ['permission', /permission denied|operation not permitted/i],
  ['resource', /out of memory|cannot allocate memory|resource temporarily unavailable/i],
  ['port-bind', /bind\(\).*fail|address already in use/i],
  ['fatal', /\bfatal\b|\bcheck failed\b/i],
];

function browserStartupDiagnostics(browser: string, profileDir: string, child: ChildProcess, stopped: boolean,
  spawnErrorCode: string | null, stderrBytes: number, stderrHintMs: Record<string, number>,
  setupCommands: SetupCommandTrace[]): BrowserStartupDiagnostics {
  let entries: string[] | null = null;
  try { entries = fs.readdirSync(profileDir).filter(name => name !== BROWSER_PID); }
  catch { /* The folder itself may be unavailable. */ }
  let portFile: BrowserStartupDiagnostics['portFile'] = 'absent';
  try {
    const data = fs.readFileSync(path.join(profileDir, 'DevToolsActivePort'), 'utf8');
    portFile = data.length === 0 ? 'empty' : /^\d{1,5}\r?\n\/devtools\/browser\//.test(data) ? 'valid' : 'malformed';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') portFile = 'unreadable';
  }
  const executable = path.basename(browser).toLowerCase();
  const browserKind = executable.includes('chromium') ? 'chromium'
    : executable.includes('chrome') ? 'chrome'
      : executable.includes('edge') || executable === 'msedge.exe' ? 'edge'
        : executable.includes('brave') ? 'brave'
          : executable.includes('vivaldi') ? 'vivaldi' : 'other';
  return {
    browserKind,
    process: child.pid === undefined ? 'spawn-failed' : stopped || child.exitCode !== null || child.signalCode != null ? 'exited' : 'running',
    exitCode: child.exitCode,
    signal: child.signalCode ?? null,
    spawnErrorCode,
    profileEntries: entries?.length ?? null,
    profileMarkers: PROFILE_MARKERS.filter(marker => entries?.includes(marker)),
    portFile,
    stderrBytes,
    stderrTruncated: stderrBytes > STDERR_TAIL_BYTES,
    stderrHints: STDERR_HINTS.map(([name]) => name).filter(name => Object.hasOwn(stderrHintMs, name)),
    stderrHintMs: { ...stderrHintMs },
    setupCommands: setupCommands.map(command => ({ ...command })),
  };
}

async function requireRemovedProfile(profileDir: string, logger: Logger, started: number,
  deadline: number, timings: Readonly<Record<string, number>>): Promise<void> {
  if (await removeCaptureProfile(profileDir, logger)) return;
  throw new CaptureFailure('profile cleanup', undefined, null, Date.now() - started,
    Math.max(0, deadline - Date.now()), timings,
    'The previous browser profile is still in use. Try the capture again.', '', 'profile-cleanup-failed');
}

/**
 * The smallest DevTools client this needs: request ids in, results out.
 * Exported for its unit test only.
 */
export class DevTools {
  private readonly events = new EventEmitter();
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { method: string; started: number; resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();

  constructor(
    private readonly ws: WebSocket,
    private deadline: number,
    private setupTrace?: { started: number; commands: SetupCommandTrace[] },
  ) {
    ws.on('message', (data: Buffer | string) => {
      let message: { id?: number; result?: unknown; error?: { code?: number; message?: string; data?: unknown };
        method?: string; sessionId?: string; params?: Record<string, unknown> };
      try {
        message = JSON.parse(String(data)) as typeof message;
      } catch {
        return;
      }
      if (typeof message.id !== 'number') {
        if (message.method) this.events.emit((message.sessionId ?? '') + ':' + message.method, message.params);
        return;
      }
      const waiter = this.pending.get(message.id);
      if (waiter === undefined) return;
      this.pending.delete(message.id);
      if (message.error !== undefined) {
        const returnedError = message.error as typeof message.error | null;
        const browserMessage = typeof returnedError?.message === 'string' ? returnedError.message : '';
        waiter.reject(new DevToolsError(waiter.method,
          Number.isInteger(returnedError?.code) ? returnedError!.code! : null,
          Date.now() - waiter.started, Math.max(0, this.deadline - Date.now()),
          /No target with given id|Session with given id not found|Target closed|Inspected target navigated or closed/i.test(browserMessage),
          /Execution context was destroyed|Cannot find context|Inspected target navigated or closed/i.test(browserMessage)));
      } else {
        waiter.resolve(message.result);
      }
    });
    ws.on('close', () => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error(`DevTools connection closed during ${waiter.method} after ` +
          `${String(Date.now() - waiter.started)} ms.`));
      }
      this.pending.clear();
    });
  }

  extendDeadline(ms: number): number {
    this.deadline = Date.now() + ms;
    return this.deadline;
  }

  finishSetup(): void {
    this.setupTrace = undefined;
  }

  onEvent(sessionId: string, method: string, listener: (params: Record<string, unknown>) => void): () => void {
    const key = sessionId + ':' + method;
    this.events.on(key, listener);
    return () => { this.events.off(key, listener); };
  }

  send<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string, deadline = this.deadline): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const started = Date.now();
      const budgetMs = Math.max(0, Math.min(deadline, this.deadline) - started);
      // Capture only protocol names and timings, never command parameters or
      // replies. Keep the first preparation and replacement in the same trace.
      const trace = this.setupTrace;
      const command: SetupCommandTrace | undefined = trace && trace.commands.length < 24 &&
        /^(?:Target\.(?:setDiscoverTargets|createTarget|attachToTarget|closeTarget)|Page\.(?:enable|bringToFront|addScriptToEvaluateOnNewDocument|navigate)|Emulation\.(?:setCPUThrottlingRate|setDeviceMetricsOverride)|Network\.enable)$/.test(method)
        ? { method, startedMs: started - trace.started, budgetMs, outcome: 'pending' } : undefined;
      if (command && trace) trace.commands.push(command);
      const record = (outcome: SetupCommandTrace['outcome']) => {
        if (command) {
          command.outcome = outcome;
          command.durationMs = Date.now() - started;
        }
      };
      // Every call shares the capture's deadline: a browser that accepts the
      // connection and then never answers, as a wedged renderer does, fails
      // the capture at the deadline rather than holding the agent's tool call
      // open.
      const timer = setTimeout(
        () => {
          if (this.pending.delete(id)) {
            record('timeout');
            reject(new CaptureTimeout(`DevTools did not answer ${method} in time.`, method, Date.now() - started));
          }
        },
        budgetMs,
      );
      this.pending.set(id, {
        method,
        started,
        resolve: (result) => {
          clearTimeout(timer);
          record('answered');
          (resolve as (result: unknown) => void)(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          record(error instanceof DevToolsError ? 'error' : 'closed');
          reject(error);
        },
      });
      this.ws.send(
        JSON.stringify({
          id,
          method,
          params,
          ...(sessionId === undefined ? {} : { sessionId }),
        }),
      );
    });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The OS can confirm exit before Node delivers the child event. */
async function waitForBrowserExit(exited: Promise<void>, hasExited: () => boolean, ms: number): Promise<void> {
  let poll: NodeJS.Timeout | undefined;
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([exited, new Promise<void>(resolve => {
      poll = setInterval(() => { if (hasExited()) resolve(); }, POLL_MS);
      timeout = setTimeout(resolve, ms);
    })]);
  } finally {
    clearInterval(poll);
    clearTimeout(timeout);
  }
}

/**
 * Chromium announces its DevTools endpoint by writing `DevToolsActivePort`
 * into the profile directory: the port on line one, the browser target's
 * path on line two. `--remote-debugging-port=0` leaves the port to the OS.
 */
async function waitForDevTools(
  profileDir: string,
  child: ChildProcess,
  deadline: number,
  started: number,
  timings: Record<string, number>,
  stop?: AbortSignal,
): Promise<string> {
  const file = path.join(profileDir, 'DevToolsActivePort');
  while (Date.now() < deadline) {
    stop?.throwIfAborted();
    if (child.exitCode !== null || child.signalCode != null) {
      throw new Error(`The browser exited before it was ready (code ${String(child.exitCode)}).`);
    }
    try {
      const [port, target] = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      if (port !== undefined && port !== '' && target !== undefined && target.startsWith('/')) {
        // Distinguish a late file write from a late observation of the file.
        try {
          const writtenMs = Math.round(fs.statSync(file).mtimeMs - started);
          if (writtenMs >= 0 && writtenMs <= Date.now() - started) timings['portFileWrittenMs'] = writtenMs;
        } catch { /* A disappearing file has no reliable write time. */ }
        return `ws://127.0.0.1:${port}${target}`;
      }
    } catch {
      // Not written yet.
    }
    await sleep(POLL_MS);
  }
  throw new Error('The browser did not expose DevTools in time.');
}

function connect(endpoint: string, deadline: number, stop?: AbortSignal): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    stop?.throwIfAborted();
    const ws = new WebSocket(endpoint, { perMessageDeflate: false });
    const onStop = () => ws.terminate();
    stop?.addEventListener('abort', onStop, { once: true });
    const timer = setTimeout(
      () => {
        stop?.removeEventListener('abort', onStop);
        ws.terminate();
        reject(new Error('DevTools did not accept the connection in time.'));
      },
      Math.max(0, deadline - Date.now()),
    );
    ws.on('open', () => {
      stop?.removeEventListener('abort', onStop);
      clearTimeout(timer);
      resolve(ws);
    });
    ws.on('error', (error) => {
      stop?.removeEventListener('abort', onStop);
      clearTimeout(timer);
      reject(error);
    });
  });
}

/**
 * Xterm uses U+00A0 for underlined or overlined space cells in the DOM. Both
 * U+0020 and U+00A0 occupy one blank cell in its preformatted rows. Keep
 * other characters, interior rows and the number of spaces before text.
 * Only unfiltered screenshot output uses broader right trimming.
 */
export function normaliseScreenshotRows(lines: readonly string[], rightPadding = / +$/): string[] {
  const rows = lines.map(line => line.replace(/\u00a0/g, ' ').replace(rightPadding, ''));
  while (rows.at(-1) === '') rows.pop();
  return rows;
}

/**
 * How the capture browser is started: headless, DevTools on a port the OS
 * picks, its own profile, and the switches that keep the browser's own
 * background requests off (`QUIET_BROWSER_SWITCHES`).
 */
export function captureBrowserArgs(profileDir: string, width: number, height: number): string[] {
  return [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    `--window-size=${String(width)},${String(height)}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    ...QUIET_BROWSER_SWITCHES,
    'about:blank',
  ];
}

function createTargetDeadline(deadline: number, reserveRestart?: boolean): number {
  return reserveRestart ? Math.min(deadline, Date.now() + CREATE_TARGET_WAIT_MS) : deadline;
}

/** Reuse the launch page once registered; retain the old path if it never appears. */
export async function capturePageTarget(cdp: Pick<DevTools, 'send' | 'onEvent'>, deadline: number,
  reserveRestart?: boolean): Promise<string> {
  let announce!: (target?: string) => void;
  const page = new Promise<string | undefined>(resolve => { announce = resolve; });
  const register = ({ targetInfo }: Record<string, unknown>) => {
    const target = targetInfo as { type?: string; url?: string; targetId?: string } | undefined;
    if (target?.type === 'page' && target.url === 'about:blank' && typeof target.targetId === 'string') {
      announce(target.targetId);
    }
  };
  const created = cdp.onEvent('', 'Target.targetCreated', register);
  const changed = cdp.onEvent('', 'Target.targetInfoChanged', register);
  const timer = setTimeout(announce, Math.min(2000, Math.max(0, deadline - Date.now())));
  try {
    // Registration proves discovery is active even if the command reply stalls.
    const discovery = cdp.send('Target.setDiscoverTargets', { discover: true }, undefined, deadline);
    const target = await Promise.race([page, discovery.then(() => page)]);
    if (target !== undefined) return target;
  } finally { clearTimeout(timer); created(); changed(); }
  const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' },
    undefined, createTargetDeadline(deadline, reserveRestart));
  return targetId;
}

async function openCapturePage(cdp: DevTools, deadline: number,
  options: PageSetup & { launchPage?: boolean; replayableFile?: boolean; reserveRestart?: boolean }): Promise<CaptureTarget> {
  if (options.replayableFile && new URL(options.url).protocol !== 'file:') throw new Error('Expected a local capture fixture.');
  const create = async (until: number) => (await cdp.send<{ targetId: string }>('Target.createTarget',
    { url: 'about:blank', newWindow: options.newWindow }, undefined, until)).targetId;
  let targetId: string | undefined;
  const prepare = async (until: number) => {
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget',
      { targetId, flatten: true }, undefined, until);
    const send = (method: string, params = {}) => cdp.send(method, params, sessionId, until);
    await send('Page.enable');
    if (options.beforeNavigate) await options.beforeNavigate({
      send,
      onEvent: (method, listener) => cdp.onEvent(sessionId, method, listener),
    });
    if (options.launchPage) await send('Page.bringToFront');
    if (options.cpuThrottlingRate !== undefined) await send('Emulation.setCPUThrottlingRate', { rate: options.cpuThrottlingRate });
    if (options.beforeNavigateScript !== undefined) {
      await send('Page.addScriptToEvaluateOnNewDocument', { source: options.beforeNavigateScript });
    }
    if (options.viewport) await send('Emulation.setDeviceMetricsOverride',
      { ...options.viewport, deviceScaleFactor: 1, mobile: false });
    if (options.replayableFile) await navigateCapturePage(cdp, sessionId, options.url, until);
    return sessionId;
  };
  const first = Date.now() + (deadline - Date.now()) / 2;
  let sessionId: string;
  try {
    targetId = options.launchPage ? await capturePageTarget(cdp, first, options.reserveRestart) : await create(first);
    sessionId = await prepare(first);
  } catch (error) {
    // The launch page is provisional. Under load Chromium can discard it just
    // after announcing it, so attaching or enabling it fails immediately. No
    // viewer grant has been used yet: prepare one fresh target before navigating.
    const lostTarget = error instanceof DevToolsError && error.lostTarget;
    if (!(error instanceof CaptureTimeout || lostTarget) || Date.now() >= deadline) throw error;
    // An unanswered browser command goes straight to browser recovery. A
    // fresh target can still recover a lost or unresponsive launch renderer.
    if (options.reserveRestart && error instanceof CaptureTimeout && error.method === 'Target.createTarget') throw error;
    const replacementDeadline = options.reserveRestart ? (Date.now() + deadline) / 2 : deadline;
    const replacement = await create(createTargetDeadline(replacementDeadline, options.reserveRestart));
    if (targetId !== undefined) {
      await cdp.send('Target.closeTarget', { targetId }, undefined, Date.now() + 1_000)
        .catch(() => undefined);
    }
    targetId = replacement;
    sessionId = await prepare(deadline);
  }
  // A real viewer URL can carry a single-use grant. Navigate it exactly once.
  if (!options.replayableFile) await navigateCapturePage(cdp, sessionId, options.url, deadline);
  return { sessionId, targetId };
}

async function navigateCapturePage(cdp: DevTools, sessionId: string, url: string, deadline: number) {
  const committed = new Set<string>();
  let wanted: string | undefined;
  let observed: (() => void) | undefined;
  const unsubscribe = cdp.onEvent(sessionId, 'Page.frameNavigated', ({ frame }) => {
    const main = frame as { parentId?: string; loaderId: string };
    if (main.parentId !== undefined) return;
    committed.add(main.loaderId);
    if (wanted === main.loaderId) observed?.();
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const reply = await cdp.send<{ loaderId?: string; errorText?: string }>('Page.navigate', { url }, sessionId, deadline);
    if (reply.errorText) throw new Error('The capture page navigation failed.');
    wanted = reply.loaderId;
    if (wanted === undefined || committed.has(wanted)) return;
    await new Promise<void>((resolve, reject) => {
      observed = resolve;
      timer = setTimeout(() => reject(new CaptureTimeout('The capture page did not commit its navigation in time.')),
        Math.max(0, deadline - Date.now()));
    });
  } finally { clearTimeout(timer); unsubscribe(); }
}

/**
 * Open the viewer page headless, wait for its first snapshot to be drawn,
 * and return the pixels and the rows. Throws when the browser will not start,
 * DevTools will not answer or the page does not paint within the budget.
 */
export async function captureViewer(options: CaptureOptions): Promise<Capture> {
  return captureInBrowser(options, Date.now());
}

async function captureInBrowser(options: CaptureOptions, started: number, browserRestartMs?: number): Promise<Capture> {
  options.stop?.throwIfAborted();
  const reserveRestart = browserRestartMs === undefined && !options.replayableFile;
  const logger = options.logger ?? NULL_LOGGER;
  const timeout = options.timeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
  const setupTimeout = options.interact && options.setupTimeoutMs;
  let deadline = started + (setupTimeout ?? timeout);
  const timings: Record<string, number> = {};
  if (browserRestartMs !== undefined) timings['browserRestartMs'] = browserRestartMs;
  const setupCommands: SetupCommandTrace[] = [];
  const profileRoot = options.profileRoot ?? fs.realpathSync(os.tmpdir());
  fs.mkdirSync(profileRoot, { recursive: true });
  if (!fs.lstatSync(profileRoot).isDirectory()) throw new Error('Invalid capture profile root.');
  const profileDir = fs.mkdtempSync(path.join(profileRoot, PROFILE_PREFIX));
  // Reserve the record before spawning. An interrupted write must leave a
  // protected profile even if the next daemon cannot identify the browser.
  const pidFile = path.join(profileDir, BROWSER_PID);
  fs.writeFileSync(pidFile, '', { flag: 'wx' });
  timings['profileReadyMs'] = Date.now() - started;
  const child = spawn(
    options.browser,
    captureBrowserArgs(profileDir, options.width, options.height),
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
  );
  timings['browserSpawnMs'] = Date.now() - started;
  if (child.pid !== undefined) {
    profileUsers.set(profileDir, [child.pid]);
    child.once('exit', () => profileUsers.delete(profileDir));
    try { fs.writeFileSync(pidFile, String(child.pid) + '\n'); }
    catch { logger.warn('could not record the capture browser process for the profile sweep'); }
  }
  child.once('spawn', () => { timings['browserSpawnEventMs'] = Date.now() - started; });
  let stopped = false;
  let spawnErrorCode: string | null = null;
  let stderrBytes = 0;
  let stderrTail = Buffer.alloc(0);
  const stderrHintMs: Record<string, number> = {};
  child.stderr?.on('data', (chunk: Buffer | string) => {
    const atMs = Date.now() - started;
    timings['firstStderrMs'] ??= atMs;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    stderrBytes += bytes.length;
    // Remember the first sighting of each fixed hint even if later output
    // displaces it from the bounded stderr tail.
    const text = Buffer.concat([stderrTail.subarray(-256), bytes]).toString('utf8');
    for (const [hint, pattern] of STDERR_HINTS) {
      if (stderrHintMs[hint] === undefined && pattern.test(text)) stderrHintMs[hint] = atMs;
    }
    stderrTail = Buffer.concat([stderrTail, bytes]).subarray(-STDERR_TAIL_BYTES);
    if (timings['devToolsListeningMs'] === undefined && stderrTail.includes('DevTools listening on')) {
      timings['devToolsListeningMs'] = atMs;
    }
  });
  child.on('error', (error: NodeJS.ErrnoException) => {
    spawnErrorCode = typeof error.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : 'OTHER';
  });
  let ws: WebSocket | null = null;
  const hasExited = () => stopped ||= child.exitCode != null || child.signalCode != null ||
    (child.pid !== undefined && observedProcessExit(child.pid, null));
  let forced = false;
  const signalBrowser = (signal: 'SIGTERM' | 'SIGKILL') => {
    if (signal === 'SIGKILL') forced = true;
    // A signal can fail or race with exit. Only an exit observation counts.
    try { child.kill(signal); } catch { /* Still check the process. */ }
  };
  let finishWait!: () => void;
  const exited = new Promise<void>(resolve => { finishWait = resolve; });
  child.once('exit', () => { stopped = true; finishWait(); });
  const onStop = () => {
    if (!forced && child.pid !== undefined && !hasExited()) signalBrowser('SIGKILL');
    finishWait();
    ws?.terminate();
  };
  options.stop?.addEventListener('abort', onStop, { once: true });
  let cdp: DevTools | null = null;
  let sessionId: string | null = null;
  let stage = 'browser start';
  let stalled: ((restartBlocked?: RestartBlock) => CaptureFailure) | undefined;
  let coverProofPending = false;
  try {
    try { options.onBrowserSpawn?.(child, profileDir); }
    catch { /* A test observer must not affect the capture. */ }
    const endpoint = await waitForDevTools(profileDir, child, deadline, started, timings, options.stop);
    timings['browserReadyMs'] = Date.now() - started;
    stage = 'DevTools connection';
    ws = await connect(endpoint, deadline, options.stop);
    timings['devToolsConnectedMs'] = Date.now() - started;
    cdp = new DevTools(ws, deadline, { started, commands: setupCommands });

    stage = 'page setup';
    const url =
      options.drive === true
        ? options.viewerUrl
        : `${options.viewerUrl}${options.viewerUrl.includes('?') ? '&' : '?'}capture=1${options.hiddenRows === undefined ? '' : '&redact=1'}`;
    const page = await openCapturePage(cdp, deadline, {
      url, launchPage: true, reserveRestart, replayableFile: options.replayableFile, viewport: { width: options.width, height: options.height },
      beforeNavigateScript: options.beforeNavigateScript, cpuThrottlingRate: options.cpuThrottlingRate,
      beforeNavigate: options.beforeNavigate,
    });
    cdp.finishSetup();
    sessionId = page.sessionId;
    timings['navigationMs'] = Date.now() - started;
    stage = 'readiness probe';

    const activeCdp = cdp;
    const activeSessionId = sessionId;
    const evaluate = async (expression: string): Promise<unknown> => {
      const evaluated = await activeCdp.send<{ result: { type?: string; value?: unknown }; exceptionDetails?: unknown }>(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true },
        activeSessionId,
      );
      if (evaluated?.exceptionDetails !== undefined || !evaluated?.result ||
          !(Object.hasOwn(evaluated.result, 'value') || evaluated.result.type === 'undefined')) {
        throw new Error('The browser did not complete the page evaluation.');
      }
      return evaluated.result.value;
    };

    // The page raises the flag once the daemon's snapshot has been parsed and
    // drawn. That, not the load event, is the picture being ready. A driving
    // page never raises it (the flag exists for pictures), so there the probe
    // is what says the page has settled.
    let probed: unknown;
    for (;;) {
      try {
        const painted =
          options.drive === true ||
          (await evaluate('window.__shellpuppetPainted === true')) === true;
        probed = options.probe === undefined ? undefined : await evaluate(options.probe);
        if (painted && (options.probe === undefined || Boolean(probed))) break;
      } catch (error) {
        // A probe can reload the page. The evaluation that lands while the
        // document is being replaced has no context yet, and the next poll
        // reads the new document. Any other DevTools error still fails the capture.
        if (!(error instanceof DevToolsError && error.lostContext)) throw error;
      }
      if (Date.now() >= deadline) throw new Error('The viewer did not paint in time.');
      await sleep(POLL_MS);
    }

    if (options.interact !== undefined) {
      if (setupTimeout !== undefined) {
        if (Date.now() >= deadline) throw new Error('Browser setup exceeded its readiness budget.');
        timings['setupMs'] = Date.now() - started;
        deadline = cdp.extendDeadline(timeout);
      }
      stage = 'interaction';
      probed = await options.interact({
        evaluate,
        openPage: page => openCapturePage(activeCdp, deadline, page),
        onEvent: (method, listener) => activeCdp.onEvent(activeSessionId, method, listener),
        send: (method, params = {}, browserWideOrSession = false) =>
          activeCdp.send(method, params, typeof browserWideOrSession === 'string'
            ? browserWideOrSession : browserWideOrSession ? undefined : activeSessionId),
      });
    }
    if (options.probeOnly) {
      return { png: Buffer.alloc(0), width: 0, height: 0, rows: [],
        ...(probed === undefined ? {} : { probe: probed }) };
    }

    timings['readyMs'] = Date.now() - started;
    stage = 'read viewport rows';
    const rows = await cdp.send<{ result: { value?: unknown }; exceptionDetails?: unknown }>(
      'Runtime.evaluate',
      {
        expression:
          "Array.from(document.querySelectorAll('.xterm-rows > div')).map((row) => row.textContent || '')",
        returnByValue: true,
      },
      sessionId,
    );
    if (rows?.exceptionDetails !== undefined || !rows?.result ||
        !Object.hasOwn(rows.result, 'value')) {
      throw new Error('The browser did not return viewport rows.');
    }
    const browserRows = rows.result.value;
    if (!Array.isArray(browserRows) || browserRows.some(row => typeof row !== 'string')) {
      throw new Error('The browser did not return viewport rows.');
    }
    let coveredRows: unknown;
    if (options.hiddenRows !== undefined && options.hiddenRows.length > 0) {
      stage = 'cover hidden rows';
      coverProofPending = true;
      coveredRows = await evaluate(`window.__shellpuppetCoverRows(${JSON.stringify(options.hiddenRows)})`);
      if (!Array.isArray(coveredRows) || coveredRows.length !== options.hiddenRows.length ||
          coveredRows.some((row, index) => !Number.isInteger(row) || row !== options.hiddenRows![index])) {
        throw new Error('The browser could not cover every hidden row.');
      }
    }
    stage = 'Page.captureScreenshot';
    timings['screenshotStartedMs'] = Date.now() - started;
    const shot = await cdp.send<{ data: string }>(
      'Page.captureScreenshot',
      { format: 'png' },
      sessionId,
    );
    timings['screenshotFinishedMs'] = Date.now() - started;
    // Reject an incomplete browser reply before decoding pixels.
    if (typeof shot?.data !== 'string') throw new Error('The browser did not return a PNG.');
    const png = Buffer.from(shot.data, 'base64');
    if (options.hiddenRows !== undefined && options.hiddenRows.length > 0) {
      stage = 'cover hidden rows';
      const verified = await evaluate('window.__shellpuppetCoveredRows()');
      const proof = verified as { indices?: unknown; invalidated?: unknown } | null;
      const indices = proof?.indices;
      if (!proof || proof.invalidated !== false || !Array.isArray(indices) ||
          indices.length !== options.hiddenRows.length ||
          indices.some((row, index) => !Number.isInteger(row) || row !== options.hiddenRows![index]) ||
          !Array.isArray(coveredRows) || coveredRows.some((row, index) => row !== indices[index])) {
        throw new Error('The browser could not confirm hidden row coverage.');
      }
      coverProofPending = false;
    }
    await cdp.send('Browser.close').catch(() => undefined);
    return {
      png,
      // IHDR is always the first chunk: width and height at bytes 16 and 20.
      width: png.readUInt32BE(16),
      height: png.readUInt32BE(20),
      rows: normaliseScreenshotRows(browserRows, options.hiddenRows === undefined ? /\s+$/ : undefined),
      ...(probed === undefined ? {} : { probe: probed }),
    };
  } catch (error) {
    const elapsed = Date.now() - started;
    let details = options.timeoutProbe === undefined ? '' : '; dashboard diagnostics: page did not answer';
    if (options.timeoutProbe !== undefined && cdp !== null && sessionId !== null && ws?.readyState === WebSocket.OPEN) {
      try {
        cdp.extendDeadline(2_000);
        const response = await cdp.send<{ result: { value?: unknown }; exceptionDetails?: unknown }>('Runtime.evaluate',
          { expression: options.timeoutProbe, returnByValue: true }, sessionId);
        if (response?.exceptionDetails === undefined && response?.result &&
            Object.hasOwn(response.result, 'value')) {
          details = '; dashboard diagnostics: page answered';
        }
      } catch { /* A busy renderer has no page-side facts to report. */ }
    }
    const method = error instanceof DevToolsError || error instanceof CaptureTimeout ? error.method : undefined;
    const safeMethod = method && /^(?:Target|Page|Runtime|Browser|Emulation|Network)\.[A-Za-z]+$/.test(method)
      ? method : undefined;
    const reason = error instanceof CaptureTimeout && safeMethod
      ? `DevTools did not answer ${safeMethod} in time.`
      : error instanceof DevToolsError && safeMethod
        ? `${safeMethod} returned a DevTools error after ${error.durationMs} ms.`
        : 'The browser capture failed. Try again; if it repeats, check that the browser can open the viewer.';
    if (error instanceof CaptureTimeout && method === 'Target.createTarget' && error.durationMs !== undefined) {
      timings['createTargetWaitMs'] = error.durationMs;
    }
    const remaining = Math.max(0, deadline - Date.now());
    const startup = stage === 'browser start' || stage === 'DevTools connection' || stage === 'page setup' ||
      (timings['browserReadyMs'] ?? 0) >= 5_000
      ? browserStartupDiagnostics(options.browser, profileDir, child, stopped, spawnErrorCode, stderrBytes, stderrHintMs, setupCommands)
      : undefined;
    if (stage === 'browser start' && stderrBytes > 0) {
      try { options.onBrowserStartupStderr?.(stderrTail.toString('utf8')); }
      catch { /* A test diagnostic must not replace the capture failure. */ }
    }
    const failure = (restartBlocked?: RestartBlock) => new CaptureFailure(stage, safeMethod,
      error instanceof DevToolsError ? error.code : null, elapsed,
      remaining, timings, reason, details, restartBlocked, startup);
    if (!reserveRestart || stage !== 'page setup' ||
        !(error instanceof CaptureTimeout) || error.method !== 'Target.createTarget') throw failure();
    stalled = failure;
  } finally {
    if (coverProofPending && cdp !== null && sessionId !== null && ws?.readyState === WebSocket.OPEN) {
      try {
        cdp.extendDeadline(500);
        await cdp.send('Runtime.evaluate',
          { expression: 'window.__shellpuppetReleaseCoverProof?.()', returnByValue: true }, sessionId);
      } catch { /* The browser may already have gone; teardown still closes the page. */ }
    }
    try { ws?.close(); } catch { /* Browser exit also closes DevTools. */ }
    if (child.pid !== undefined && !hasExited() && !forced) {
      signalBrowser('SIGTERM');
      await waitForBrowserExit(exited, hasExited, BROWSER_GRACE_MS);
      if (!hasExited() && !forced) {
        signalBrowser('SIGKILL');
        const forceExitWait = process.platform === 'win32' ? WINDOWS_BROWSER_FORCE_EXIT_WAIT_MS : BROWSER_FORCE_EXIT_WAIT_MS;
        await waitForBrowserExit(exited, hasExited, forceExitWait);
      }
    }
    options.stop?.removeEventListener('abort', onStop);
    if (child.pid !== undefined && !hasExited()) {
      logger.warn('capture browser exit was not observed after SIGKILL; leaving its profile for the next sweep');
      child.stderr?.destroy();
      child.unref();
    } else {
      profileUsers.delete(profileDir);
      if (stalled !== undefined) await requireRemovedProfile(profileDir, logger, started, deadline, timings);
      else await removeCaptureProfile(profileDir, logger);
    }
  }
  // Never overlap browsers or renew the original capture budget.
  const now = Date.now();
  timings['restartRemainingMs'] = Math.max(0, deadline - now);
  if (now >= deadline) throw stalled('deadline-exhausted');
  if (!stopped) throw stalled('browser-exit-unconfirmed');
  if (options.stop?.aborted) throw stalled();
  try { options.onBrowserRestart?.(stalled()); }
  catch { /* A test diagnostic must not affect browser recovery. */ }
  return captureInBrowser(options, started, now - started);
}
