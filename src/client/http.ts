/**
 * Shared thin client used by the MCP adapter and the CLI (design §2.4),
 * including daemon discovery and auto-start.
 *
 * Two rules shape everything here (design §2.2):
 *
 * 1. The daemon is spawned FULLY DETACHED: `detached: true`,
 *    `stdio: 'ignore'`, `unref()`. Inheriting stdio causes the inherited-stdio
 *    hang: a daemon holding its parent's handles leaves the calling shell
 *    waiting for EOF forever.
 * 2. After spawning, poll health. A healthy daemon is success REGARDLESS of
 *    what happened to the child we spawned: parallel clients race to start
 *    the daemon routinely, and the loser's child exits by design.
 *
 * This module is inside the no-console lint scope: it must never write to
 * stdout or stderr (the MCP adapter loads it in-process).
 */

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as http from 'node:http';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDaemonConfig } from '../daemon/config.js';
import type { DaemonConfig } from '../daemon/config.js';
import { resolveLaunchCommand } from '../daemon/launchProfiles.js';
import { createFileLogger } from '../daemon/logger.js';
import {
  daemonLogPath,
  daemonStatePath,
  ensureHome,
  hasRestartEvidence,
  LauncherDirectoryError,
  readDaemonState,
  removeDaemonStateIf,
  shellpuppetHome,
} from '../daemon/paths.js';
import type { DaemonState } from '../daemon/paths.js';
import { daemonRunning } from '../daemon/liveness.js';
import { DiscoveryCleanupError, DISCOVERY_CLEANUP_EXIT, withRemovalOwner } from '../daemon/homeOwner.js';
import { packageVersion } from '../daemon/meta.js';
import { readRestartHold, restartHoldError } from '../daemon/restartHold.js';
import { openWrappedStart, WRAPPED_START_ID } from '../daemon/wrappedStart.js';
import { agentResumeIds, moduleFor } from '../agents/index.js';
import { childEnv, envValue, setEnvValue } from '../core/environment.js';
import { removeClaimCredentials, validResumeId, NULL_LOGGER, START_PARENT_REFUSAL } from '../core/types.js';
import { taskkillTrees } from '../core/session.js';
import { DaemonPortOccupiedError, DaemonProofNotAnsweringError, openProvedSocket } from './proof.js';
import { DaemonNotAnsweringError } from './notAnswering.js';
export { DaemonNotAnsweringError } from './notAnswering.js';
import { clientProof, matchesClientProof } from '../daemon/clientProof.js';
import type { Logger } from '../core/types.js';

const AUTO_START_TIMEOUT_MS = 10_000;
const WINDOWS_CLIENT_CHECK_TIMEOUT_MS = 20_000;
export const WINDOWS_POST_CHECK_TIMEOUT_MS = 45_000;
export const WINDOWS_DIRECT_START_TIMEOUT_MS = 60_000;
/** A restart may spend ten seconds stopping, then a full direct or wrapped start bound. */
const RESTART_STOP_TIMEOUT_MS = 10_000;
/** A person may need time to unlock a configured secrets wrapper. */
export const WRAPPED_START_TIMEOUT_MS = 120_000;
const AUTO_START_POLL_MS = 150;
const HEALTH_TIMEOUT_MS = 1_500;
/**
 * Further health checks, with longer timeouts, for a daemon that is still
 * running but did not answer the first: about ten seconds in all before the
 * caller is told it is busy.
 */
const PATIENT_HEALTH_TIMEOUTS_MS = [3_000, 5_000];
const EARLY_WRAPPER_EXIT_GRACE_MS = 10_000;
/** A failed wrapper gets at most this long for process-tree cleanup. */
const WRAPPER_CLEANUP_TIMEOUT_MS = 15_000;
const WRAPPER_TREE_KILL_TIMEOUT_MS = 8_000;
const START_LOCK_SOCKET = 'daemon-start.sock';
/** sockaddr_un.sun_path includes the terminating NUL byte. */
const POSIX_SOCKET_PATH_BYTES = { darwin: 104, other: 108 } as const;
const UNCOORDINATED_START = Symbol('uncoordinated daemon start');
type StartLockClaim = net.Server | null | typeof UNCOORDINATED_START;
let warnedInvalidDirect = false;
const reportedStartConfigProblems = new Set<string>();

export interface DaemonConnection {
  port: number;
  token: string;
  /** The daemon's process, so a failed request can tell busy from gone. */
  pid: number;
  version: string;
  /** Identity returned by the daemon's own health response. */
  instanceId?: string;
  clientProof?: 1;
  inputSubmitMode?: number;
  /** Human-readable warnings (e.g. version mismatch), which adapters surface. */
  warnings: string[];
}

export interface ClientOptions {
  /** A claim held by this client process, as id:secret. Null explicitly omits an inherited claim. */
  claim?: string | null;
  home?: string;
  logger?: Logger;
  /** Override the daemon entry script: tests point this at fixtures. */
  daemonEntry?: string;
  /**
   * Audit actor identity (design §4.5), sent as `x-shellpuppet-actor`. The
   * CLI passes `cli`, the MCP adapter `mcp:<clientInfo.name>`. A function is
   * resolved per request (the MCP client name is only known post-handshake).
   */
  actor?: string | (() => string);
  /** A validated Claude session-file id from this authenticated client. */
  observedResumeId?: string;
  /**
   * Whether a request whose daemon has gone may start another and send the
   * request there, as every ordinary call does (design §2.2). False makes
   * such a request throw `DaemonGoneError` instead: the daemon verbs pass it,
   * because asking about or stopping a daemon must never start one.
   */
  autoStart?: boolean;
  /** Bypass a configured start wrapper for this start only. */
  direct?: boolean;
  /** Test seam for failure cleanup. Normal wrapped starts use the named bound. */
  wrappedStartTimeoutMs?: number;
  /** Test seam for stage failures. Normal Windows direct starts use the named bound. */
  directStartTimeoutMs?: number;
  /** Test seam for pending-start waits. Normal clients use the platform bound. */
  startWaitTimeoutMs?: number;
}

/**
 * The daemon a request went to has gone, and the caller asked for no other to
 * be started in its place (`autoStart: false`).
 */
export class DaemonGoneError extends Error {
  constructor(
    readonly pid: number,
    readonly port: number,
    options?: ErrorOptions,
  ) {
    super(
      `The ShellPuppet daemon (pid ${String(pid)}, port ${String(port)}) has stopped.`,
      options,
    );
    this.name = 'DaemonGoneError';
  }
}

interface HealthResponse {
  ok: boolean;
  version: string;
  pid: number;
  instanceId?: string;
  inputSubmitMode?: number;
  proof?: string;
  proved?: true;
}

async function health(port: number, timeoutMs = HEALTH_TIMEOUT_MS, state?: DaemonState): Promise<HealthResponse | null> {
  const proofState = state?.clientProof === 1 ? state : undefined;
  const nonce = proofState === undefined ? undefined : randomBytes(32).toString('hex');
  try {
    const response = await fetch(`http://127.0.0.1:${String(port)}/health${nonce === undefined ? '' : `?nonce=${nonce}`}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return null;
    }
    let body: unknown;
    try { body = await response.json(); }
    catch {
      return null;
    }
    if (
      typeof body === 'object' &&
      body !== null &&
      (body as HealthResponse).ok === true &&
      typeof (body as HealthResponse).version === 'string'
    ) {
      const answer = body as HealthResponse;
      if (nonce !== undefined && proofState !== undefined) {
        if (answer.pid !== proofState.pid || answer.instanceId !== proofState.instanceId ||
            !matchesClientProof(clientProof(proofState.token, nonce, port, proofState.instanceId ?? ''), answer.proof ?? '')) {
          throw new DaemonPortOccupiedError();
        }
        return { ...answer, proved: true };
      }
      return answer;
    }
    return null;
  } catch (error) {
    if (error instanceof DaemonPortOccupiedError) throw error;
    return null;
  }
}

/**
 * The folder the daemon runs in: the user's home directory, whichever client
 * starts it. A process holds its working directory open, so on Windows a
 * daemon started in the first client's folder would keep that folder from
 * being deleted or renamed for as long as it ran. Not the ShellPuppet home:
 * the daemon or its starting client creates and hardens that separately
 * (design §4.1). Undefined, and so inherited, only where the home directory
 * is not there to run in.
 */
export function daemonWorkingDirectory(): string | undefined {
  const home = os.homedir();
  try {
    return fs.statSync(home).isDirectory() ? home : undefined;
  } catch {
    return undefined;
  }
}

function defaultDaemonEntry(): string {
  // From dist/client/http.js this resolves to dist/daemon/index.js.
  return fileURLToPath(new URL('../daemon/index.js', import.meta.url));
}

/** Only these diagnostics may be copied verbatim to the daemon log. */
class DaemonStartError extends Error {}

const pendingStartMessage = 'A pending daemon start did not settle within its health bound.';

type StartStage = 'client permission check' | 'waiting for the daemon to spawn' | 'waiting for the daemon to become healthy';

function stageTimeout(stage: StartStage, since: number): DaemonStartError {
  return new DaemonStartError(`ShellPuppet start timed out after ${String(Date.now() - since)} ms: ${stage}. Check daemon.log in the ShellPuppet home.`);
}

/** Verify permissions within their own budget. Only the append runs on failure. */
function prepareStart(home: string, overallDeadline: number, reserveLauncher = false) {
  const since = Date.now();
  const deadline = Math.min(overallDeadline, since + (process.platform === 'win32' ? WINDOWS_CLIENT_CHECK_TIMEOUT_MS : AUTO_START_TIMEOUT_MS));
  if (since >= deadline) throw stageTimeout('client permission check', since);
  try {
    const launcher = ensureHome(home, deadline, reserveLauncher);
    return { log: createFileLogger(daemonLogPath(home)), launcher };
  } catch (error) {
    if (Date.now() >= deadline) throw stageTimeout('client permission check', since);
    if (error instanceof LauncherDirectoryError) throw new DaemonStartError(error.message);
    throw new DaemonStartError('Could not prepare the ShellPuppet home. SHELLPUPPET_HOME must name a writable private directory.');
  }
}

/** Resolve a configured wrapper without a shell or joined argument string. */
export function planDaemonStart(
  wrapper: readonly string[],
  entry: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): { command: string; args: string[] } {
  const program = wrapper[0] ?? '';
  const name = path.basename(program);
  const resolved = resolveLaunchCommand(program, cwd, env);
  if ('error' in resolved) {
    throw new DaemonStartError(`daemon.startWith program ${name} could not be started: program not found.`);
  }
  if (process.platform === 'win32' && !/\.(exe|com)$/i.test(resolved.file)) {
    throw new DaemonStartError(`daemon.startWith program ${name} needs an .exe or .com on Windows. Point it at the program itself.`);
  }
  return { command: resolved.file, args: [...wrapper.slice(1), process.execPath, entry] };
}

/** End only the process tree rooted at the child this client spawned. */
async function endSpawnedWrapper(child: ChildProcess, logger: Logger, deadline: number): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || pid <= 0) return;
  // Until Node observes the exit it holds the Windows process handle, so the
  // pid cannot be reused. On POSIX it has not reaped the child, so neither
  // its pid nor the process group id can be reused.
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const began = Date.now();
    const treeTimeout = Math.max(1, Math.min(WRAPPER_TREE_KILL_TIMEOUT_MS, deadline - began));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const failure = await Promise.race([
      taskkillTrees([pid], treeTimeout),
      new Promise<Awaited<ReturnType<typeof taskkillTrees>>>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true, exitCode: null,
          elapsedMs: Date.now() - began }), Math.max(1, Math.min(treeTimeout + 1_000, deadline - began)));
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (failure !== null) {
      // If the tree walk timed out, end the still-live root through its held
      // child handle. The warning says descendants may need attention.
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      logger.warn('daemon.startWith process tree cleanup did not complete', { pid, timedOut: failure.timedOut });
    }
    while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, deadline - Date.now())));
    }
  } else {
    const began = Date.now();
    try { process.kill(-pid, 'SIGKILL'); } catch {
      // The group may already be gone; still end the child if it is live.
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    // A signal only requests termination. Wait for Node to reap this child so
    // callers do not observe its zombie pid as a live wrapper on POSIX.
    while (child.exitCode === null && child.signalCode === null && Date.now() - began < WRAPPER_CLEANUP_TIMEOUT_MS) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, WRAPPER_CLEANUP_TIMEOUT_MS - (Date.now() - began))));
    }
    if (child.exitCode === null && child.signalCode === null) {
      logger.warn('daemon.startWith wrapper cleanup did not complete', { pid, timedOut: true });
    }
  }
}

/** The parts of a file's `lstat` result the start-socket checks read. */
export interface FolderFacts {
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  uid: number;
  mode: number;
}

/** The fixed reasons a start socket folder is refused; each names one guard. */
export const START_FOLDER_PROBLEMS = [
  'temporary folder is not a real folder',
  'temporary folder belongs to another user',
  'temporary folder is shared without the sticky bit',
  'short folder is a link',
  'short folder is not a real folder',
  'short folder belongs to another user',
  'short folder is open to others',
] as const;
export type StartFolderProblem = typeof START_FOLDER_PROBLEMS[number];

/**
 * The short socket folder is checked once and then used by name, so nobody else
 * may be able to rename or replace it afterwards. Renaming an entry needs write
 * access to its parent, so a parent that group or others can write to must carry
 * the sticky bit (as /tmp does). The sticky bit still lets the parent's owner
 * rename entries, so the parent must also belong to root or to this user.
 * Ancestors above the parent are not checked; that limit is documented.
 */
export function temporaryParentProblem(parent: FolderFacts, uid: number): StartFolderProblem | null {
  if (!parent.isDirectory() || parent.isSymbolicLink()) return 'temporary folder is not a real folder';
  if (parent.uid !== 0 && parent.uid !== uid) return 'temporary folder belongs to another user';
  if ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0) return 'temporary folder is shared without the sticky bit';
  return null;
}

/** The short folder must be a real folder of this user's with no access for others. */
export function shortFolderProblem(folder: FolderFacts, uid: number): StartFolderProblem | null {
  if (folder.isSymbolicLink()) return 'short folder is a link';
  if (!folder.isDirectory()) return 'short folder is not a real folder';
  if (folder.uid !== uid) return 'short folder belongs to another user';
  if ((folder.mode & 0o077) !== 0) return 'short folder is open to others';
  return null;
}

function startLockEndpoint(home: string): string {
  if (process.platform !== 'win32') {
    const inHome = path.join(home, START_LOCK_SOCKET);
    const limit = process.platform === 'darwin' ? POSIX_SOCKET_PATH_BYTES.darwin : POSIX_SOCKET_PATH_BYTES.other;
    if (Buffer.byteLength(inHome) + 1 <= limit) return inHome;
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error('user id unavailable');
    const parent = os.tmpdir();
    const parentProblem = temporaryParentProblem(fs.lstatSync(parent), uid);
    if (parentProblem !== null) throw new Error(parentProblem);
    const folder = path.join(parent, `shellpuppet-${String(uid)}`);
    try { fs.mkdirSync(folder, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const folderProblem = shortFolderProblem(fs.lstatSync(folder), uid);
    if (folderProblem !== null) throw new Error(folderProblem);
    const hash = createHash('sha256').update(path.resolve(home)).digest('hex').slice(0, 16);
    const endpoint = path.join(folder, `start-${hash}.sock`);
    if (Buffer.byteLength(endpoint) + 1 > limit) throw new Error('short socket path exceeds platform limit');
    return endpoint;
  }
  const hash = createHash('sha256').update(path.resolve(home)).update('\0')
    .update(os.userInfo().username).digest('hex').slice(0, 32);
  return `\\\\.\\pipe\\shellpuppet-start-${hash}`;
}

function listenStartLock(server: net.Server, endpoint: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      if (error.code === 'EADDRINUSE') resolve(false);
      else reject(error);
    };
    server.once('error', onError);
    server.listen(endpoint, () => { server.off('error', onError); resolve(true); });
  });
}

function socketRefused(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(endpoint);
    socket.setTimeout(500, () => { socket.destroy(); resolve(false); });
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'ECONNREFUSED'));
  });
}

function startLockFailureReason(error: unknown): string {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) return code;
  const message = error instanceof Error ? error.message : '';
  if ((START_FOLDER_PROBLEMS as readonly string[]).includes(message) || message === 'user id unavailable' ||
      message === 'short socket path exceeds platform limit') return message;
  return 'endpoint preparation failed';
}

/** The listening endpoint is the lock: the OS releases it when this client dies. */
async function claimStartLock(home: string, logger: Logger): Promise<StartLockClaim> {
  let endpoint: string;
  try { endpoint = startLockEndpoint(home); }
  catch (error) {
    logger.warn(`daemon start coordination unavailable (${startLockFailureReason(error)}); starting without it`);
    return UNCOORDINATED_START;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const server = net.createServer((socket) => socket.destroy());
    try { if (await listenStartLock(server, endpoint)) return server; }
    catch (error) {
      logger.warn(`daemon start coordination unavailable (${startLockFailureReason(error)}); starting without it`);
      return UNCOORDINATED_START;
    }
    if (process.platform === 'win32' || !(await socketRefused(endpoint))) return null;
    // A POSIX socket pathname may survive a crash. Never follow or remove a
    // symlink or a regular file at this path.
    try {
      const stat = fs.lstatSync(endpoint);
      if (!stat.isSocket() || stat.uid !== process.getuid?.()) {
        logger.warn('daemon start coordination unavailable (unsafe stale socket); starting without it');
        return UNCOORDINATED_START;
      }
      fs.unlinkSync(endpoint);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn(`daemon start coordination unavailable (${startLockFailureReason(error)}); starting without it`);
        return UNCOORDINATED_START;
      }
    }
  }
  logger.warn('daemon start coordination unavailable (stale socket remained); starting without it');
  return UNCOORDINATED_START;
}

function releaseStartLock(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function startWaitBound(home: string, mode?: 'direct' | 'wrapped'): number {
  const selected = mode ?? daemonStartMode(home, false);
  if (selected === 'wrapped') return WRAPPED_START_TIMEOUT_MS;
  return process.platform === 'win32' ? WINDOWS_DIRECT_START_TIMEOUT_MS : AUTO_START_TIMEOUT_MS;
}

/** Select the same start path that ensureDaemon will use for this environment. */
function useStartWrapper(configured: DaemonConfig['daemon'], direct: boolean | undefined, env: NodeJS.ProcessEnv): boolean {
  const condition = configured?.startWithOnlyIfEnvContains;
  return direct !== true && envValue(env, 'SHELLPUPPET_DAEMON_DIRECT') !== '1' &&
    configured?.startWith !== undefined &&
    (condition === undefined || Object.values(env).some((value) => value?.includes(condition)));
}

export function daemonStartMode(home: string, direct: boolean | undefined, env: NodeJS.ProcessEnv = process.env): 'direct' | 'wrapped' {
  return useStartWrapper(readDaemonConfig(home).config.daemon, direct, env) ? 'wrapped' : 'direct';
}

function callDeadline(home: string, logger: Logger, limitMs?: number, direct?: boolean): number {
  const arrived = Date.now();
  const hold = readRestartHold(home, logger);
  const bound = hold?.replacing === undefined ? startWaitBound(home, daemonStartMode(home, direct)) :
    RESTART_STOP_TIMEOUT_MS + startWaitBound(home, hold.replacing.startMode);
  return arrived + Math.min(bound, limitMs ?? bound);
}

/** Hold the start endpoint while a daemon verb stops and replaces a daemon. */
export async function withDaemonStartLock<T>(options: ClientOptions, action: (lock: Exclude<StartLockClaim, null>) => Promise<T>): Promise<T> {
  const home = options.home ?? shellpuppetHome();
  const deadline = Date.now() + startWaitBound(home, daemonStartMode(home, options.direct));
  let start = fs.existsSync(home) ? undefined : prepareStart(home, deadline);
  let lock: StartLockClaim = null;
  while (Date.now() < deadline) {
    lock = await claimStartLock(home, options.logger ?? NULL_LOGGER);
    if (lock !== null) break;
    start ??= prepareStart(home, deadline);
    await new Promise((resolve) => setTimeout(resolve, Math.min(AUTO_START_POLL_MS, Math.max(1, deadline - Date.now()))));
  }
  if (lock === null) {
    start?.log.error(pendingStartMessage);
    throw new DaemonStartError(pendingStartMessage);
  }
  try { return await action(lock); }
  finally { if (lock !== UNCOORDINATED_START) await releaseStartLock(lock); }
}

/** A removed or expired hold returns control to the caller's ordinary start loop. */
async function waitForHeldDaemon(options: ClientOptions, home: string, deadline: number): Promise<DaemonConnection | null> {
  while (Date.now() < deadline) {
    const hold = readRestartHold(home, options.logger ?? NULL_LOGGER);
    if (hold === null) return null;
    // The coordinator owns the transition. A failed health check can mean
    // the old listener closed or the replacement is still starting.
    const state = readDaemonState(home);
    const remaining = deadline - Date.now();
    let alive: HealthResponse | null;
    try { alive = state !== null && remaining > 0 ? await health(state.port, Math.min(HEALTH_TIMEOUT_MS, remaining), state) : null; }
    catch (error) {
      if (!(error instanceof DaemonPortOccupiedError) || state === null || await daemonRunning(state)) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(AUTO_START_POLL_MS, Math.max(1, deadline - Date.now()))));
      continue;
    }
    const currentHold = readRestartHold(home, options.logger ?? NULL_LOGGER);
    if (currentHold === null) return null;
    if (alive !== null && state !== null && Date.now() < deadline) {
      // The listener may have changed while the old record was still visible.
      // Only use the credential of the current, matching publication.
      const current = readDaemonState(home);
      if (current !== null && current.port === state.port && current.pid === alive.pid &&
          typeof current.instanceId === 'string' && current.instanceId.length > 0 &&
          current.instanceId === alive.instanceId && current.instanceId !== currentHold.replacing?.instanceId) {
        try { return await verifiedDaemonConnection(current, alive); }
        catch (error) {
          if (!(error instanceof DaemonPortOccupiedError) || await daemonRunning(current)) throw error;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(AUTO_START_POLL_MS, Math.max(1, deadline - Date.now()))));
  }
  const hold = readRestartHold(home, options.logger ?? NULL_LOGGER);
  if (hold === null) return null;
  throw restartHoldError(hold);
}

/** Let daemon stop and restart wait for a pending start without starting one. */
export async function waitForPendingDaemon(options: ClientOptions = {}): Promise<DaemonConnection | null> {
  const home = options.home ?? shellpuppetHome();
  if (!fs.existsSync(home)) return discoverDaemon(options);
  const deadline = callDeadline(home, options.logger ?? NULL_LOGGER, options.startWaitTimeoutMs);
  while (Date.now() < deadline) {
    const pendingHold = readRestartHold(home, options.logger ?? NULL_LOGGER);
    if (pendingHold !== null) {
      const existing = await waitForHeldDaemon(options, home, deadline);
      if (existing !== null) return existing;
      continue;
    }
    const lock = await claimStartLock(home, options.logger ?? NULL_LOGGER);
    if (lock !== null) {
      try {
        if (readRestartHold(home, options.logger ?? NULL_LOGGER) !== null) continue;
        const existing = await discoverDaemon(options, deadline);
        if (readRestartHold(home, options.logger ?? NULL_LOGGER) !== null) continue;
        return existing;
      }
      finally { if (lock !== UNCOORDINATED_START) await releaseStartLock(lock); }
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(AUTO_START_POLL_MS, Math.max(1, deadline - Date.now()))));
  }
  throw new Error(pendingStartMessage);
}

function versionWarnings(daemonVersion: string): string[] {
  const own = packageVersion();
  if (daemonVersion === own) return [];
  // Design §9: two clones at different versions sharing one daemon is a real
  // source of confusion, so warn loudly, with the one-command remedy.
  return [
    `Daemon version ${daemonVersion} does not match this client (${own}). ` +
      `Behaviour may differ: run "shellpuppet daemon restart" to start the daemon ` +
      `from this client's build.`,
  ];
}

function daemonConnection(state: DaemonState, alive: HealthResponse): DaemonConnection {
  return {
    port: state.port,
    token: state.token,
    pid: state.pid,
    version: alive.version,
    instanceId: alive.instanceId,
    clientProof: state.clientProof,
    inputSubmitMode: alive.inputSubmitMode,
    warnings: versionWarnings(alive.version),
  };
}

async function verifiedDaemonConnection(state: DaemonState, alive: HealthResponse): Promise<DaemonConnection> {
  if (state.clientProof === 1) {
    if (alive.pid !== state.pid || alive.instanceId !== state.instanceId) throw new DaemonPortOccupiedError();
    if (alive.proved !== true) {
      const socket = await openProvedSocket(state);
      socket.destroy();
    }
  }
  return daemonConnection(state, alive);
}

/**
 * Discover a healthy daemon via `~/.shellpuppet/daemon.json`, or return null.
 *
 * A record whose daemon has gone (crash, reboot) is stale and is cleared. A
 * daemon that is still running but slow to answer is busy, not gone (design
 * §2.3): it gets longer to answer, and if it still does not, the caller gets a
 * `DaemonNotAnsweringError`. Its record stays, so no second daemon starts
 * beside it.
 */
export async function discoverDaemon(options: ClientOptions = {}, deadline?: number): Promise<DaemonConnection | null> {
  const home = options.home ?? shellpuppetHome();
  const state = readDaemonState(home);
  if (state === null) return null;
  const remaining = (): number => deadline === undefined ? Number.POSITIVE_INFINITY : deadline - Date.now();
  const clearedAsGone = async (): Promise<boolean> => {
    const left = remaining();
    if (left <= 0 || await daemonRunning(state, Math.min(5_000, left))) return false;
    // The next owner transfers the predecessor along with discovery. Even a
    // dead daemon's record can be the only durable evidence for a snapshot.
    if (!hasRestartEvidence(state)) {
      (options.logger ?? NULL_LOGGER).info('clearing stale daemon.json', { pid: state.pid });
      await withRemovalOwner(home, ownedHome => removeDaemonStateIf(ownedHome, state));
    }
    return true;
  };
  try {
    const firstHealthTimeout = remaining();
    let alive = firstHealthTimeout > 0 ? await health(state.port, Math.min(HEALTH_TIMEOUT_MS, firstHealthTimeout), state) : null;
    if (alive === null) {
      if (await clearedAsGone()) return null;
      for (const timeoutMs of PATIENT_HEALTH_TIMEOUTS_MS) {
        const left = remaining();
        if (left <= 0) break;
        alive = await health(state.port, Math.min(timeoutMs, left), state);
        if (alive !== null) break;
      }
      if (alive === null) {
        // It may have gone while it was given longer to answer.
        if (await clearedAsGone()) return null;
        throw new DaemonNotAnsweringError(state.pid, state.port, daemonStatePath(home));
      }
    }
    return await verifiedDaemonConnection(state, alive);
  } catch (error) {
    if (error instanceof DaemonPortOccupiedError && await clearedAsGone()) return null;
    if (error instanceof DaemonProofNotAnsweringError) {
      if (await clearedAsGone()) return null;
      throw new DaemonNotAnsweringError(state.pid, state.port, daemonStatePath(home));
    }
    throw error;
  }
}

/**
 * Return a healthy daemon connection, auto-starting the daemon if needed.
 * A busy incumbent, a blocked cleanup and a health timeout have distinct errors.
 */
export async function ensureDaemon(options: ClientOptions = {}, heldLock?: Exclude<StartLockClaim, null>): Promise<DaemonConnection> {
  const home = options.home ?? shellpuppetHome();
  return ensureDaemonUntil(options, heldLock, callDeadline(home, options.logger ?? NULL_LOGGER,
    options.startWaitTimeoutMs, options.direct));
}

async function ensureDaemonUntil(options: ClientOptions, heldLock: Exclude<StartLockClaim, null> | undefined, waitDeadline: number): Promise<DaemonConnection> {
  const logger = options.logger ?? NULL_LOGGER;
  const home = options.home ?? shellpuppetHome();
  const directValue = process.env['SHELLPUPPET_DAEMON_DIRECT'];
  if (directValue !== undefined && directValue !== '1' && !warnedInvalidDirect) {
    logger.warn('ignoring invalid SHELLPUPPET_DAEMON_DIRECT; only 1 is recognised');
    warnedInvalidDirect = true;
  }

  let start = fs.existsSync(home) ? undefined : prepareStart(home, waitDeadline);
  let lock: StartLockClaim = heldLock ?? null;
  while (heldLock === undefined && Date.now() < waitDeadline) {
    const hold = readRestartHold(home, logger);
    if (hold !== null) {
      // A peer can arrive at the start of a ten-second stop, followed by the
      // platform's direct or configured startWith bound.
      const replacement = await waitForHeldDaemon(options, home, waitDeadline);
      if (replacement !== null) return replacement;
      continue;
    }
    const existing = await discoverDaemon(options, waitDeadline);
    if (readRestartHold(home, logger) !== null) continue;
    if (existing !== null) return existing;
    lock = await claimStartLock(home, logger);
    if (lock !== null) {
      const claimedHold = readRestartHold(home, logger);
      if (claimedHold === null) break;
      if (lock !== UNCOORDINATED_START) await releaseStartLock(lock);
      lock = null;
      continue;
    }
    start ??= prepareStart(home, waitDeadline);
    await new Promise((resolve) => setTimeout(resolve, Math.min(AUTO_START_POLL_MS, Math.max(1, waitDeadline - Date.now()))));
  }
  if (lock === null) {
    start?.log.error(pendingStartMessage);
    throw new DaemonStartError(pendingStartMessage);
  }
  let handoff: Awaited<ReturnType<typeof openWrappedStart>> | undefined;
  let spawnedWrapper: ChildProcess | undefined;
  let directChild: ChildProcess | undefined;
  let previousInstance: string | undefined;
  let healthy = false;
  try {
    const heldBeforeDiscovery = heldLock === undefined && readRestartHold(home, logger) !== null;
    const wonWhileClaiming = heldBeforeDiscovery ? null : await discoverDaemon(options, waitDeadline);
    if (heldBeforeDiscovery || (heldLock === undefined && readRestartHold(home, logger) !== null)) {
      // An uncoordinated holder could publish a hold during discovery.
      // Release our endpoint before waiting so an explicit start can use it.
      if (lock !== UNCOORDINATED_START) await releaseStartLock(lock);
      lock = UNCOORDINATED_START;
      const replacement = await waitForHeldDaemon(options, home, waitDeadline);
      if (replacement !== null) return replacement;
      return ensureDaemonUntil(options, undefined, waitDeadline);
    }
    if (wonWhileClaiming !== null) return wonWhileClaiming;
    const entry = options.daemonEntry ?? defaultDaemonEntry();
    const cwd = daemonWorkingDirectory();
    const env = childEnv(process.platform, process.env, { SHELLPUPPET_HOME: home });
    // An old parent may still carry the removed diagnostic variable.
    for (const name of Object.keys(env)) {
      if (name.toUpperCase() === 'SHELLPUPPET_START_STAGE_ID') delete env[name];
    }
    removeClaimCredentials(env);
    const startingAt = Date.now();
    const mode = daemonStartMode(home, options.direct, env);
    const startDeadline = Math.min(waitDeadline, startingAt + startWaitBound(home, mode));
    const reserveLauncher = process.platform === 'win32' && mode === 'wrapped';
    if (!start || reserveLauncher) start = prepareStart(home, startDeadline, reserveLauncher);
    const checkedAt = Date.now();
    const postCheckDeadline = mode === 'direct' && process.platform === 'win32' ?
      Math.min(startDeadline, checkedAt + (options.directStartTimeoutMs ?? WINDOWS_POST_CHECK_TIMEOUT_MS)) : startDeadline;
    if (checkedAt >= postCheckDeadline) throw stageTimeout('client permission check', startingAt);
    const parsed = readDaemonConfig(home);
    for (const problem of parsed.problems) {
      if ((problem.startsWith('daemon.') || problem.startsWith('daemon must') || problem.startsWith('daemon has')) &&
          !reportedStartConfigProblems.has(problem)) {
        logger.warn(problem);
        reportedStartConfigProblems.add(problem);
      }
    }
    const configured = parsed.config.daemon;
    const wrapped = useStartWrapper(configured, options.direct, env);
    const wrapper = wrapped ? configured?.startWith : undefined;
    const program = wrapper?.[0];
    const programName = program === undefined ? undefined : path.basename(program);
    let command = process.execPath;
    let args = [entry];
    if (wrapper !== undefined) {
      try {
        if (process.platform === 'win32') {
          setEnvValue(env, process.platform, 'SHELLPUPPET_HOME', path.resolve(home));
          // The configuration can change between the initial mode check and
          // reading it from the verified home.
          if (!reserveLauncher) start = prepareStart(home, startDeadline, true);
          if (!start.launcher) throw new DaemonStartError('Could not prepare the private Windows daemon launcher.');
          try { handoff = await openWrappedStart(home, entry, logger, start.launcher); }
          catch { throw new DaemonStartError('Could not prepare the private Windows daemon launcher.'); }
          if (Date.now() >= startDeadline) throw stageTimeout('waiting for the daemon to spawn', checkedAt);
          setEnvValue(env, process.platform, WRAPPED_START_ID, handoff.id);
        }
        ({ command, args } = planDaemonStart(wrapper, handoff?.launcher ?? entry, cwd ?? process.cwd(), env));
      } catch (error) {
        const raced = await discoverDaemon(options, startDeadline);
        if (raced !== null) return raced;
        throw error;
      }
    }
    setEnvValue(env, process.platform, 'SHELLPUPPET_DAEMON_STARTED_WRAPPED', wrapped ? '1' : '0');
    if (Date.now() >= postCheckDeadline) throw stageTimeout('waiting for the daemon to spawn', checkedAt);
    logger.info('auto-starting daemon', { wrapped });
    let startError = false;
    let childExitAt: number | null = null;
    let child: ChildProcess;
    try {
      if (!wrapped) previousInstance = readDaemonState(home)?.instanceId;
      child = spawn(command, args, {
        detached: true,
        stdio: 'ignore', // MUST be 'ignore': inherited handles hang the caller (§2.2)
        windowsHide: true,
        shell: false,
        env,
        ...(cwd !== undefined ? { cwd } : {}),
      });
      if (wrapped) spawnedWrapper = child;
      else directChild = child;
    } catch {
      if (programName !== undefined) {
        throw new DaemonStartError(`daemon.startWith program ${programName} could not be started.`);
      }
      throw new DaemonStartError('The ShellPuppet daemon process could not be started.');
    }
    // A process that cannot start reports it as an 'error' event, which with no
    // listener would end this client. The poll below reports the failure.
    child.on('error', (error) => {
      startError = true;
      childExitAt = Date.now();
      logger.warn(programName === undefined ? 'the daemon process did not start' :
        `daemon.startWith program ${programName} did not start`, { code: (error as NodeJS.ErrnoException).code });
    });
    child.on('exit', () => { childExitAt = Date.now(); });
    child.unref();
    const spawnedAt = Date.now();
    const cleanupRefused = () => handoff?.cleanupRefused || directChild?.exitCode === DISCOVERY_CLEANUP_EXIT;

    // A healthy /health response is success regardless of what happened to the
    // child we spawned (§2.2). Check health before consuming a cleanup refusal.
    const timeoutMs = wrapped ? (options.wrappedStartTimeoutMs ?? WRAPPED_START_TIMEOUT_MS) :
      process.platform === 'win32' ? (options.directStartTimeoutMs ?? WINDOWS_POST_CHECK_TIMEOUT_MS) : AUTO_START_TIMEOUT_MS;
    const deadline = Math.min(Date.now() + timeoutMs, postCheckDeadline);
    while (Date.now() < deadline) {
      const state = readDaemonState(home);
      if (state !== null) {
        let alive: HealthResponse | null;
        try { alive = await health(state.port, Math.min(HEALTH_TIMEOUT_MS, Math.max(1, deadline - Date.now())), state); }
        catch (error) {
          if (!(error instanceof DaemonPortOccupiedError) || await daemonRunning(state)) throw error;
          alive = null;
        }
        if (alive !== null) {
          const connection = await verifiedDaemonConnection(state, alive);
          healthy = true;
          return connection;
        }
      }
      if (cleanupRefused()) break;
      if (wrapped && !handoff?.launched && childExitAt !== null && Date.now() - childExitAt >= EARLY_WRAPPER_EXIT_GRACE_MS) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(AUTO_START_POLL_MS, Math.max(1, deadline - Date.now()))));
    }
    if (cleanupRefused()) throw new DiscoveryCleanupError(home);
    // A POSIX wrapper may forward, replace or independently return this status.
    if (wrapped && !handoff && child.exitCode === DISCOVERY_CLEANUP_EXIT) {
      throw new DaemonStartError(
        `The wrapper returned the discovery cleanup status. Check daemon.log in the ShellPuppet home "${home}" before starting again.`);
    }
    if (!wrapped && process.platform === 'win32' && Date.now() >= deadline) {
      throw stageTimeout('waiting for the daemon to become healthy', spawnedAt);
    }
    const logHint = wrapped && !handoff
      ? `Check daemon.log in the ShellPuppet home "${home}" for a discovery cleanup refusal or other startup error.`
      : 'Check daemon.log.';
    if (heldLock === undefined && Date.now() >= waitDeadline) {
      throw new DaemonStartError(wrapped && !handoff ? pendingStartMessage + ' ' + logHint : pendingStartMessage);
    }
    if (programName !== undefined) {
      throw new DaemonStartError(`daemon.startWith program ${programName} ${startError ? 'could not be started' :
        childExitAt !== null && Date.now() < deadline ? 'exited before the daemon became healthy' :
        `did not produce a healthy daemon within ${String(timeoutMs / 1_000)} s`}. ${logHint}`);
    }
    throw new DaemonStartError(`The ShellPuppet daemon did not become healthy within ${String(timeoutMs / 1_000)} s. Check daemon.log in the ShellPuppet home.`);
  } catch (error) {
    // A library or OS error can include argv, paths or environment values.
    start?.log.error(error instanceof DaemonStartError ? error.message : 'ShellPuppet could not start its daemon.');
    throw error;
  } finally {
    try {
      if (!healthy && directChild?.pid && directChild.exitCode === null && directChild.signalCode === null) {
        // A stale record can name a reused PID. Only a new publication makes
        // this child discoverable to stop and to peers that may have used it.
        const state = readDaemonState(home);
        if (state?.pid !== directChild.pid || !state.instanceId || state.instanceId === previousInstance) {
          directChild.ref();
          const exited = once(directChild, 'exit');
          directChild.kill('SIGKILL');
          await exited;
        }
      }
      const cleanupDeadline = Date.now() + WRAPPER_CLEANUP_TIMEOUT_MS;
      const published = await handoff?.finish(WRAPPER_CLEANUP_TIMEOUT_MS);
      if (!healthy && !published && spawnedWrapper) await endSpawnedWrapper(spawnedWrapper, logger, cleanupDeadline);
    } finally {
      try {
        if (start?.launcher) fs.rmSync(start.launcher, { force: true });
      } catch {
        logger.warn('Could not remove the expired private Windows daemon launcher.');
      } finally {
        if (heldLock === undefined && lock !== UNCOORDINATED_START) await releaseStartLock(lock);
      }
    }
  }
}

export interface ApiResponse {
  status: number;
  body: unknown;
  recordedResumeId?: string;
}

/** JSON already serialised by the caller for an exact wire-size check. */
export class EncodedJson {
  constructor(readonly text: string) {}
}

type ClientHttpResponse = Pick<Response, 'ok' | 'status' | 'headers' | 'json' | 'text'>;

async function provedRequest(conn: DaemonConnection, method: string, route: string,
  headers: Record<string, string>, body: string | undefined, signal: AbortSignal | undefined): Promise<ClientHttpResponse> {
  const socket = await openProvedSocket(conn, signal);
  const agent = new http.Agent({ keepAlive: false, maxSockets: 1 });
  let attached = false;
  agent.createConnection = () => {
    if (attached) throw new DaemonPortOccupiedError();
    attached = true;
    return socket;
  };
  try {
    return await new Promise<ClientHttpResponse>((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: conn.port, path: route, method,
        headers, agent, signal }, res => {
        const chunks: Buffer[] = [];
        const content = new Promise<string>((resolveBody, rejectBody) => {
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.once('end', () => { agent.destroy(); resolveBody(Buffer.concat(chunks).toString('utf8')); });
          res.once('error', rejectBody);
          res.once('aborted', () => rejectBody(new Error('Daemon response ended early.')));
        });
        const replyHeaders = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (typeof value === 'string') replyHeaders.set(name, value);
          else if (Array.isArray(value)) replyHeaders.set(name, value.join(', '));
        }
        resolve({ status: res.statusCode ?? 0, ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
          headers: replyHeaders, text: () => content, json: async () => JSON.parse(await content) as unknown });
      });
      req.once('error', reject);
      // One end call lets Node send the length instead of a chunked body.
      req.end(body);
    });
  } catch (error) {
    agent.destroy();
    socket.destroy();
    throw error;
  }
}

/**
 * One authenticated JSON request. If the daemon has gone since discovery
 * (stale state), re-ensure once and retry, because one-shot clients meet this
 * whenever the daemon idle-stopped moments earlier; with `autoStart: false`,
 * throw `DaemonGoneError` instead.
 *
 * A request that fails while its daemon is still running is reported, never
 * retried against another daemon. The caller holds session ids from this
 * daemon, and another would answer "no such session" for sessions that are
 * still running here.
 */
export async function request(
  connection: DaemonConnection,
  method: string,
  path: string,
  body?: unknown,
  options: ClientOptions & { signal?: AbortSignal; submitMode?: 'auto' | 'on' | 'off'; expectedInstanceId?: string;
    observeStopUntil?: number } = {},
): Promise<ApiResponse> {
  const actor = typeof options.actor === 'function' ? options.actor() : options.actor;
  const starting = method === 'POST' && ['/sessions', '/launcher/launch'].includes(path);
  const selected: unknown = starting && body instanceof EncodedJson ? JSON.parse(body.text) : body;
  const explicitParent = starting && selected && typeof selected === 'object' && 'parent' in selected && selected.parent !== undefined;
  if (explicitParent && !options.expectedInstanceId && !process.env['SHELLPUPPET_DAEMON_INSTANCE']) {
    return { status: 400, body: { error: 'Supply the daemon instance shown with the selected parent.' } };
  }
  const session = process.env['SHELLPUPPET_SESSION'];
  const sessionToken = process.env['SHELLPUPPET_SESSION_TOKEN'];
  const sessionInstance = process.env['SHELLPUPPET_DAEMON_INSTANCE'];
  const marked = session !== undefined || sessionToken !== undefined || sessionInstance !== undefined;
  const claim = options.claim === undefined ? process.env['SHELLPUPPET_CLAIM'] : options.claim;
  const supervised = starting && (path !== '/sessions' || marked || claim != null || explicitParent || options.expectedInstanceId !== undefined);
  const selectionInstance = method === 'GET' && path.endsWith('/parent-observation') ? connection.instanceId : undefined;
  const attempt = async (conn: DaemonConnection): Promise<ApiResponse> => {
    options.signal?.throwIfAborted();
    const presentIdentity = session !== undefined && sessionToken !== undefined
      && sessionInstance !== undefined && sessionInstance === conn.instanceId;
    const agent = process.env['SHELLPUPPET_PROFILE_AGENT'];
    const resumeIds = presentIdentity && agent ? agentResumeIds(moduleFor(agent), process.env).filter(validResumeId) : [];
    const fileResumeId = presentIdentity && agent === 'claude' && validResumeId(options.observedResumeId)
      ? options.observedResumeId : undefined;
    const claimParts = claim?.match(/^(claim_[a-f0-9]{32}):(.+)$/);
    if (starting && typeof claim === 'string' && !claimParts) {
      return { status: 403, body: { error: START_PARENT_REFUSAL, code: 'invalid-claim' } };
    }
    const route = supervised ? '/v1/supervised' + path : path;
    const expectedInstanceId = options.expectedInstanceId ?? selectionInstance ?? (supervised ? sessionInstance ?? conn.instanceId : undefined);
    const headers = {
        authorization: `Bearer ${conn.token}`,
        ...(options.observeStopUntil !== undefined ? { 'x-shellpuppet-stop-deadline': String(options.observeStopUntil) } : {}),
        ...(marked ? { 'x-shellpuppet-inside-session': '1' } : {}),
        ...(actor !== undefined ? { 'x-shellpuppet-actor': actor } : {}),
        ...(presentIdentity ? {
          ...(resumeIds[0] ? { 'x-shellpuppet-resume-id': resumeIds[0], 'x-shellpuppet-resume-ids': resumeIds.join(',') } : {}),
          ...(fileResumeId ? { 'x-shellpuppet-claude-file-resume-id': fileResumeId } : {}),
          'x-shellpuppet-session': session,
          'x-shellpuppet-session-token': sessionToken,
        } : {}),
        ...(!presentIdentity && claimParts !== null && claimParts !== undefined ? {
          'x-shellpuppet-claim': claimParts[1]!,
          'x-shellpuppet-claim-secret': claimParts[2]!,
        } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(options.submitMode !== undefined ? { 'x-shellpuppet-submit': options.submitMode } : {}),
        ...(expectedInstanceId !== undefined ? { 'x-shellpuppet-expected-instance': expectedInstanceId } : {}),
      };
    const requestBody = body === undefined ? undefined : body instanceof EncodedJson ? body.text : JSON.stringify(body);
    const response = conn.clientProof === 1
      ? await provedRequest(conn, method, route, headers, requestBody, options.signal)
      : await fetch(`http://127.0.0.1:${String(conn.port)}${route}`, {
        method, signal: options.signal, headers, ...(requestBody === undefined ? {} : { body: requestBody }),
      });
    const stopInfo = options.observeStopUntil === undefined ? null : response.headers.get('x-shellpuppet-stop-info');
    if (stopInfo !== null && response.ok) {
      // Keep this preflight connected during watcher setup. The caller aborts
      // it on return, including on refusal or a failed identity check.
      void response.text().catch(() => {});
      return { status: response.status, body: { completion: JSON.parse(stopInfo) as unknown } };
    }
    const payload: unknown = await response.json();
    if (supervised && response.status === 404 && payload && typeof payload === 'object' && 'path' in payload && payload.path === route) {
      return { status: 404, body: { error: 'This daemon does not support supervised starts. Upgrade the daemon to start with this parent or identity.' } };
    }
    return { status: response.status, body: payload,
      recordedResumeId: response.headers.get('x-shellpuppet-resume-id-recorded') ?? undefined };
  };

  try {
    return await attempt(connection);
  } catch (error) {
    // Cancellation belongs to this call, not to daemon discovery or retry.
    if (options.signal?.aborted === true) throw error;
    // A failed proof precedes every authenticated byte, so every request can recover.
    const refused = error instanceof TypeError && (error.cause as NodeJS.ErrnoException | undefined)?.code === 'ECONNREFUSED';
    const beforeRequest = connection.clientProof === 1 && (refused || error instanceof DaemonProofNotAnsweringError ||
      (error instanceof DaemonPortOccupiedError && error.beforeRequest));
    if (!beforeRequest && (supervised || (starting && !refused) || options.submitMode !== undefined)) throw error;
    const running = await daemonRunning(connection);
    if (error instanceof DaemonPortOccupiedError && running) throw error;
    if (error instanceof DaemonProofNotAnsweringError && running) {
      throw new DaemonNotAnsweringError(connection.pid, connection.port,
        daemonStatePath(options.home ?? shellpuppetHome()));
    }
    if (running) {
      const pid = String(connection.pid);
      throw new Error(
        `The ShellPuppet daemon (pid ${pid}, port ${String(connection.port)}) did not complete ` +
          `the request: ${error instanceof Error ? error.message : String(error)}. Its process ` +
          `is still running, so this client stays with it rather than starting another; try ` +
          `again shortly. If this persists, check that pid ${pid} is a ShellPuppet daemon. If ` +
          `it is not, restart this client, first deleting daemon.json in the ShellPuppet home if it still names pid ` +
          `${pid}.`,
        { cause: error },
      );
    }
    if (options.autoStart === false) {
      throw new DaemonGoneError(connection.pid, connection.port, { cause: error });
    }
    const fresh = await ensureDaemon(options);
    connection.port = fresh.port;
    connection.token = fresh.token;
    connection.pid = fresh.pid;
    connection.version = fresh.version;
    connection.instanceId = fresh.instanceId;
    connection.clientProof = fresh.clientProof;
    connection.inputSubmitMode = fresh.inputSubmitMode;
    return attempt(fresh);
  }
}
