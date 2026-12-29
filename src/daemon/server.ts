/**
 * The ShellPuppet daemon: one per user, owns every PTY, serves clients and
 * viewers (design §2). Binds 127.0.0.1 on an OS-assigned port, publishes its
 * discovery record atomically and defends the loopback surface (§4.2):
 * Host-header validation on every request, Origin validation on WebSocket
 * upgrades, bearer-token auth on the API, no CORS headers at all.
 */

import { hasAgentShellNoColor, moduleFor } from '../agents/index.js';
import * as fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { SessionManager, PolicyViolationError, ParentEndedDuringStart, RetryableConptyStartError, SessionStartError } from '../core/manager.js';
import { limitConsoleHostEndCommands, pendingConsoleHostReleases, sweepConsoleHostsOnStop } from '../core/windowsConsoleHost.js';
import { Mailbox, MailboxError, NAME_PATTERN, buildNudgeBatch } from '../core/mailbox.js';
import type { HeldMail, MailboxEntry, ParentNoticeMetadata, ParticipantRef, SavedClaim } from '../core/mailbox.js';
import { OCCUPIED_OWN_LINE, unreadableInput, type UnreadableReason } from '../core/nudge.js';
import { readingContext } from '../core/readingContext.js';
import { signatureOverBudgetLog, DEFAULT_VIEWER_LAUNCH_MODE, buildMessagingPolicy, DEFAULT_NUDGE_INTERVAL_MS, DEFAULT_NUDGES_PER_MINUTE } from './config.js';
import { NudgeScheduler } from './nudgeScheduler.js';
import { MailboxFeeds } from './mailboxFeeds.js';
import { ConfigReload, parseConfigCandidate, unavailableConfig } from './configReload.js';
import { ConfigPermissions, ConfigWatcher } from './configWatcher.js';
import { standaloneOptions } from './standaloneOptions.js';
import { ScheduleStore, PromptScheduler } from './schedules.js';
import type { Schedule, ScheduleOutcome } from './schedules.js';
import type { NudgeAbortReason } from '../core/session.js';
import type { MessagingConfig } from './config.js';
import {
  CommandNotFoundError,
  DEFAULT_SESSION_ENV,
  AutomaticInputHeld, MailNudgeWriteError, PersonInputQueued, SessionInputFailedError,
  SessionProgramEndedError,
  TemporaryResizeNotReadyError,
  UNCONFIRMED_OWN_LINE,
  WindowsWithoutConPTYError,
  credentialShapedNames,
  submitOutcome,
} from '../core/session.js';
import { NativePtyUnavailableError } from '../core/nativePty.js';
import { checkSessionCapacity, commandLine, compilePolicy, evaluateCommand } from '../core/policy.js';
import type { CompiledPolicy } from '../core/policy.js';
import { keyToBytes, knownKeys } from '../core/keys.js';
import { findOnScreen } from '../core/find.js';
import { screenShows } from '../core/echo.js';
import { RegexBudgetError } from '../core/regexBudget.js';
import { dialogRuleRemoved } from '../core/dialogs.js';
import { detectPrompt } from '../core/promptDetector.js';
import { visibleDecision, decisionAtKnownWidth, decisionAtNewWidth, sameClaudeCommand, previewForReport, REPORT_REPAINT_GRACE_MS, type PermissionPreview, type VisibleDecision } from '../core/promptText.js';
import { markFilteredSelectedOption } from '../core/selection.js';
import type { StyledLine } from '../core/renderer.js';
import { ParentNotices, heldMailNoticeBody, heldMailSummary, noticeBody } from './parentNotices.js';
import { ParentTransfers } from './parentTransfers.js';
import type { PauseKind } from '../core/mailbox.js';
import type { DetectedPrompt } from '../core/promptDetector.js';
import { WaitConditionError } from '../core/waiter.js';
import { agentNames, filteredView, hideReasoning, latestResult, programName, signatureForSession } from '../core/reasoning.js';
import type { CompiledSignature, FilteredLines } from '../core/reasoning.js';
import type { Session } from '../core/session.js';
import { ScreenAge } from './screenAge.js';
import { START_PARENT_REFUSAL, unchangedMinutes, validResumeId, DEFAULT_WAIT_TIMEOUT_MS, isEnvName, MAX_BODY_BYTES, MAX_WAIT_TIMEOUT_MS, WAIT_POLL_INTERVAL_MS, howSessionEnded } from '../core/types.js';
import type {
  Logger,
  PolicyConfig,
  SessionOptions,
  SessionEnvMode,
  SessionSummary,
  WaitCondition,
} from '../core/types.js';
import {
  DASHBOARD_COOKIE,
  type DashboardProof,
  TokenStore,
  VIEWER_COOKIE,
  VIEWER_GRANT_TTL_MS,
  bearerToken,
  cookieValues,
  dashboardCookie,
  dashboardProofFromProtocol,
  tokensEqual,
  viewerCookie,
} from './auth.js';
import { AuditHistory, createAuditor, NULL_AUDITOR } from './audit.js';
import { clientProof, validClientNonce } from './clientProof.js';
import { BrowserChildren, DashboardPlacementBatch } from './dashboardPlacement.js';
import { findBrowser, launchDashboard, launchViewer } from './viewerLauncher.js';
import type { ViewerLaunchResult } from './viewerLauncher.js';
import {
  DEFAULT_CAPTURE_TIMEOUT_MS,
  MAX_CAPTURE_TIMEOUT_MS,
  MIN_CAPTURE_TIMEOUT_MS,
  CaptureFailure,
  STALE_PROFILE_AGE_MS,
  captureProfileRoot,
  captureViewer,
  normaliseScreenshotRows,
  sweepCaptureProfiles,
} from './screenshot.js';
import type { ViewerLaunchConfig } from './viewerLauncher.js';
import type { Auditor } from './audit.js';
import { MessageIds, MessageIdsHeldError } from './messageIds.js';
import { IdUnavailableError } from './idSequence.js';
import { SessionIds } from './sessionIds.js';
import {
  claimDaemonState,
  hasRestartEvidence,
  isRestartInstanceId,
  HomeIdentityError,
  HomeOwnershipError,
  isHomeError,
  readHomeRecord,
  daemonStatePath,
  writePrivateRecord,
  writeVerifiedRecord,
  inspectDaemonState,
  readDaemonState,
  removeDaemonStateIf,
  removeDaemonStateIfNotARecord,
} from './paths.js';
import { acquireHomeOwner, AlreadyRunningError, type HomeOwner } from './homeOwner.js';
import { DAEMON_STOP_TIMEOUT_MS, daemonRunning } from './liveness.js';
import type { DaemonState, DaemonStateFile } from './paths.js';
import { restoreRestartSource, retryRestartSource, snapshotSourceId } from './restartSource.js';
import { packageVersion } from './meta.js';
import { terminalReportBatchKind } from './terminalReports.js';
import { ViewerSync } from './viewerSync.js';
import { startSocketHeartbeat } from './socketHeartbeat.js';
import type { SocketHeartbeat } from './socketHeartbeat.js';
import { SessionFeed } from './sessionFeed.js';
import { DashboardLayout, PREPARE_RESTART_MS, DASHBOARD_LAYOUT_FILE, dashboardChangeSchema, readSavedDashboardLayout, placementSchema, windowIdSchema } from './dashboardLayout.js';
import type { DashboardChange, DashboardPredecessor, SavedDashboardLayout } from './dashboardLayout.js';
import type { FeedFrame, FeedSummary } from './sessionFeed.js';
import {
  compileProfilePolicy,
  mailboxChannelProblem,
  copyDaemonEnv,
  describeProfileText,
  expandProfileText,
  resolveLaunchCommand,
  resolveAnyFolder,
} from './launchProfiles.js';
import type { LaunchFolder, LaunchProfile, LauncherConfig } from './launchProfiles.js';
import { DEFAULT_LAUNCHES_PER_MINUTE, listRootFolders, resolveRootFolder } from './launchProfiles.js';
import { chooseFolder, FOLDER_PICKER_TIMEOUT_MS, FolderPickerFailureError, FolderPickerUnavailableError, FolderPickerTimeoutError } from './folderPicker.js';

const DEFAULT_IDLE_MS = 30 * 60_000;
/** Stop waits this long for an automatic dashboard launch before continuing. */
const DASHBOARD_LAUNCH_SHUTDOWN_WAIT_MS = 3_000;
/** Stop waits this long for a cancelled desktop picker to exit. */
const FOLDER_PICKER_SHUTDOWN_WAIT_MS = 3_000;
const IDLE_CHECK_INTERVAL_MS = 60_000;
/**
 * How often a running daemon checks that daemon.json still names it, and
 * publishes it again when it is missing or names a daemon that has gone.
 */
const STATE_PUBLISH_CHECK_MS = 10_000;
/**
 * How long a naturally-exited session stays readable before it is reaped.
 * Long enough for an agent to come back and read the final screen; short
 * enough that a busy day of short-lived sessions does not ratchet memory.
 */
const EXITED_SESSION_GRACE_MS = 15 * 60_000;
/**
 * Prompt-stall detection: how often live screens are scanned for a
 * permission prompt, and how long the SAME prompt must persist before an
 * alert is emitted. The stall threshold exists so a prompt the human answers
 * within seconds never alerts at all: the alert is for prompts NOBODY is
 * looking at.
 */
const PROMPT_SCAN_INTERVAL_MS = 5_000;
const MAX_PROMPT_GEOMETRY_DEFERRAL_MS = 5_000;
const PROMPT_STALL_MS = 20_000;
// A repaint can leave a scan with no complete dialog. Keep the held prompt
// for one second, long enough for a TUI redraw. A one-off check at the end
// of that grace clears a lasting disappearance between normal scan beats.
const PROMPT_REPAINT_GRACE_MS = 1_000;

interface PromptGeometryGrace {
  cols: number;
  deadline: number;
  until: number;
  restoredOutput?: number;
}
/**
 * How long `verify` looks for typed text: a base, plus time for each
 * character, up to a ceiling. Some TUIs work through every keystroke before
 * they draw any of it: OpenCode draws a 300-character line all at once, about
 * 2.2 s after it arrives (about 7 ms a character). The allowance per
 * character leaves room for a slower machine; it is spent only when the text
 * does not show.
 */
const VERIFY_BASE_MS = 600;
const VERIFY_MS_PER_CHAR = 15;
const VERIFY_MAX_MS = 15_000;
/**
 * Scrollback lines carried in the snapshot a viewer receives (design §5). The
 * viewport is always complete; this bounds the history behind it. A 5,000-line
 * buffer at 160 columns serialises to ~700 KB in ~200 ms of daemon time, and
 * every grid change sends a fresh snapshot to every watcher, so the history
 * a snapshot carries is bounded at 2,000 lines.
 */
const VIEWER_SNAPSHOT_SCROLLBACK_LINES = 2_000;
/** Default size of the browser window a screenshot is taken in, in CSS pixels. */
const CAPTURE_WIDTH = 1_400;
const CAPTURE_HEIGHT = 900;
/**
 * Bounds on a grid derived from a browser window (§5).
 *
 * A viewport drives the grid, so the human's monitor would otherwise set what
 * the agent reads: a maximised 4K window at a small font asks for roughly
 * 380x100, and every snapshot the driving agent takes is then about 38,000
 * characters against about 4,000 at the 120x34 default. The bound travels with
 * every geometry frame; past it the page grows its text until this much grid
 * fills the window, then proposes that grid (§5).
 */
const MAX_VIEWPORT_COLS = 400;
const MAX_VIEWPORT_ROWS = 150;
/**
 * RIS plus erase-saved-lines, ahead of every snapshot: the viewer starts from
 * nothing, THROUGH its write queue, so anything it had queued applies before
 * the wipe and nothing stale can paint after it.
 */
const VIEWER_WIPE = '\x1bc\x1b[3J';

/** Bounded, text-free facts about a browser replay that disagrees with its source. */
function rowDifferenceDiagnostics(expected: readonly string[], actual: readonly string[]) {
  const differingRows: { row: number; expectedLength: number; actualLength: number; firstColumn: number }[] = [];
  let differenceCount = 0;
  for (let row = 0; row < Math.max(expected.length, actual.length); row++) {
    const left = expected[row] ?? '';
    const right = actual[row] ?? '';
    if (expected[row] === actual[row]) continue;
    differenceCount++;
    if (differingRows.length === 5) continue;
    let firstColumn = 0;
    while (firstColumn < Math.min(left.length, right.length) &&
        left[firstColumn] === right[firstColumn]) firstColumn++;
    differingRows.push({
      row, expectedLength: left.length, actualLength: right.length, firstColumn,
    });
  }
  return {
    differenceCount,
    expectedRowCount: expected.length,
    actualRowCount: actual.length,
    differingRows,
  };
}

/**
 * What a watcher is shown when the session ends: grey, on its own line
 * and identical whether it was sent live at the moment of exit or replayed
 * to someone who joined during the fifteen-minute grace. An end with no exit
 * code says why the session ended (`howSessionEnded`).
 */
function exitNotice(exitCode: number | null): string {
  const notice =
    exitCode === null ? `session ended: ${howSessionEnded(null)}` : `process exited: ${String(exitCode)}`;
  return `\r\n\x1b[90m[${notice}]\x1b[0m\r\n`;
}

/**
 * Static viewer assets, resolved once and served from a fixed allowlist.
 * There is no path concatenation from request input, so no traversal surface.
 * `../viewer/` is `dist/viewer/` in production (copied by the build) and
 * `src/viewer/` under the test runner; the xterm bundles come straight out of
 * node_modules via module resolution.
 */
const viewerDir = fileURLToPath(new URL('../viewer/', import.meta.url));
const nodeRequire = createRequire(import.meta.url);
const xtermJsPath = nodeRequire.resolve('@xterm/xterm');
const STATIC_ASSETS: Readonly<
  Record<string, { file: string; type: string; binary?: boolean }>
> = {
  '/viewer/viewer.js': { file: path.join(viewerDir, 'viewer.js'), type: 'text/javascript' },
  '/viewer/pane.js': { file: path.join(viewerDir, 'pane.js'), type: 'text/javascript' },
  '/viewer/viewer.css': { file: path.join(viewerDir, 'viewer.css'), type: 'text/css' },
  '/viewer/dashboard.js': { file: path.join(viewerDir, 'dashboard.js'), type: 'text/javascript' },
  '/viewer/dashboard-layout.js': { file: path.join(viewerDir, 'dashboard-layout.js'), type: 'text/javascript' },
  '/viewer/dashboard-folders.js': { file: path.join(viewerDir, 'dashboard-folders.js'), type: 'text/javascript' },
  '/viewer/dashboard.css': { file: path.join(viewerDir, 'dashboard.css'), type: 'text/css' },
  // The mark. SVG first (crisp at any size, and what the tab uses); the PNGs
  // are for Windows, which wants a raster for the taskbar button of a Chrome
  // --app window. An SVG-only favicon leaves that button showing the generic
  // globe.
  '/viewer/icon.svg': { file: path.join(viewerDir, 'icon.svg'), type: 'image/svg+xml' },
  '/viewer/icon-16.png': { file: path.join(viewerDir, 'icon-16.png'), type: 'image/png', binary: true },
  '/viewer/icon-32.png': { file: path.join(viewerDir, 'icon-32.png'), type: 'image/png', binary: true },
  '/viewer/icon-180.png': { file: path.join(viewerDir, 'icon-180.png'), type: 'image/png', binary: true },
  '/viewer/icon-512.png': { file: path.join(viewerDir, 'icon-512.png'), type: 'image/png', binary: true },
  '/vendor/xterm.js': { file: xtermJsPath, type: 'text/javascript' },
  '/vendor/xterm.css': {
    file: path.join(path.dirname(xtermJsPath), '..', 'css', 'xterm.css'),
    type: 'text/css',
  },
  '/vendor/addon-fit.js': { file: nodeRequire.resolve('@xterm/addon-fit'), type: 'text/javascript' },
};
const viewerHtmlPath = path.join(viewerDir, 'index.html');
const dashboardHtmlPath = path.join(viewerDir, 'dashboard.html');
/**
 * Shared by the viewer page and the dashboard page. Inline styles are what
 * xterm uses to size itself. Each page allows just its own inline asset guard.
 */
const PAGE_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:";

function pageCsp(html: string): string {
  const guard = /<script id="(?:viewer|dashboard)-asset-guard">([\s\S]*?)<\/script>/.exec(html)?.[1];
  if (guard === undefined) throw new Error('Page asset guard is missing.');
  const hash = createHash('sha256').update(guard).digest('base64');
  return `${PAGE_CSP}; script-src 'self' 'sha256-${hash}'`;
}

const SOCKET_HEARTBEAT_INTERVAL_MS = 15_000;
const SOCKET_HEARTBEAT_TIMEOUT_MS = 10_000;
const DASHBOARD_PROOF_META = '<meta name="sp-csrf" content="">';
const DASHBOARD_FONT_META = '<meta name="sp-dashboard-font-size" content="">';

export interface DaemonOptions {
  home: string;
  logger: Logger;
  messaging?: MessagingConfig;
  /** Internal wrap boundary for mailbox tests. */
  messageIdLimit?: number;
  startedWrapped?: boolean;
  /** Release the pending Windows process after discovery, before any client can use it. */
  afterPublish?: () => Promise<void>;
  policy?: PolicyConfig;
  /** Session environment hygiene (design §4.6, ADR-008). Defaults to clean. */
  sessionEnv?: SessionEnvMode;
  /** Action audit log (design §4.5). Defaults to no auditing (tests). */
  audit?: Auditor;
  idleMs?: number;
  /** Test hook: how often the idle check (and exited-session sweep) runs. */
  idleCheckIntervalMs?: number;
  /** Test hook: how often the daemon checks that daemon.json still names it. */
  statePublishCheckMs?: number;
  /** How long exited sessions stay readable before being reaped. */
  exitedGraceMs?: number;
  /** Called after an idle or lost-race self-stop; the entry point wires process.exit. */
  onSelfStop?: (reason: string) => void;
  /** Set only by the daemon entry point, whose process exits after stop. */
  exitProcessOnStop?: true;
  /** Prompt-stall detection cadence. Test hooks; defaults above. */
  promptScanIntervalMs?: number;
  promptStallMs?: number;
  /**
   * How the viewer window is opened on session start. Absent means
   * "no-window", a deliberately inert default, so a test daemon cannot put browser
   * windows on someone's desktop by forgetting to opt out. The daemon entry
   * point supplies the product default of `dashboard`.
   */
  viewer?: ViewerLaunchConfig;
  /** Initial dashboard text size, served to the page without a write route. */
  dashboardFontSize?: number;
  /** Test timings shared by dashboard event sockets and session pane sockets. */
  dashboardHeartbeatIntervalMs?: number;
  dashboardHeartbeatTimeoutMs?: number;
  /**
   * Test seam: what actually opens the window. Defaults to the real launcher.
   * It exists so a test can see the URL the daemon would open, and check
   * that the window gets a grant of its own rather than the caller's.
   */
  launcher?: typeof launchViewer;
  /**
   * Test seam: what photographs the page. Defaults to the real headless
   * capture. It exists so a test can see the credential a capture is handed
   * without starting a browser, and check that it may watch but never write.
   */
  capture?: typeof captureViewer;
  /**
   * Test seam: the clock dashboard grant expiry is read from. Absent means
   * `Date.now`. A request cannot choose a grant's lifetime.
   */
  now?: () => number;
  /** Grace period for a dashboard document to register again after a reload. */
  dashboardReconnectMs?: number;
  monotonicNow?: () => number;
  /**
   * The named programs the dashboard may start (`launcher.profiles`, design
   * §4.3). Absent means a watch-only dashboard. Problems are served with the
   * profile list and logged by the entry point at start.
   */
  launchProfiles?: LauncherConfig;
  /** Test seam for dashboard profile environment copies. */
  daemonEnv?: NodeJS.ProcessEnv;
  /** Injected in tests so no desktop dialog appears. */
  folderPicker?: (signal: AbortSignal) => Promise<string | null>;
  /** Test hook for a picker that does not settle. */
  folderPickerTimeoutMs?: number;
  /** Test seam for dashboard starts without native terminal startup. */
  dashboardSessionFactory?: (options: SessionOptions) => Session;
}

/** Thrown by `start()` when a healthy daemon already owns this home. */
export { AlreadyRunningError };

class ClaimAuditError extends Error {}
const CLAIM_RECOVERY_HINT = 'Claim the name again, using --replace if it is still held.';
const invalidClaim = { code: 'invalid-claim', hint: CLAIM_RECOVERY_HINT };

type JsonBody = Record<string, unknown>;
type MailboxName = { name: string; autoSuffixed: boolean };

type DashboardSocketCredential = { kind: 'dashboard'; readOnly: false; dashboardToken: string; protocol: string };
type SessionStreamCredential = DashboardSocketCredential | { kind: 'client' | 'viewer'; readOnly: boolean };

/** The scheme and authority that open an absolute-form request target (`http://user@host:port`). */
const SCHEME_AND_AUTHORITY = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i;

/**
 * A request target's path, for a log line: without its query or fragment,
 * and, for an absolute-form target, without the scheme and authority, which
 * name the host and can name a user and a password. Split rather than
 * parsed: a target `new URL` refuses must still be logged, and never throw
 * inside the error handler.
 */
function pathOnly(target: string | undefined): string {
  const path = (target ?? '').split(/[?#]/, 1)[0] ?? '';
  const absolute = SCHEME_AND_AUTHORITY.exec(path);
  return absolute === null ? path : path.slice(absolute[0].length) || '/';
}

function headerOne(req: http.IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

/** Subprotocols offered on an upgrade, in header order. */
function offeredProtocols(req: http.IncomingMessage): string[] {
  const value = req.headers['sec-websocket-protocol'];
  const raw = Array.isArray(value) ? value.join(',') : (value ?? '');
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/** The 409 for input, a key or a resize sent to a session that has ended. */
function endedRefusal(id: string, exitCode: number | null, fault: string | null = null): string {
  return (
    `Session ${id} has ${exitCode === null ? 'ended' : 'exited'} ` +
    `(${fault ?? howSessionEnded(exitCode)}) and no longer accepts input or geometry changes.`
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function json(res: http.ServerResponse, code: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * A request body over `MAX_BODY_BYTES`. Answered with 413, not a reset: the
 * reader keeps consuming and discarding what is left so the response can be
 * read, rather than destroying the socket mid-upload.
 */
class RequestBodyTooLargeError extends Error {
  constructor() {
    super(`Request body too large: the limit is ${String(MAX_BODY_BYTES)} bytes.`);
    this.name = 'RequestBodyTooLargeError';
  }
}

function readBody(req: http.IncomingMessage, requireObject = false): Promise<JsonBody> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return; // discard the rest, so the 413 can be read
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new RequestBodyTooLargeError());
        return;
      }
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (requireObject && !isRecord(parsed)) reject(new Error('Request body must be a JSON object.'));
        else resolve(isRecord(parsed) ? parsed : {});
      } catch {
        reject(new Error('Request body is not valid JSON.'));
      }
    });
    req.on('error', reject);
  });
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}
function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((v) => typeof v === 'string') ? value : undefined;
}

/**
 * The bounds a grid is held to wherever it is asked for, so `start` and
 * `resize` cannot disagree about what a legal grid is. An absent side is the
 * session default and is not checked.
 */
const MIN_GRID_SIDE = 2;
const MAX_GRID_COLS = 1_000;
const MAX_GRID_ROWS = 500;
const GRID_BOUNDS_ERROR = 'cols must be an integer from 2 to 1000 and rows from 2 to 500.';
const WATCHED_PANE_REFUSAL = {
  code: 'pane-watched',
  error: 'A person is watching this pane and its size follows their window. ' +
    'To read more of the screen, use terminal_snapshot with wider, terminal_find or terminal_result. ' +
    'To keep a fixed size, pass hold: true (--hold in the CLI).',
};

function gridOutOfBounds(cols: number | undefined, rows: number | undefined): boolean {
  if (
    cols !== undefined &&
    (!Number.isInteger(cols) || cols < MIN_GRID_SIDE || cols > MAX_GRID_COLS)
  ) {
    return true;
  }
  return (
    rows !== undefined &&
    (!Number.isInteger(rows) || rows < MIN_GRID_SIDE || rows > MAX_GRID_ROWS)
  );
}

/**
 * What is wrong with the SHAPE of a start request, in words, or null.
 *
 * A field that is present but of the wrong type is refused rather than
 * replaced by a default: a caller with a bug in its own serialisation
 * (`{cols: "80", rows: "24", args: 4}`) is told so, not handed a session at
 * the default grid with no arguments. An absent field takes its default;
 * only present-and-wrong is refused.
 */
/**
 * Scrollback read over a screen whose reasoning is being hidden: a reasoning
 * block whose first line has scrolled above what is returned is still
 * recognised where it carries on into it (`reasoning.ts`).
 */
const REASONING_CONTEXT_LINES = 400;
/** How far back `terminal_result` looks for the latest turn and its answer. */
const RESULT_LINES = 3000;

/** Why a signature could not read a screen just now. */
function overBudgetMessage(signature: CompiledSignature): string {
  return (
    `The ${signature.name} signature ran past the regular-expression time budget and is set ` +
    'aside for a minute, so the screen is not returned filtered. Try again shortly.'
  );
}

/** Read one rendered frame for both a filtered wait predicate and its reply. */
function filteredWaitScreen(session: Session, signature: CompiledSignature, prompt: boolean): {
  screen: string; filtered: FilteredLines; styled?: StyledLine[];
} {
  const view = filteredView(session.styledScreenNow(REASONING_CONTEXT_LINES), signature);
  const { filtered } = view;
  if (filtered === null) throw new WaitConditionError(overBudgetMessage(signature));
  const styled = prompt ? filteredPromptStyles(filtered, view) : undefined;
  return { screen: markFilteredSelectedOption(filtered.lines, view.lines, session.agent).join('\n'), filtered, styled };
}

/** Wrap flags and padding must describe exactly the rows the wait can read. */
function filteredPromptStyles(filtered: FilteredLines, view: { lines: readonly StyledLine[]; firstVisible: number }): StyledLine[] {
  return filtered.rows.map((row, i) => filtered.markers[i]
    ? { text: filtered.lines[i]!, spans: [] } : view.lines[view.firstVisible + row]!);
}

/**
 * A query flag: absent, `0` or `false` is off, `1` or `true` is on, and
 * anything else is null, a mistake the caller is refused for. A flag that
 * guards what leaves the daemon must never read a misspelt "on" as off.
 */
function queryFlag(url: URL, name: string): boolean | null {
  const value = url.searchParams.get(name);
  if (value === null || value === '0' || value === 'false') return false;
  if (value === '1' || value === 'true') return true;
  return null;
}

/**
 * `drive=0` on a session stream: a viewer or client socket adopts the grid
 * and does not become the controller by connecting. An absent flag is not
 * this request. The single-session viewer sends none and still drives.
 * `drive=false` is not a spelling. A dashboard credential does not consult
 * this flag: that socket is always passive.
 */
function passiveDrive(url: URL): boolean {
  return url.searchParams.get('drive') === '0';
}

const BAD_HIDE_REASONING = 'hideReasoning must be true or false (or 1 or 0).';

/**
 * The cursor among the lines a filtered screen returns: on its own row when
 * that row is kept, on the marker of the block that hid it otherwise.
 */
function filteredCursor(cursor: { x: number; y: number }, filtered: FilteredLines, left: number): { x: number; y: number } {
  let y = 0;
  for (let k = 0; k < filtered.rows.length; k++) {
    if (filtered.rows[k]! <= cursor.y) y = k;
    else break;
  }
  const kept = filtered.rows[y] === cursor.y && filtered.markers[y] !== true;
  return { x: kept ? Math.max(0, cursor.x - left) : 0, y };
}

function startShapeError(body: JsonBody): string | null {
  const checks: [string, (value: unknown) => boolean, string][] = [
    ['agent', (value) => typeof value === 'string', 'a string'],
    [
      'args',
      (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string'),
      'an array of strings',
    ],
    ['cwd', (value) => typeof value === 'string', 'a string'],
    ['cols', (value) => typeof value === 'number', 'a number'],
    ['rows', (value) => typeof value === 'number', 'a number'],
    ['hold', (value) => typeof value === 'boolean', 'a boolean'],
    ['openViewer', (value) => typeof value === 'boolean', 'a boolean'],
    ['shell', (value) => typeof value === 'boolean', 'a boolean'],
    ['label', (value) => typeof value === 'string', 'a string'],
    ['purpose', (value) => typeof value === 'string', 'a string'],
    ['readyText', (value) => typeof value === 'string', 'a string'],
    ['waitReady', (value) => typeof value === 'boolean', 'a boolean'],
    ['readyTimeout', (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0, 'a non-negative number of milliseconds'],
    [
      'readyQuiet',
      (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0,
      'a non-negative number of milliseconds',
    ],
  ];
  for (const [field, accepts, expected] of checks) {
    if (body[field] !== undefined && !accepts(body[field])) {
      return `${field} must be ${expected}.`;
    }
  }
  // The session's own variables, by name and value (§4.6). A refusal names the
  // variable but never quotes its value: the values are secrets more often
  // than not, and errors travel back to callers and into logs.
  const env = body['env'];
  if (env !== undefined) {
    if (typeof env !== 'object' || env === null || Array.isArray(env)) {
      return 'env must be an object mapping variable names to string values.';
    }
    for (const [name, value] of Object.entries(env)) {
      if (!isEnvName(name)) {
        return `env name ${JSON.stringify(name)} is not a valid variable name.`;
      }
      if (typeof value !== 'string' || value.includes('\0')) {
        return `env value for ${name} must be a string with no NUL characters.`;
      }
    }
  }
  return null;
}

async function readBootConfig(requestedHome: string, permissions = new ConfigPermissions(requestedHome)) {
  // Windows home preparation creates an empty audit.log even on the first run.
  const newAuditPlaceholder = process.platform === 'win32' && !fs.existsSync(path.join(requestedHome, 'audit.log'));
  const { home, read } = await permissions.readBoot();
  try {
    const candidate = read ? parseConfigCandidate(read.text) : unavailableConfig('Could not verify permissions or read config.json.');
    permissions.verifiedHome();
    return { home, permissions, candidate, newAuditPlaceholder };
  } catch (error) {
    permissions.close();
    throw error;
  }
}

type TypedScheduleOutcome = ScheduleOutcome & { bodyAcceptance: 'zero' | 'possible' };
interface UnreadableEpisode {
  reason: UnreadableReason;
  scheduleRuns: number;
  mailSince?: number;
  serial?: number;
  reported?: boolean;
}

export class Daemon {
  private readonly options: DaemonOptions;
  private readonly logger: Logger;
  private readonly readings = {
    agents: () => this.reload!.state.agents,
    dialogs: () => this.reload!.state.dialogs,
    overBudget: (kind: 'agent' | 'dialog', name: string, builtIn: boolean) => {
      const { message, meta } = signatureOverBudgetLog(kind, name, builtIn);
      this.logger.warn(message, meta);
    },
  };
  private readonly tokens = new TokenStore();
  private readonly manager: SessionManager;
  private sessionIds?: SessionIds;
  private messageIds?: MessageIds;
  private readonly mailbox: Mailbox;
  private readonly nudges: NudgeScheduler;
  private readonly reminderSessions = new Map<string, Session>();
  private typedNudge?: { id: string; done: Promise<'sent' | 'wait' | 'done'> };
  private readonly mailboxFeeds = new MailboxFeeds(id => this.nudges.queue(id), id => this.mailbox.touchClaim(id), () => this.now());
  private readonly notices: ParentNotices;
  private readonly transfers: ParentTransfers;
  private noticeSpacePending = false;
  private serial = 0;
  private readonly waitingReports = new Map<string, {
    serial: number; signature: string; decision?: VisibleDecision; cols: number; preview?: PermissionPreview; kind: PauseKind; since: number; originalTime: number;
    input: number; resize: number; resizedAt?: number; multipleOptions: boolean; missing: boolean; carryUntil: number;
    // A blank repaint advances the geometry revision without sighting the question.
    decisionResize: number;
    decisionsByWidth: Map<number, string>;
  }>();
  private readonly stallReports = new Map<string, { serial: number; since: string }>();
  private readonly unsentReports = new Map<string, { serial: number; since: number }>();
  private reload?: ConfigReload;
  private get schedules(): ScheduleStore { return this.reload!.state.schedules; }
  private readonly pendingSchedules = new Map<string, string>();
  private unreadableEpisodes?: Map<string, UnreadableEpisode>;
  private readonly promptScheduler: PromptScheduler;
  private configWatcher?: ConfigWatcher;
  private configPermissions?: ConfigPermissions;
  private preparedBoot?: Awaited<ReturnType<typeof readBootConfig>>;
  private readingBootConfig = false;
  private readonly server: http.Server;
  /** Protocol accepted by dashboard authentication for this specific upgrade. */
  private readonly dashboardUpgradeProtocols = new WeakMap<http.IncomingMessage, string>();
  private readonly wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (_protocols, request) => this.dashboardUpgradeProtocols.get(request) ?? false,
  });
  private readonly sockets = new Set<WebSocket>();
  private readonly socketHeartbeats = new WeakMap<WebSocket, SocketHeartbeat>();
  /** Every watcher of a session, with the gate that orders its stream across snapshots. */
  private readonly sessionSockets = new Map<string, Map<WebSocket, ViewerSync>>();
  /** Frozen replay bytes belong only to the screenshot's one-use viewer grant. */
  private readonly captureSnapshots = new Map<string, {
    bytes: string;
    cols: number;
    rows: number;
    streamToken?: string;
  }>();
  /**
   * The viewport currently driving each session's grid (§5).
   *
   * Connecting is passive and acting takes control: the first single-session
   * viewport to arrive with nobody driving picks the grid up, a later one
   * adopts what it finds, and a resize from that human hands control over.
   * A dashboard credential is the exception, whatever the query says. It
   * adopts and does not pick the grid up on connect, and it does not inherit
   * the grid when the controlling socket leaves. Its resize counts only when
   * the frame carries `take: true`. `drive=0` is the same opt-out for a
   * viewer or client socket, and it cannot make a dashboard socket drive.
   */
  private readonly geometryController = new Map<string, WebSocket>();
  /** A dashboard document keeps its grid while a covered pane reconnects. */
  private readonly dashboardGeometryOwner = new Map<string, string>();
  /** The credential shared by that dashboard's windows, for transfers between documents. */
  private readonly dashboardCredentialOwner = new Map<string, string>();
  /** Destination document for a released grid. A rosterless release allows a
   * same-credential stream (null). A release awaiting a new assignment has no recipient. */
  private readonly dashboardTransferable = new Map<string, string | null | undefined>();
  private readonly dashboardSocketCredential = new WeakMap<WebSocket, string>();
  /** External geometry acts invalidate a temporary wider read's restoration. */
  private readonly geometryEpoch = new Map<string, number>();
  /** One daemon order for layout notices and deliberate grid choices. */
  private readonly geometryOrder = new Map<string, number>();
  private readonly choiceRevision = new Map<string, number>();
  private readonly controllerChoiceRevision = new Map<string, number>();
  private readonly explicitResizeRevision = new Map<string, number>();
  private readonly dashboardLayouts = new WeakMap<WebSocket, {
    id: number; realId: number; order: number; eligible: boolean
  }>();
  private readonly widerReads = new Map<string, {
    abort: AbortController; done: Promise<void>; isTemporary: () => boolean;
  }>();
  /** Subscribers to the daemon-wide event stream (`/events`). */
  private readonly eventSockets = new Map<WebSocket, string | undefined>();
  /**
   * Open `/dashboard/events` sockets. While one is open, a session start does
   * not launch a per-session viewer window and does not hand back a viewer URL.
   */
  private readonly dashboardEventSockets = new Set<WebSocket>();
  /** Dashboard windows and assignments are owned by the authenticated feed. */
  private readonly dashboardWindowIds = new Map<WebSocket, { id: string; instance: string; focused: number; continuity?: boolean; gesture: number }>();
  private readonly dashboardAssignments = new Map<string, string[]>();
  /** Registration-pair projection for the existing window feed. */
  private dashboardDesignated: string | null = null;
  /** Remember focus across reconnects for the lifetime of the document proof. */
  private readonly dashboardDocumentFocus = new WeakMap<DashboardProof, { id: string; focused: number }>();
  private readonly autoSuffixedSessionNames = new WeakSet<Session>();

  private readonly liveDashboardEventSockets = new Set<WebSocket>();
  /** A launched dashboard has 30 seconds to connect before a start may retry. */
  private dashboardWindowStartedAt = 0;
  private dashboardOpenPromise: Promise<boolean> | null = null;
  private readonly pendingDashboardGrants = new Set<string>();
  private readonly layoutGrants = new Map<string, string>();
  private readonly layoutRedeemed = new Set<string>();
  private readonly layoutProofs = new Map<string, string>();
  private readonly layoutDisconnects = new Map<string, { timer: NodeJS.Timeout; credential: string }>();
  private readonly layoutOperations = new Map<string, { change: DashboardChange; actor: string; caller?: string; window: string;
    outcome: 'pending' | 'applied' | 'cancelled' | 'failed'; reason?: string; timer?: NodeJS.Timeout; acknowledged?: boolean;
    expectedGesture?: number; cancelledGeneration?: number; registration?: string; closeDispatched?: boolean;
    acknowledgedAt?: number; done?: () => void }>();
  private layoutPersonGeneration = 0;
  private layoutReady = false;
  private restoringLayout = false;
  private savedLayoutRestore?: SavedDashboardLayout;
  private readonly browserChildren = new BrowserChildren();
  private placementBatch?: DashboardPlacementBatch;
  private placing?: Promise<string | undefined>;
  private startCalled = false;
  private stopping = false;
  /**
   * Per-session prompt tracking for stall alerts: the signature of the prompt
   * currently on screen, when it was first seen and whether it has alerted.
   */
  private readonly promptStates = new Map<
    string,
    {
      signature: string;
      inputVersion: number;
      since: number;
      report: { readonly since: number };
      observedAt: number;
      alerted: boolean;
      prompt: DetectedPrompt;
      /** First scan that saw no complete prompt during a possible repaint. */
      missingSince: number | null;
    }
  >();
  private readonly version = packageVersion();
  private readonly sessionFeed: SessionFeed;

  private portValue: number | null = null;
  private waitsInFlight = 0;
  private lastActivity = Date.now();
  private readonly shutdownWarnings: string[] = [];
  private idleTimer: NodeJS.Timeout | null = null;
  private raceCheckTimer: NodeJS.Timeout | null = null;
  private statePublishTimer: NodeJS.Timeout | null = null;
  private captureProfileSweepTimer: NodeJS.Timeout | null = null;
  private readonly captureStop = new AbortController();
  private statePublishRunning = false;
  private homeOwner?: HomeOwner;
  private readonly pendingHomeOwner: { cancel?: () => void } = {};
  private claimsRestored = false;
  /** What this daemon published in daemon.json, once it has claimed it. */
  private publishedState: DaemonState | null = null;
  private readonly instanceId = randomUUID();
  private readonly dashboardLayout = new DashboardLayout(this.instanceId);
  private preparationTimer?: NodeJS.Timeout;
  /** The pid of another running daemon already reported as owning daemon.json. */
  private foreignOwnerReported: number | null = null;
  private promptScanTimer: NodeJS.Timeout | null = null;
  private readonly promptGraceTimers = new Map<string, NodeJS.Timeout>();
  private readonly promptGeometryGrace = new Map<string, PromptGeometryGrace>();
  private readonly promptObservedCols = new WeakMap<Session, number>();
  private readonly promptScans = new Map<string, Promise<void>>();
  private readonly screenAge = new ScreenAge();
  private promptScanRunning = false;
  private stopPromise: Promise<void> | null = null;
  private readonly stopObservers = new Map<http.ServerResponse, number>();
  private shortenHostSweep?: (deadline: number) => void;
  private shutdownRecords?: Promise<void>;

  private readonly audit: Auditor;
  private readonly auditHistory: AuditHistory;
  private appendNoticeAudit?: Auditor['record'];
  private defaultParentAudit?: Auditor['record'];
  private readonly callerContext = new AsyncLocalStorage<string | undefined>();
  /** Environment mode for newly admitted sessions (ADR-008). */
  private sessionEnv: SessionEnvMode;
  /** The profiles the dashboard may name, and the entries that did not load. */
  private launchProfiles: LauncherConfig;
  private get launchesPerMinute(): number {
    return this.reload?.state.launchesPerMinute ?? this.launchProfiles.launchesPerMinute ?? DEFAULT_LAUNCHES_PER_MINUTE;
  }
  private defaultViewerMode: ViewerLaunchConfig['launchMode'] = 'no-window';
  private get viewer(): ViewerLaunchConfig {
    return { launchMode: this.defaultViewerMode, ...this.reload?.state.config.viewer };
  }
  private readonly daemonEnv: NodeJS.ProcessEnv;
  private readonly omitInheritedNoColor: boolean;
  private readonly cliPath: string;
  /** The global policy, kept here so a launch can report it before creating. */
  private compiledPolicy: CompiledPolicy;
  /** Accepted launch times, for the sliding sixty-second cap. */
  private readonly launchTimes: number[] = [];
  private readonly pendingProfileStarts = new Set<Session>();
  private readonly claimTimes: number[] = [];
  private claimCount = 0;
  private folderPickerBusy = false;
  private folderPickerAbort: AbortController | null = null;
  private folderPickerDone: Promise<void> | null = null;
  /** Includes requests still reading their body when shutdown begins. */
  private readonly folderPickerHandlers = new Set<Promise<void>>();
  /**
   * Sessions created whose program does not exist yet (`programStarted`):
   * not listed and not in the feed until the start contract is met.
   */
  private readonly startingIds = new Set<string>();

  static async standalone(home: string, supervised: boolean): Promise<{ daemon: Daemon; logger: Logger }> {
    const boot = await readBootConfig(home);
    try {
      const options = standaloneOptions(boot.home, boot.candidate.config, supervised);
      const daemon = new Daemon(options);
      daemon.preparedBoot = boot;
      daemon.configPermissions = boot.permissions;
      return { daemon, logger: options.logger };
    } catch (error) {
      boot.permissions.close();
      throw error;
    }
  }

  constructor(options: DaemonOptions) {
    const startedWrapped = process.env['SHELLPUPPET_DAEMON_STARTED_WRAPPED'] === '1';
    delete process.env['SHELLPUPPET_DAEMON_STARTED_WRAPPED'];
    this.options = { ...options,
      startedWrapped: options.startedWrapped ?? startedWrapped };
    this.logger = options.logger;
    const auditor = options.audit ?? NULL_AUDITOR;
    this.auditHistory = auditor.history ?? new AuditHistory();
    this.appendNoticeAudit = (auditor.recordRequired ?? auditor.record).bind(auditor);
    this.audit = {
      captureContent: auditor.captureContent,
      recordRequired: auditor.recordRequired?.bind(auditor),
      record: (actor, action, session, meta, callerSession, credential) => {
        // A session's timers and listeners can inherit the request that created
        // them. Daemon observations must not inherit that caller's identity.
        const caller = callerSession ?? (actor === 'daemon' ? undefined : this.callerContext.getStore());
        if (credential === undefined) auditor.record(actor, action, session, meta, caller);
        else auditor.record(actor, action, session, meta, caller, credential);
      },
    };
    this.sessionEnv = options.sessionEnv ?? DEFAULT_SESSION_ENV;
    this.launchProfiles = options.launchProfiles ?? { profiles: [], problems: [] };
    this.daemonEnv = { ...(options.daemonEnv ?? process.env) };
    this.omitInheritedNoColor = hasAgentShellNoColor(this.daemonEnv);
    this.cliPath = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));
    this.compiledPolicy = compilePolicy(options.policy);
    this.manager = new SessionManager(this.compiledPolicy, this.logger, {
      monotonicNow: () => this.monotonic(),
      onUnsentCleared: session => this.clearUnsentReport(session),
      onReportResize: session => this.recordReportResize(session),
      sessionEnv: this.sessionEnv,
      omitInheritedNoColor: this.omitInheritedNoColor,
      identity: { token: '', instanceId: this.instanceId, cliPath: this.cliPath, home: () => this.configPermissions!.homePath },
    }, (id) => {
      this.endMailboxParticipant(id);
      this.sessionFeed.remove(id);
      if (!this.stopping) this.publishDashboardWindows();
    }, () => this.sessionIds!.next());
    this.mailbox = new Mailbox({
      onHeldMail: (id, hold) => this.notifyHeldMail(id, hold),
      onHeldMailDecision: (child, fields) => this.notices.auditDisposition(child, { ...fields, instance: this.instanceId }),
      monotonicNow: () => this.monotonic(),
      onWithdraw: ({ child, ...record }) => this.notices.auditMessage(record.messageId, child, {
        ...record, instance: this.instanceId, outcome: 'withdrawn',
      }),
      claimConnected: id => this.mailboxFeeds.holds(id),
      enabled: options.messaging?.enabled === true,
      reservedNames: new Set((options.messaging?.allow ?? []).flatMap((rule) => rule === 'parent-child' ? [] : rule.members)),
      claimIdleMinutes: options.messaging?.claimIdleMinutes,
      now: () => this.now(),
      policy: buildMessagingPolicy(options.messaging, {
        parentOf: (id) => this.manager.get(id)?.parent,
      }),
    });
    this.notices = new ParentNotices({
      now: () => this.monotonic(),
      audit: (child, fields) => {
        if (!this.appendNoticeAudit) throw new Error('Notice audit unavailable.');
        this.appendNoticeAudit('daemon', 'parent-notice', child, fields);
      },
      auditFault: failure => {
        if (failure) this.logger.error('Parent notice audit failed at shutdown.', failure);
        else this.logger.warn('Parent notice audit is pending.');
      },
      withdraw: (child, recipient, reason, episode) => this.mailbox.withdrawNotices(reason, { child, recipient, episode }),
      refreshPause: id => {
        const child = this.manager.get(id);
        if (child && !child.noticeObservationPending && this.waitingReports.has(id)) this.refreshWaitingReport(child);
      },
      send: (e, meta, age, inserted, reserved) => {
        this.lapseIdleClaims();
        const child = this.manager.get(e.child);
        const recipient = this.liveParent(e.recipient);
        if (!child || child.exited || child.isKilled || child.programEnded) return 'child-ended';
        if (!recipient || child.parent !== recipient.id || child.parentRevision !== e.parentRevision) {
          throw new MailboxError('unknown-name', 'The parent link ended.');
        }
        if (e.kind === 'unreadable' && meta.phase === 'reminder') {
          this.refreshUnreadable(child);
          if (this.unreadableEpisodes?.get(child.id)?.serial !== e.serial) return false;
        }
        if (e.kind !== 'unreadable' && (child.noticeObservationPending ||
            ((e.kind === 'prompt' || e.kind === 'permission') && this.promptObservationDeferred(child)))) return 'screen-pending';
        if (e.kind === 'unsent') {
          // Delivery can have waited for a policy change or inbox space.
          const since = child.checkTypedDraft();
          if (this.unsentReports.get(child.id)?.serial !== e.serial) return false;
          if (since === undefined) return 'screen-pending';
        } else if (meta.phase !== 'handover' && e.kind === 'stalled') {
          if (this.stallReports.get(child.id)?.serial !== e.serial || child.getStalled()?.since !== this.stallReports.get(child.id)?.since) {
            this.notices.close(e.serial);
            return false;
          }
        } else if (e.kind !== 'unreadable' && meta.phase !== 'handover' && (e.lastSent !== undefined || e.outcome !== undefined)) {
          this.refreshWaitingReport(child);
          if (this.promptObservationDeferred(child)) return 'screen-pending';
          const report = this.waitingReports.get(child.id);
          if (report?.serial !== e.serial || report.missing) return false;
        }
        const body = noticeBody(meta, { id: child.id, label: child.label || null, cwd: child.cwd,
          agent: child.agent, kind: e.kind, ageMs: age, options: e.options, survey: e.survey,
          unreadableReason: e.unreadableReason }, recipient.id);
        if (this.messageIds && !this.messageIds.ready) {
          // Parent notices send synchronously and retry on their existing timer.
          void this.messageIds.recover().catch((error: unknown) => {
            if (!isHomeError(error)) this.logger.warn('Message id recovery pending.', { error: String(error) });
          });
        }
        this.mailbox.send(child.id, recipient.name, body, undefined, {
          recipient: recipient.id, notice: meta, reserved,
          inserted: messageId => {
            inserted();
            this.notices.auditMessage(messageId, child.id, { ...meta, ...e.transfer, instance: this.instanceId, recipient: recipient.id,
              originalTime: e.originalTime, ageMs: age, messageId, bytes: Buffer.byteLength(body), outcome: 'accepted' });
          },
          beforeInsert: time => {
            if (this.mailbox.claimExpired(recipient.id, time)) this.lapseClaim(recipient.id);
            if (!this.liveParent(recipient.id) || child.parent !== recipient.id || child.parentRevision !== e.parentRevision) {
              throw new MailboxError('unknown-name', 'The parent link ended.');
            }
          },
        });
        return true;
      },
      outcome: (e, phase, ageMs, reason) => this.notices.auditDisposition(e.child, {
        instance: this.instanceId, episode: e.serial, kind: e.kind, phase, recipient: e.recipient,
        parentRevision: e.parentRevision, originalTime: e.originalTime, ageMs, reason, ...e.transfer,
      }),
    });
    this.transfers = new ParentTransfers({
      instanceId: this.instanceId,
      earlierRunError: id => this.sessionIds?.earlierRunError(id),
      now: () => this.now(),
      liveSession: id => this.liveParent(id)?.kind === 'session' ? this.manager.get(id) : undefined,
      session: id => this.manager.get(id),
      audit: (...args) => {
        const append = this.audit.recordRequired ?? this.defaultParentAudit;
        if (!append) throw new Error('Parent change audit unavailable.');
        append(...args);
      },
      committed: (id, former, requestId) => {
        const child = this.manager.get(id)!;
        this.notices.transfer({ child: id, recipient: child.parent!, parentRevision: child.parentRevision,
          former, requestId, originalTime: this.now(), serial: ++this.serial });
        this.sessionFeed.transferParent(child.id, child.parent!, child.parentRevision);
      },
    });
    this.nudges = new NudgeScheduler({
      now: () => this.now(),
      monotonicNow: () => this.monotonic(),
      intervalMs: options.messaging?.nudgeIntervalMs ?? DEFAULT_NUDGE_INTERVAL_MS,
      perMinute: options.messaging?.nudgesPerMinute ?? DEFAULT_NUDGES_PER_MINUTE,
      deliveryMode: id => {
        const mode = this.mailboxFeeds.deliveryMode(id);
        if (mode === 'typed') return mode;
        if (mode === 'channel' && this.mailbox.waitingNudges(id, 'channel').length) return this.hasTypedNudge(id) ? 'both' : mode;
        return this.hasTypedNudge(id) ? 'typed' : mode;
      },
      checkMailDeadline: id => this.manager.get(id)?.checkMailDeadline(() => this.deliverNudge(id, undefined, true)),
      held: (id, reason) => this.recordNudgeHold(id, reason),
      deliver: async (id, onWrite, channel) => {
        if (channel) return this.deliverChannelNudge(id, onWrite);
        const done = this.deliverNudge(id, onWrite, false, this.mailboxFeeds.deliveryMode(id));
        this.typedNudge = { id, done };
        try { return await done; } finally { this.typedNudge = undefined; }
      },
    });
    this.promptScheduler = new PromptScheduler(() => this.schedules, () => this.now(),
      (schedule, current) => this.deliverScheduled(schedule, current),
      (schedule, { sessionId, outcome, route, reason, acceptedChars }) => this.audit.record('daemon', 'input', sessionId, {
        source: 'schedule', name: schedule.name, session: schedule.session, outcome, route, reason,
        ...(acceptedChars !== undefined && { acceptedChars }),
      }, undefined, 'daemon'));
    this.mailbox.on('message', (event) => {
      const entry = this.mailbox.log().find((item) => item.id === event.id);
      if (entry !== undefined) this.messageAudit('msg-send', entry);
      this.emitMessageEvent({ type: 'message', ...event }, entry);
      this.emitDashboardEvent({ type: 'message', ...event });
      this.reminderSessions.get(event.to.id)?.mailReminder.freshMail();
      if (this.mailbox.participant(event.to.id)?.kind === 'session' || this.mailboxFeeds.channel(event.to.id)) this.nudges.queue(event.to.id);
    });
    this.mailbox.on('state', (event) => {
      const released = event.state === 'read' || event.state === 'not-delivered' || event.state === 'withdrawn';
      if (released) this.notices.capacityChanged();
      if (released && !this.noticeSpacePending) {
        this.noticeSpacePending = true;
        queueMicrotask(() => {
          this.noticeSpacePending = false;
          this.notices.spaceAvailable();
        });
      }
      const entry = this.mailbox.log().find((item) => item.id === event.id);
      if (released && entry && !entry.notice && this.mailbox.participant(entry.to.id)?.kind === 'session' &&
        !this.mailbox.inbox(entry.to.id, { markRead: false }).some(message => message.state === 'waiting')) {
        this.clearUnreadableMail(entry.to.id);
      }
      if (released && entry && this.mailbox.participant(entry.to.id)?.kind === 'session' &&
        this.manager.get(entry.to.id)?.hasStaleMail) this.nudges.queue(entry.to.id);
      this.emitMessageEvent({ type: 'message-state', ...event }, entry);
      this.emitDashboardEvent({ type: 'message-state', ...event });
    });
    this.sessionFeed = new SessionFeed(
      this.version,
      () => this.listedSummaries().map((summary) => this.summaryWithPrompt(summary)),
      this.logger,
    );
    this.server = http.createServer((req, res) => {
      readingContext.run(this.readings, () => this.handleRequest(req, res)).catch((error: unknown) => {
        if (error instanceof IdUnavailableError) {
          json(res, 503, { error: error.message });
          return;
        }
        // What a person needs to find the fault: the stack, and which request
        // met it by method and path. Never the query, the headers or the
        // body: a query can carry a viewer grant, a header the client token.
        this.logger.error('unhandled request error', {
          method: req.method,
          path: pathOnly(req.url),
          error: error instanceof Error ? (error.stack ?? String(error)) : String(error),
        });
        if (!res.headersSent) json(res, 500, { error: 'The daemon hit an unexpected error handling this request. Its daemon.log records the error.' });
      });
    });
    this.server.on('upgrade', (req, socket, head) => {
      readingContext.run(this.readings, () => this.handleUpgrade(req, socket as import('node:net').Socket, head));
    });
  }

  get port(): number {
    if (this.portValue === null) throw new Error('Daemon not started.');
    return this.portValue;
  }

  /** Clock for dashboard grant expiry. Tests inject one; otherwise wall time. */
  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private monotonic(): number { return this.options.monotonicNow?.() ?? performance.now(); }

  get token(): string {
    return this.tokens.token;
  }

  get connectedSockets(): number {
    return this.sockets.size;
  }

  /**
   * How many waits are polling right now. A counter rather than a log line,
   * because `core/` and `client/` may not write to a stream and a test needs
   * to see that a wait whose caller has gone actually stopped.
   */
  get waitsPolling(): number {
    return this.waitsInFlight;
  }

  get liveSessions(): number {
    return this.manager.liveCount();
  }

  /** Subscribe inside the daemon to the dashboard's session feed. */
  subscribeDashboardFeed(listener: (frame: FeedFrame) => void): () => void {
    return this.sessionFeed.subscribe(listener);
  }

  // ------------------------------------------------------------------ start
  private applyStartSettings(): void {
    const { config, policy } = this.reload!.state;
    this.compiledPolicy = policy;
    this.manager.setPolicy(policy);
    this.sessionEnv = config.sessionEnv ?? DEFAULT_SESSION_ENV;
    this.manager.setSessionEnv(this.sessionEnv);
    this.launchProfiles = config.launcher ?? { profiles: [], problems: [] };
  }

  private applyMessaging(): void {
    const config = this.reload!.state.messaging;
    if (!config.enabled || config.announceUnreadAgain === false) this.stopReminders();
    const reservedNames = new Set(config.allow.flatMap(rule => rule === 'parent-child' ? [] : rule.members));
    this.mailbox.configure(config.enabled, buildMessagingPolicy(config, {
      parentOf: id => this.manager.get(id)?.parent,
    }), reservedNames, config.claimIdleMinutes);
    this.nudges.setLimits(config.nudgeIntervalMs ?? DEFAULT_NUDGE_INTERVAL_MS,
      config.nudgesPerMinute ?? DEFAULT_NUDGES_PER_MINUTE);
  }

  private async prepareConfig() {
    const standalone = this.preparedBoot;
    // Expose the ACL worker to stop() as soon as embedded boot begins.
    const permissions = standalone?.permissions ?? new ConfigPermissions(this.options.home);
    this.configPermissions = permissions;
    let result = standalone;
    if (!result) {
      this.readingBootConfig = true;
      try { result = await readBootConfig(this.options.home, permissions); }
      finally { this.readingBootConfig = false; }
    }
    const { candidate, newAuditPlaceholder } = result;
    this.preparedBoot = undefined;
    if (this.stopping) return { diagnostics: [], newAuditPlaceholder };
    const home = permissions.verifiedHome();
    // Embedded callers can supply initial live settings independently of the file.
    const boot = standalone ? candidate : { ...candidate, config: { ...candidate.config,
      viewer: this.options.viewer ?? candidate.config.viewer,
      policy: this.options.policy ?? candidate.config.policy,
      sessionEnv: this.options.sessionEnv ?? candidate.config.sessionEnv,
      idleMinutes: this.options.idleMs === undefined ? candidate.config.idleMinutes : this.options.idleMs / 60_000,
      dashboard: this.options.dashboardFontSize === undefined ? candidate.config.dashboard : { fontSize: this.options.dashboardFontSize },
      audit: candidate.config.audit ?? { captureContent: this.audit.captureContent },
      messaging: this.options.messaging ?? candidate.config.messaging,
      launcher: candidate.config.launcher ?? this.launchProfiles } };
    this.defaultViewerMode = standalone ? DEFAULT_VIEWER_LAUNCH_MODE : 'no-window';
    const append = this.audit.recordRequired ?? createAuditor(home, {}, this.logger, this.auditHistory).recordRequired!;
    if (!this.options.audit) {
      this.appendNoticeAudit = append;
      this.defaultParentAudit = append;
    }
    const ownsHome = () => {
      try { return !this.stopping && this.requireHomeOwner().kind === 'record'; }
      catch { return false; }
    };
    const reload = this.reload = new ConfigReload(boot, {
      ownsHome,
      log: (message, reason) => reason ? this.logger.warn(message, { reason }) : this.logger.info(message),
      audit: (action, sections) => append('daemon', action, undefined, { sections }),
      saveGrants: (names, read, audit) => {
        if (!this.claimsRestored || !read.recheckDirectory) throw new Error('Cannot prepare launcher claims.');
        return writeVerifiedRecord(permissions, 'launcher-claims.json', () => this.mailbox.savedClaims(names), read.recheckDirectory, audit);
      },
      changed: (sections, fields, previousAgents) => {
        const reschedule = sections.includes('messaging') || sections.includes('supervision');
        if (reschedule) this.notices.setReminderInterval(this.reload!.state.config.supervision?.reminderMinutes ?? 15);
        this.applyStartSettings();
        if (sections.includes('messaging')) this.applyMessaging();
        if (fields.includes('sessionEnv')) this.warnPassthrough();
        if (fields.includes('launcher.profiles')) this.emitDashboardEvent({ type: 'profiles-changed' });
        if (fields.includes('prompts.dialogs') || fields.includes('agents.signatures')) {
          const dialogsChanged = fields.includes('prompts.dialogs');
          for (const { id, agent } of this.manager.list()) {
            if (!dialogsChanged && previousAgents.find(s => s.name === agent) === this.reload!.state.agents.find(s => s.name === agent)) continue;
            const session = this.manager.get(id);
            if (session && !session.exited && !this.startingIds.has(id)) {
              session.refreshReadingRules();
              const held = this.promptStates.get(id);
              const removed = held !== undefined && dialogRuleRemoved(held.prompt, this.readings.dialogs());
              const input = session.reportInputRevision;
              this.updatePromptState(session, session.answerablePrompt(session.getScreen()), removed, input);
            }
          }
        }
        if (reschedule) this.notices.configure();
      },
    }, standalone ? undefined : 'no-window');
    this.applyStartSettings();
    this.applyMessaging();
    this.notices.configure(reload.state.config.supervision?.reminderMinutes ?? 15);
    this.configWatcher = new ConfigWatcher({
      watch: notify => fs.watch(home, { persistent: false }, (_event, name) => notify(name)),
      read: () => permissions.read(),
      receive: candidate => readingContext.run(this.readings, () => reload.reconcile(candidate)),
      fail: reason => { if (ownsHome()) reload.reject(reason); },
      health: state => {
        if (state === 'polling' && reload.status.watcher !== state) this.logger.warn('Config watcher unavailable, polling config.json.');
        reload.status.watcher = state;
      },
    });
    return { diagnostics: boot.diagnostics, newAuditPlaceholder };
  }

  async start(): Promise<{ port: number; token: string }> {
    // Reject before entering the failure handler, which can stop the first start.
    if (this.startCalled || this.stopping) throw new Error('A daemon instance can only be started once.');
    this.startCalled = true;
    try {
      return await readingContext.run(this.readings, () => this.startInHome());
    } catch (error) {
      if (this.server.listening || this.homeOwner || this.publishedState || this.stopPromise) {
        // A listener or claim can outlive a failed startup. The normal stop
        // path clears timers and releases only the discovery record we own.
        try { await this.stop(); }
        catch (cleanupError) {
          try { this.logger.warn('Could not complete daemon shutdown after startup failed.', { error: String(cleanupError) }); }
          catch { /* Preserve the original startup error even if logging fails. */ }
        }
      } else {
        await this.closeMessageIds();
        this.configPermissions?.close();
        this.configWatcher?.stop();
      }
      throw error;
    }
  }

  private async closeMessageIds(): Promise<void> {
    try { await this.messageIds?.close(); }
    catch (error) {
      if (!isHomeError(error)) this.logger.warn('Message sequence cleanup failed.', { error: String(error) });
    }
  }

  private allocateMessageId(): string {
    if (!this.messageIds) throw new IdUnavailableError('The daemon is starting. Retry the send.');
    return this.messageIds.next(() => {
      const held = this.mailbox.heldMessageIds();
      this.manager.collectMailIds(held);
      this.mailboxFeeds.collectMailIds(held);
      this.notices.collectMailIds(held);
      return held;
    });
  }

  private async startInHome(): Promise<{ port: number; token: string }> {
    this.mailbox.useIdAllocator(() => this.allocateMessageId());
    const { diagnostics, newAuditPlaceholder } = await this.prepareConfig();
    // Defer to an incumbent that is running, even one too busy to answer its
    // health check; clear a record whose daemon has gone (design §2.3).
    const permissions = this.configPermissions!;
    const existing = readDaemonState(permissions);
    if (existing !== null) {
      const running = await this.incumbentRunning(existing);
      permissions.verifiedHome();
      if (running) throw new AlreadyRunningError(existing);
    }
    if (this.stopping) throw new Error('Daemon stopped during startup.');

    const refusePending = (socket: import('node:net').Socket): void => { socket.destroy(); };
    if (this.options.afterPublish) this.server.on('connection', refusePending);
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.removeListener('error', reject);
        // Once listening, an error is a connection the server failed to
        // accept, out of handles say. With no listener it would be an
        // uncaught exception, on which the daemon shuts down with every
        // session; the server goes on accepting instead.
        this.server.on('error', (error) => {
          this.logger.error('http server error', { error: String(error) });
        });
        resolve();
      });
    });
    if (this.stopping) {
      await this.closeServerOnly();
      throw new Error('Daemon stopped during startup.');
    }
    const address = this.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Failed to determine bound port.');
    }
    this.portValue = address.port;

    // Browser detection is slow the first time it runs (viewerLauncher.ts), and
    // a session start waits for its viewer launch, so look once now and let the
    // memoised answer serve every start. It never holds the event loop, so the
    // daemon answers /health and everything else while it runs.
    if (['dashboard', 'isolated-app'].includes(this.viewer.launchMode ?? 'no-window')) {
      void findBrowser(this.viewer.browserPath, this.logger).catch(() => undefined);
    }

    const state: DaemonState = {
      port: this.portValue,
      token: this.tokens.token,
      pid: process.pid,
      version: this.version,
      startedAt: new Date().toISOString(),
      instanceId: this.instanceId,
      clientProof: 1,
      startedWrapped: this.options.startedWrapped ?? false,
    };

    // Hold the home independently of discovery, including while restoring
    // claims and publishing shutdown records. This also serialises takeovers.
    let messageIds: MessageIds;
    try {
      this.homeOwner = await acquireHomeOwner(permissions, state.port, this.instanceId, 'daemon', this.pendingHomeOwner);
      if (this.stopping) throw new Error('Daemon stopped during startup.');
      const file = inspectDaemonState(permissions);
      const running = file.kind === 'record' && await this.incumbentRunning(file.state);
      permissions.verifiedHome();
      if (file.kind === 'record' && running) {
        throw new AlreadyRunningError(file.state);
      }
      if (this.stopping) throw new Error('Daemon stopped during startup.');
      if (file.kind === 'unreadable') throw new Error('Could not read daemon.json to claim the home.');
      Object.assign(state, restoreRestartSource(permissions, file, this.logger));
      this.prepareDashboardLayout();
      for (const problem of diagnostics) this.logger.warn('CONFIG PROBLEM', { problem });
      permissions.verifiedHome();
      if (file.kind === 'missing') {
        if (!claimDaemonState(permissions.homePath, state)) throw new Error('Another daemon claimed daemon.json first.');
      } else {
        // A failed rename leaves the entire predecessor record in place.
        writePrivateRecord(daemonStatePath(permissions.homePath), state);
      }
      this.publishedState = state;
      if (this.options.afterPublish) {
        await this.options.afterPublish();
        if (this.stopping) throw new Error('Daemon stopped during startup.');
        permissions.verifiedHome();
        this.server.off('connection', refusePending);
      }
      const boot = { newAuditPlaceholder, previousDaemon: file.kind !== 'missing' };
      this.sessionIds = new SessionIds(permissions, () => this.requireHomeOwner(), this.logger, boot);
      try { await this.sessionIds.recover(); } catch (error) {
        if (!(error instanceof IdUnavailableError)) throw error;
        // A locked snapshot must not withhold the dashboard or restart recovery.
        // Session creation retries the read before it can issue a number.
        this.logger.warn('Session id recovery pending.', { error: String(error) });
      }
      if (this.stopping) throw new Error('Daemon stopped during startup.');
      messageIds = new MessageIds(permissions, () => {
        if (this.stopping) throw new HomeOwnershipError('The daemon is stopping. Reconnect and retry the send.');
        this.requireHomeOwner();
      }, this.logger,
        { ...boot, usedHomeAtStart: this.sessionIds.usedHomeAtStart }, this.options.messageIdLimit, this.auditHistory);
      try {
        const rows: unknown = JSON.parse(readHomeRecord(permissions, 'launcher-claims.json'));
        if (!Array.isArray(rows)) throw new Error('Expected saved launcher claims to be an array.');
        const grants = this.reload!.state.messaging.enabled ? this.launchProfiles.sessionLaunch ?? [] : [];
        this.claimCount = this.mailbox.restoreClaims(rows, grants);
        this.claimsRestored = true;
        this.saveLauncherClaims();
      } catch (error) {
        if (error instanceof HomeIdentityError) throw error;
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') this.claimsRestored = true;
        else this.logger.warn(this.claimsRestored ? 'Could not update saved launcher claims.' : 'Could not restore saved launcher claims.');
      }
    } catch (error) {
      if (this.publishedState === null) {
        // A file operation can throw after publishing. Inspect under the home
        // claim so shutdown only removes a record that still names us.
        try {
          const current = readDaemonState(permissions);
          if (current !== null && current.instanceId === state.instanceId && current.pid === state.pid &&
              current.port === state.port && current.token === state.token) this.publishedState = state;
        } catch { /* An unreadable record cannot be claimed as ours. */ }
      }
      if (this.publishedState === null) {
        this.releaseOwnership();
        await this.closeServerOnly();
      }
      throw error;
    }

    // Belt and braces for the unlink/claim TOCTOU sliver: shortly after
    // start-up, if the published record names someone else and nobody is
    // attached to us, bow out quietly. Clients only ever discover the daemon
    // named in the file, so nobody can be depending on us yet.
    this.raceCheckTimer = setTimeout(() => {
      let current;
      try { current = readDaemonState(permissions); }
      catch (error) { if (error instanceof HomeIdentityError) return; throw error; }
      if (
        current !== null &&
        current.instanceId !== this.instanceId &&
        this.manager.size() === 0 &&
        this.sockets.size === 0
      ) {
        this.logger.info('lost start-up race after claim, stopping', {
          winnerPid: current.pid,
        });
        void this.stop({ removeState: false }).then(() => {
          this.options.onSelfStop?.('lost-race');
        });
      }
    }, 1_000);
    this.raceCheckTimer.unref();

    // Capture profiles an earlier daemon on this home could not remove, which
    // Windows can refuse while a browser's last processes hold them. Only
    // folders a capture names, untouched for longer than any capture runs.
    void this.sweepCaptureProfilesWhileRunning(captureProfileRoot(permissions.homePath));

    if (this.omitInheritedNoColor) this.logger.info('omitting inherited output setting from agent tool shell', { names: ['NO_COLOR'] });
    this.warnPassthrough();

    this.statePublishTimer = setInterval(() => {
      void this.keepStatePublished();
    }, this.options.statePublishCheckMs ?? STATE_PUBLISH_CHECK_MS);
    this.statePublishTimer.unref();

    // Prompt-stall scanner: overlap-guarded because snapshots are
    // async: a slow render must skip a beat, never queue a backlog.
    this.promptScanTimer = setInterval(() => {
      if (this.promptScanRunning) return;
      this.promptScanRunning = true;
      this.scanForPromptStalls()
        .catch((error: unknown) => {
          this.logger.warn('prompt scan failed', { error: String(error) });
        })
        .finally(() => {
          this.promptScanRunning = false;
        });
    }, this.options.promptScanIntervalMs ?? PROMPT_SCAN_INTERVAL_MS);
    this.promptScanTimer.unref();
    if (this.reload?.status.reason) this.logger.warn('Degraded configuration at startup', { reason: this.reload.status.reason });
    await this.configWatcher!.start();
    if (this.stopping) throw new Error('Daemon stopped during startup.');
    this.activateDashboardLayout();
    this.promptScheduler.start();

    this.logger.info('daemon started', {
      port: this.portValue,
      pid: process.pid,
      version: this.version,
    });
    // Even the synchronous part of recovery can repair a counter on disk.
    // Leave it and Windows file preparation out of start-up and restart recovery.
    this.messageIds = messageIds;
    setImmediate(() => {
      if (this.stopping) return;
      void messageIds.recover().then(() => messageIds.prepare()).catch((error: unknown) => {
        if (!this.stopping && !isHomeError(error)) this.logger.warn('Message id recovery pending.', { error: String(error) });
      });
    });
    // Startup may take longer than a short configured idle period. Start its
    // clock only after the config watcher has completed its permission read.
    this.lastActivity = Date.now();
    this.idleTimer = setInterval(() => {
      const minutes = this.reload?.state.config.idleMinutes;
      const idleMs = minutes === undefined ? DEFAULT_IDLE_MS : minutes * 60_000;
      this.lapseIdleClaims();
      // Reap sessions whose grace has lapsed before judging idleness. A
      // rejected sweep must be caught here, or it becomes an
      // unhandledRejection and the handler in index.ts stops the daemon.
      this.sweepExited().catch((error: unknown) => {
        this.logger.warn('exited-session sweep failed', { error: String(error) });
      });
      // Never exit while any session is live: an unattended agent run with no
      // connected clients is a core use case, not idleness (design §2.3).
      if (
        this.manager.liveCount() === 0 &&
        this.sockets.size === 0 &&
        Date.now() - this.lastActivity > idleMs
      ) {
        this.logger.info('idle shutdown', { idleMs });
        void this.stop().then(() => {
          this.options.onSelfStop?.('idle');
        });
      }
    }, this.options.idleCheckIntervalMs ?? IDLE_CHECK_INTERVAL_MS);
    this.idleTimer.unref();
    return { port: this.portValue, token: this.tokens.token };
  }

  /**
   * Whether the daemon a record names is running, so that this one must
   * defer to it: one that answers its health check, or one whose process is
   * alive and whose port accepts a connection although it is too busy to
   * answer. A record naming this very daemon is not an incumbent, and one
   * naming this process that does not answer is a leftover from an earlier
   * process that had the same pid.
   */
  private async incumbentRunning(record: DaemonState): Promise<boolean> {
    if (record.port === this.portValue) return false;
    if (await this.isHealthy(record.port)) return true;
    if (record.pid === process.pid) return false;
    if (await daemonRunning(record)) {
      this.logger.info('deferring to a running daemon that did not answer its health check', {
        pid: record.pid,
        port: record.port,
      });
      return true;
    }
    return false;
  }

  /**
   * Keep daemon.json naming this daemon while it runs. When the file is
   * missing, holds no daemon record or names a daemon that has gone, publish
   * it again, so new clients can still reach this daemon's sessions. When it
   * names another daemon that is running, leave it, but say so once in
   * daemon.log: new clients reach that daemon, and this one's sessions only
   * through clients already connected. A file that cannot be read is left
   * alone, since a failed read says nothing about what it holds.
   */
  private async keepStatePublished(): Promise<void> {
    const published = this.publishedState;
    if (published === null || this.stopping || this.statePublishRunning || !this.homeOwner?.held()) return;
    this.statePublishRunning = true;
    try {
      const file = inspectDaemonState(this.configPermissions!);
      if (file.kind === 'unreadable') return;
      if (file.kind === 'record') {
        const current = file.state;
        if (current.instanceId === this.instanceId && current.pid === published.pid && current.port === published.port) {
          this.foreignOwnerReported = null;
          return;
        }
        if (await daemonRunning(current)) {
          if (this.foreignOwnerReported !== current.pid) {
            this.foreignOwnerReported = current.pid;
            this.logger.warn('daemon.json names another running daemon; new clients reach it, not this one', {
              otherPid: current.pid,
              otherPort: current.port,
              sessions: this.manager.size(),
            });
          }
          return;
        }
        // A successor may still need this record as its only restart source.
        if (hasRestartEvidence(current)) return;
        if (this.stopping || !this.homeOwner?.held()) return;
        removeDaemonStateIf(this.configPermissions!, current);
      } else if (file.kind === 'not-a-record') {
        removeDaemonStateIfNotARecord(this.configPermissions!, file.raw);
      }
      if (this.stopPromise === null && claimDaemonState(this.configPermissions!.homePath, published)) {
        this.foreignOwnerReported = null;
        this.logger.warn(
          'daemon.json was missing, held no daemon record or named a daemon that has gone; published it again',
          { pid: published.pid, port: published.port },
        );
      }
    } catch (error) {
      this.logger.warn('checking daemon.json failed', { error: String(error) });
    } finally {
      this.statePublishRunning = false;
    }
  }

  private async isHealthy(port: number): Promise<boolean> {
    try {
      const response = await fetch(`http://127.0.0.1:${String(port)}/health`, {
        signal: AbortSignal.timeout(1_500),
      });
      if (!response.ok) return false;
      const body: unknown = await response.json();
      return typeof body === 'object' && body !== null && (body as { ok?: boolean }).ok === true;
    } catch {
      return false;
    }
  }

  private closeServerOnly(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
    });
  }

  /** Keep one timer for the earliest profile due for another check. */
  private async sweepCaptureProfilesWhileRunning(root: string): Promise<void> {
    let nextSweepAt = Infinity;
    await sweepCaptureProfiles(root, this.logger, STALE_PROFILE_AGE_MS, Date.now(), eligibleAt => {
      nextSweepAt = Math.min(nextSweepAt, eligibleAt);
    });
    if (this.stopping || nextSweepAt === Infinity) return;
    const delay = Math.max(1, Math.min(nextSweepAt - Date.now() + 1, 2_147_483_647));
    this.captureProfileSweepTimer = setTimeout(() => {
      this.captureProfileSweepTimer = null;
      if (!this.stopping) void this.sweepCaptureProfilesWhileRunning(root);
    }, delay);
    this.captureProfileSweepTimer.unref();
  }

  // ------------------------------------------------------------------- stop
  /**
   * Kill every session's process tree and release our discovery record. A
   * restart leaves a credential-free handoff for the next owner.
   * The daemon must never exit and strand running agent CLIs (design §2.3).
   */
  stop(opts: { removeState?: boolean; restart?: boolean; reopenDashboards?: boolean; consoleHostDeadline?: number } = {}): Promise<void> {
    // Idle-stop, signal handlers and explicit stops can overlap, so everyone
    // awaits the one real shutdown.
    if (opts.consoleHostDeadline !== undefined) this.shortenHostSweep?.(opts.consoleHostDeadline);
    if (this.stopPromise === null) {
      this.expireRestartPreparation();
      clearTimeout(this.preparationTimer);
      if (this.dashboardLayout.preparation) this.auditPreparation('stop');
      this.stopping = true;
      if (this.readingBootConfig && !this.server.listening && this.publishedState === null && !this.homeOwner) {
        // Only the helpers have started. Leave the bounded home check to
        // start() so it can identify an incumbent before the stop guard.
        this.configPermissions!.stopAclReader();
        this.stopPromise = Promise.resolve().then(() => { this.logger.info('daemon stopped'); });
        return this.stopPromise;
      }
      this.captureStop.abort();
      this.cancelLayoutOperations('daemon-stopping');
      for (const window of [...this.dashboardLayout.windows.values()]) if (window.state !== 'open') this.dashboardLayout.close(window.id);
      for (const { timer } of this.layoutDisconnects.values()) clearTimeout(timer);
      this.layoutDisconnects.clear();
      if (this.captureProfileSweepTimer !== null) clearTimeout(this.captureProfileSweepTimer);
      this.captureProfileSweepTimer = null;
      this.mailbox.withdrawNotices('daemon-stopped', {});
      this.notices.stop();
      this.promptScheduler.stop();
      this.configWatcher?.stop();
      this.configPermissions?.close();
      if (this.pendingHomeOwner.cancel) this.writeShutdownRecord('daemon-owner', this.pendingHomeOwner.cancel, 'release');
      this.shutdownRecords = this.saveShutdownRecords(opts);
      this.stopPromise = this.doStop(opts.consoleHostDeadline);
    }
    return this.stopPromise;
  }

  private saveShutdownRecords(opts: { removeState?: boolean; restart?: boolean; reopenDashboards?: boolean }): Promise<void> {
    return Promise.resolve().then(() => {
      const state = opts.removeState !== false && this.homeOwner ? this.publishedState : null;
      if (state) {
        // Publish the final claims, source, snapshot and handoff in one turn.
        this.writeShutdownRecord('launcher-claims.json', () => this.saveLauncherClaims());
        if (this.layoutReady) this.writeShutdownRecord(DASHBOARD_LAYOUT_FILE, () => {
          this.requireHomeOwner();
          this.syncDashboardSessions();
          const saved = this.dashboardLayout.save(opts.reopenDashboards === true, id => this.dashboardPredecessor(id), this.now());
          writePrivateRecord(path.join(this.configPermissions!.homePath, DASHBOARD_LAYOUT_FILE), saved, () => this.requireHomeOwner(), true);
          this.audit.record('daemon', 'dashboard-layout-save', undefined, { windows: saved.windows.length, reopen: saved.restorePending }, undefined, 'daemon');
        });
        if (opts.restart) {
          this.writeShutdownRecord('restart-source.json', () => {
            this.requireHomeOwner();
            writePrivateRecord(path.join(this.configPermissions!.homePath, 'restart-source.json'), { restartFrom: this.instanceId });
          });
          this.writeShutdownRecord('previous-sessions.json', () => this.savePreviousSessions());
        }
        this.writeShutdownRecord('daemon.json', () => this.finishDiscovery(state, opts.restart === true));
      }
      this.releaseOwnership();
    });
  }

  private finishDiscovery(state: DaemonState, restart: boolean): void {
    const discovery = this.requireHomeOwner();
    if (discovery.kind === 'unreadable') throw new Error('Could not read daemon.json before shutdown.');
    const handoff = restart ? { restartFrom: this.instanceId } : {
      restartFrom: state.restartFrom, restartSourcePending: state.restartSourcePending, restartCandidates: state.restartCandidates,
    };
    if (handoff.restartFrom || handoff.restartCandidates) {
      // If replacement fails, the live record can still confirm a snapshot
      // stamped by this instance after the storage fault clears.
      writePrivateRecord(daemonStatePath(this.configPermissions!.homePath), handoff);
    } else if (discovery.kind === 'not-a-record') {
      removeDaemonStateIfNotARecord(this.configPermissions!, discovery.raw);
    } else {
      removeDaemonStateIf(this.configPermissions!, state);
    }
  }

  private writeShutdownRecord(file: string, write: () => void, verb = 'save'): void {
    try { write(); }
    catch (error) { this.shutdownRecordFailure(file, verb, error); }
  }

  private shutdownRecordFailure(file: string, verb: string, error: unknown): void {
    const message = `Could not ${verb} ${file} during shutdown.`;
    this.shutdownWarnings.push(message);
    this.logger.warn(message, { code: (error as NodeJS.ErrnoException).code });
  }

  private releaseOwnership(): void {
    const owner = this.homeOwner;
    this.homeOwner = undefined;
    if (owner) this.writeShutdownRecord('daemon-owner', owner.release, 'release');
  }

  private requireHomeOwner(): DaemonStateFile {
    const state = this.publishedState;
    if (this.homeOwner?.held() && state) {
      const file = inspectDaemonState(this.configPermissions!);
      // The exclusive home marker still protects the durable files when
      // discovery is missing, damaged or temporarily inaccessible.
      if (file.kind !== 'record' && file.kind !== 'restart-handoff') return file;
      if (file.kind === 'record' && file.state.instanceId === this.instanceId &&
          file.state.pid === state.pid && file.state.port === state.port) return file;
    }
    // held() also returns false when the home path fails verification.
    this.configPermissions?.verifiedHome();
    throw new HomeOwnershipError('This daemon no longer owns the discovery record.');
  }

  private async doStop(clientHostDeadline?: number): Promise<void> {
    for (const socket of this.sockets) this.socketHeartbeats.get(socket)?.stop();
    // The embedded listener closes before killAll. When shutdown ends live
    // sessions, allow their host lookup the same bounded time as standalone
    // teardown. An already idle embedded daemon can finish promptly.
    const tearingDown = this.options.exitProcessOnStop || (process.platform === 'win32' && this.liveSessions > 0);
    let hostDeadline = Math.min(clientHostDeadline ?? Infinity, Date.now() + (tearingDown ? 45_000 : 5_000));
    if (process.platform === 'win32') {
      for (const deadline of this.stopObservers.values()) hostDeadline = Math.min(hostDeadline, deadline);
      this.shortenHostSweep = limitConsoleHostEndCommands(hostDeadline);
    }
    if (this.idleTimer !== null) clearInterval(this.idleTimer);
    if (this.raceCheckTimer !== null) clearTimeout(this.raceCheckTimer);
    if (this.statePublishTimer !== null) clearInterval(this.statePublishTimer);
    if (this.promptScanTimer !== null) clearInterval(this.promptScanTimer);
    for (const timer of this.promptGraceTimers.values()) clearTimeout(timer);
    this.promptGraceTimers.clear();
    this.folderPickerAbort?.abort(new FolderPickerFailureError('The folder picker was stopped.'));
    for (const read of this.widerReads.values()) read.abort.abort();
    const readsDone = Promise.allSettled([...this.widerReads.values()].map((read) => read.done));
    const widerDeadline = Date.now() + 250;
    await this.closeMessageIds();
    await this.shutdownRecords;
    for (const { socket } of this.dashboardWindows()) socket.send(JSON.stringify({ type: 'dashboard-stopped' }));
    // A free port lets a successor retire the ownership marker. Keep it
    // bound through publication, then close without waiting for PTY teardown.
    const listenerClosed = this.closeServerOnly();
    let widerTimer: NodeJS.Timeout | undefined;
    const widerOutcome = await Promise.race([
      readsDone.then(() => 'settled' as const),
      new Promise<'timeout'>((resolve) => {
        widerTimer = setTimeout(() => resolve('timeout'), Math.max(0, widerDeadline - Date.now()));
      }),
    ]);
    if (widerTimer !== undefined) clearTimeout(widerTimer);
    if (widerOutcome === 'timeout') this.logger.warn('wider reads exceeded shutdown restoration budget');
    for (const socket of this.sockets) {
      try {
        socket.close();
      } catch {
        // Best effort.
      }
    }

    await this.manager.killAll();
    const hostSweep = process.platform === 'win32' ? sweepConsoleHostsOnStop(hostDeadline) : undefined;
    if (this.folderPickerDone !== null) {
      let pickerWaitTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.folderPickerDone,
        new Promise<void>((resolve) => { pickerWaitTimer = setTimeout(resolve, FOLDER_PICKER_SHUTDOWN_WAIT_MS); }),
      ]);
      if (pickerWaitTimer !== undefined) clearTimeout(pickerWaitTimer);
    }
    if (this.folderPickerHandlers.size > 0) {
      let handlerWaitTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...this.folderPickerHandlers]),
        new Promise<void>((resolve) => { handlerWaitTimer = setTimeout(resolve, FOLDER_PICKER_SHUTDOWN_WAIT_MS); }),
      ]);
      if (handlerWaitTimer !== undefined) clearTimeout(handlerWaitTimer);
    }
    // Revoke grants even if browser detection or spawn never settles. A late
    // launcher result also takes the stopping path in openDashboardWindow.
    for (const grant of this.pendingDashboardGrants) this.tokens.revokeDashboardGrant(grant);
    if (this.dashboardOpenPromise !== null) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.dashboardOpenPromise,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, DASHBOARD_LAUNCH_SHUTDOWN_WAIT_MS); }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    }
    // Only now terminate lingering keep-alive connections, so close() cannot hang.
    this.server.closeAllConnections();
    await listenerClosed;
    if (hostSweep) await hostSweep;
    this.logger.info('daemon stopped');
  }

  private warnPassthrough(): void {
    const { exposed } = this.environmentReport();
    if (exposed.length) this.logger.warn(
      'sessionEnv "passthrough" hands every session the daemon environment, including these variables whose names look like credentials',
      { names: exposed });
  }

  private environmentReport(): { mode: 'clean' | 'list' | 'passthrough'; exposed: string[] } {
    const mode = this.sessionEnv;
    if (mode === 'passthrough') return { mode, exposed: credentialShapedNames(process.env) };
    return { mode: mode === 'clean' ? 'clean' : 'list', exposed: [] };
  }

  // ------------------------------------------------------- request handling
  private hostAllowed(host: string | undefined): boolean {
    if (host === undefined || this.portValue === null) return false;
    const normalised = host.toLowerCase();
    return (
      normalised === `127.0.0.1:${String(this.portValue)}` ||
      normalised === `localhost:${String(this.portValue)}`
    );
  }

  private originAllowed(origin: string | undefined): boolean {
    if (origin === undefined) return true; // non-browser clients send none
    if (this.portValue === null) return false;
    const normalised = origin.toLowerCase();
    return (
      normalised === `http://127.0.0.1:${String(this.portValue)}` ||
      normalised === `http://localhost:${String(this.portValue)}`
    );
  }

  /**
   * An Origin that is this daemon's own and whose host matches `Host`.
   * `127.0.0.1` and `localhost` are both allowed names, and they are not the
   * same host: a cookie minted for one must not be presented as the other.
   */
  private originMatchesRequest(req: http.IncomingMessage): boolean {
    const origin = headerOne(req, 'origin');
    if (origin === undefined || origin === '') return false;
    if (!this.originAllowed(origin)) return false;
    const host = headerOne(req, 'host');
    if (host === undefined) return false;
    try {
      return new URL(origin).host.toLowerCase() === host.toLowerCase();
    } catch {
      return false;
    }
  }

  /** Top-level document load of the dashboard. Origin may be absent. */
  private isDocumentNavigation(req: http.IncomingMessage): boolean {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    if (headerOne(req, 'sec-fetch-mode') !== 'navigate') return false;
    if (headerOne(req, 'sec-fetch-dest') !== 'document') return false;
    const site = headerOne(req, 'sec-fetch-site');
    if (site !== 'none' && site !== 'same-origin') return false;
    const origin = headerOne(req, 'origin');
    if (origin === undefined || origin === '') return true;
    return this.originMatchesRequest(req);
  }

  /** Same-origin read, such as `GET /sessions` from the dashboard page. */
  private isSameOriginRead(req: http.IncomingMessage): boolean {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    if (headerOne(req, 'sec-fetch-site') !== 'same-origin') return false;
    const mode = headerOne(req, 'sec-fetch-mode');
    if (mode !== 'cors' && mode !== 'no-cors' && mode !== 'same-origin') return false;
    const origin = headerOne(req, 'origin');
    if (origin === undefined || origin === '') return true;
    return this.originMatchesRequest(req);
  }

  /** `same-site`, `cross-site`, or any site value that is not a dashboard site. */
  private forbiddenFetchSite(site: string | undefined): boolean {
    if (site === undefined || site === '') return false;
    return site !== 'none' && site !== 'same-origin';
  }

  private dashboardCookiePresented(header: string | undefined): boolean {
    if (header === undefined) return false;
    for (const part of header.split(';')) {
      const at = part.indexOf('=');
      if (at === -1) continue;
      if (part.slice(0, at).trim() === DASHBOARD_COOKIE) return true;
    }
    return false;
  }

  /** The first `sp_dash` value the daemon issued for the current credential. */
  private dashboardCookieToken(header: string | undefined): string | null {
    for (const value of cookieValues(header, DASHBOARD_COOKIE)) {
      if (this.tokens.verifyDashboardToken(value)) return value;
    }
    return null;
  }

  private auditDashboardRefusal(req: http.IncomingMessage, reason: string, actor = 'dashboard'): void {
    this.audit.record(actor, 'refuse', undefined, {
      method: req.method ?? '',
      path: pathOnly(req.url),
      reason,
    });
  }

  /**
   * Why a presented cookie was refused on a route that may omit Origin:
   * the dashboard page, outside a document navigation, and `GET /sessions`.
   * A present Origin that does not match is `origin`. These routes allow an
   * absent Origin, so that absence is not the reason: the Fetch Metadata is.
   */
  private cookieRefusalReason(req: http.IncomingMessage): string {
    const origin = headerOne(req, 'origin');
    const originAbsent = origin === undefined || origin === '';
    if (!originAbsent && !this.originMatchesRequest(req)) return 'origin';
    return 'fetch-site';
  }

  private dashboardDocument(html: string, proof: string | null): string {
    const withProof = proof === null ? html.replace(DASHBOARD_PROOF_META, '')
      : html.replace(DASHBOARD_PROOF_META, `<meta name="sp-csrf" content="${proof}"><meta name="sp-instance" content="${this.instanceId}">`);
    const size = proof === null ? undefined : this.reload?.state.config.dashboard?.fontSize;
    return withProof.replace(DASHBOARD_FONT_META,
      size === undefined ? '' : `<meta name="sp-dashboard-font-size" content="${String(size)}">`);
  }

  private sendDashboardPage(
    res: http.ServerResponse,
    proof: string | null,
    head: boolean,
  ): void {
    // Read and validate the requested document before sending success headers.
    // An unreadable dashboard file affects this request, not daemon startup.
    const html = fs.readFileSync(dashboardHtmlPath, 'utf8');
    const document = head ? '' : this.dashboardDocument(html, proof);
    const headers: Record<string, string> = {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': pageCsp(html),
    };
    res.writeHead(200, headers);
    res.end(document);
  }

  /**
   * `GET` and `HEAD /dashboard`. A grant is spent only by an accepted
   * document navigation, which redirects with a cookie before any page loads.
   * A fetch does not spend it. A bad, spent or absent grant without a live
   * cookie returns the guidance page without revealing whether it was real.
   */
  private handleDashboardPage(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
    const site = headerOne(req, 'sec-fetch-site');
    if (this.forbiddenFetchSite(site)) {
      this.auditDashboardRefusal(req, 'fetch-site');
      json(res, 403, { error: 'Forbidden.' });
      return;
    }
    const grant = url.searchParams.get('dt');
    // An empty dt is still a presented grant: it must never fall through to a cookie.
    const grantPresented = grant !== null;
    const cookiePresented = this.dashboardCookiePresented(req.headers.cookie);
    const cookie = this.dashboardCookieToken(req.headers.cookie);
    if (this.isDocumentNavigation(req)) {
      if (grantPresented) {
        const target = this.layoutGrants.get(grant);
        this.layoutGrants.delete(grant);
        const redeemed = this.tokens.redeemDashboardGrant(grant, this.now(), cookie);
        if (redeemed !== null) {
          this.retireDashboardSockets();
          this.audit.record('dashboard', 'grant-redeem');
          if (target && this.dashboardLayout.windows.get(target)?.state === 'opening') this.layoutRedeemed.add(target);
          res.writeHead(303, {
            location: target ? `/dashboard?window=${encodeURIComponent(target)}` : '/dashboard',
            'set-cookie': dashboardCookie(redeemed.token),
            'cache-control': 'no-store',
          });
          res.end();
          return;
        }
        this.sendDashboardPage(res, null, req.method === 'HEAD');
        return;
      }
      const proof = cookie === null ? null : this.tokens.issueDashboardProof();
      if (cookie !== null && proof === null) {
        this.auditDashboardRefusal(req, 'limit');
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store', 'content-security-policy': PAGE_CSP });
        res.end('Too many dashboard windows are open. Close one and reload this page.');
        return;
      }
      const target = url.searchParams.get('window');
      if (target !== null) {
        const prior = [...this.layoutProofs].find(([, id]) => id === target);
        if (!proof || this.dashboardLayout.windows.get(target)?.state !== 'opening' || (!this.layoutRedeemed.delete(target) && !prior)) {
          this.sendDashboardPage(res, null, req.method === 'HEAD');
          return;
        }
        if (prior) this.layoutProofs.delete(prior[0]);
        this.layoutProofs.set(proof, target);
      }
      this.sendDashboardPage(res, proof, req.method === 'HEAD');
      return;
    }
    if (grantPresented || cookiePresented) {
      if (!this.isSameOriginRead(req)) {
        this.auditDashboardRefusal(req, this.cookieRefusalReason(req));
        json(res, 403, { error: 'Forbidden.' });
        return;
      }
    }
    this.sendDashboardPage(res, null, req.method === 'HEAD');
  }

  private async openDashboardWindow(req: http.IncomingMessage | undefined, actor: string, window?: string, current = () => true): Promise<boolean> {
    if (this.stopping || !current()) return false;
    const grant = this.tokens.mintDashboardGrant({ now: this.now(), continueCredential: window !== undefined && this.dashboardWindows().length > 0 });
    if (window !== undefined) this.layoutGrants.set(grant, window);
    this.pendingDashboardGrants.add(grant);
    const pageUrl = `http://127.0.0.1:${String(this.port)}/dashboard?dt=${grant}`;
    // The dashboard opens only in the isolated profile. The viewer launcher
    // may fall back to the default browser so a session start never fails;
    // that fallback would hand this grant to a profile with extensions.
    const launch = this.options.launcher ?? launchDashboard;
    let opened: ViewerLaunchResult;
    try {
      opened = await launch(pageUrl, this.configPermissions!.homePath, this.viewer, this.logger, {
        shouldLaunch: () => !this.stopping && current(),
        onBrowserStarted: (child, executable, profile) => {
          this.browserChildren.started(child, executable, profile);
          if (child.pid && actor === 'daemon') this.placementBatch?.prime(child.pid);
        },
      });
    } catch {
      // The thrown text can carry the URL. It is not logged and not returned.
      opened = { launched: false, mode: 'no-window' };
    }
    this.pendingDashboardGrants.delete(grant);
    if (this.stopping || (!current() && this.dashboardLayout.windows.get(window ?? '')?.state !== 'open') || !opened.launched || opened.mode === 'default-browser') {
      // A completed additive registration may arrive before the spawn result.
      // Revocation of an unused grant must never retire that new document.
      if (window === undefined || this.layoutGrants.delete(grant)) this.tokens.revokeDashboardGrant(grant);
      this.retireDashboardSockets();
      if (req) this.auditDashboardRefusal(req, 'launch-failed');
      return false;
    }
    this.audit.record(actor, 'grant-mint', undefined, { credential: 'dashboard' });
    return true;
  }

  private async handleDashboardOpen(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    actor: string,
  ): Promise<void> {
    // The body cannot choose a lifetime. It is read so a keep-alive connection
    // is not left holding it, and then ignored.
    await readBody(req);
    if (await this.openDashboardWindow(req, actor)) {
      this.dashboardWindowStartedAt = this.now();
      json(res, 200, { opened: true });
    } else {
      json(res, 502, {
        error:
          'The dashboard window did not open. ShellPuppet opens the dashboard only in its ' +
          'own browser profile; set viewer.browserPath in config.json to a Chromium-family ' +
          'browser.',
      });
    }
  }

  private async handleDesktopOpen(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    actor: string,
  ): Promise<void> {
    await readBody(req);
    if (this.hasLiveDashboardSocket()) {
      json(res, 200, { opened: false, alreadyOpen: true });
      return;
    }
    const result = await this.openDashboardForStart(req, actor);
    if (result.launched) {
      json(res, 200, { opened: true, alreadyOpen: false });
    } else if (result.reason === 'a dashboard window is opening' || result.reason === 'a dashboard is connected') {
      json(res, 200, { opened: false, alreadyOpen: true });
    } else {
      json(res, 502, { error: 'The dashboard window did not open. Set viewer.browserPath in config.json to a Chromium-family browser.' });
    }
  }

  private async openDashboardForStart(req: http.IncomingMessage, actor: string): Promise<ViewerLaunchResult> {
    if (this.hasLiveDashboardSocket()) {
      return { launched: false, mode: 'dashboard', reason: 'a dashboard is connected' };
    }
    if (this.restoringLayout) return { launched: false, mode: 'dashboard', reason: 'a dashboard window is opening' };
    if (this.dashboardWindowStartedAt > 0 && this.now() - this.dashboardWindowStartedAt < 30_000) {
      return { launched: false, mode: 'dashboard', reason: 'a dashboard window is opening' };
    }
    if (this.dashboardOpenPromise !== null) {
      const opened = await this.dashboardOpenPromise;
      return opened
        ? { launched: false, mode: 'dashboard', reason: 'a dashboard window is opening' }
        : { launched: false, mode: 'dashboard', reason: 'the dashboard window did not open' };
    }
    this.dashboardOpenPromise = this.openDashboardWindow(req, actor).then((opened) => {
      if (opened) this.dashboardWindowStartedAt = this.now();
      return opened;
    }).finally(() => { this.dashboardOpenPromise = null; });
    const opened = await this.dashboardOpenPromise;
    return opened
      ? { launched: true, mode: 'dashboard', reason: 'opened in the dashboard' }
      : { launched: false, mode: 'dashboard', reason: 'the dashboard window did not open' };
  }

  private writeSessionList(res: http.ServerResponse, url: URL): void {
    const hide = queryFlag(url, 'hideReasoning');
    const waitingOnly = queryFlag(url, 'waitingOnly');
    if (hide === null || waitingOnly === null) {
      json(res, 400, { error: hide === null ? BAD_HIDE_REASONING : 'waitingOnly must be true or false.' });
      return;
    }
    const values = url.searchParams.getAll('unchangedForMinutes');
    const minutes = values.length === 0 ? 0 : unchangedMinutes(values[0]!);
    if (values.length > 1 || minutes === undefined) {
      json(res, 400, { error: 'unchangedForMinutes must be a single positive whole number of minutes.' });
      return;
    }
    const rows = waitingOnly ? this.waitingSessions(hide, { list: true }) : this.listWithPrompts(hide);
    const now = this.monotonic();
    const sessions = rows.flatMap(row => {
      const session = this.manager.get(row.id);
      if (!session || session.exited) return minutes ? [] : [row];
      const unchangedMs = this.screenAge.elapsed(session, now);
      return unchangedMs >= minutes * 60_000 ? [{ ...row, unchangedMs }] : [];
    });
    json(res, 200, { sessions, version: this.version, instanceId: this.instanceId });
  }

  private waitingSessions(hideReasoning: boolean, { list, ids }: { list?: boolean; ids?: ReadonlySet<string> }) {
    return this.listWithPrompts(hideReasoning).flatMap((session) => {
      const waiting = session.waitingOnPrompt;
      const unsentMs = list ? session.unsentMs : undefined;
      const waitingMs = waiting?.waitingMs ?? unsentMs;
      if (session.exited || waitingMs === undefined || (ids !== undefined && !ids.has(session.id))) return [];
      return [{
        id: session.id,
        label: session.label,
        ...(list ? { cwd: session.cwd } : {}),
        ...(unsentMs === undefined ? {} : { unsent: true, unsentMs }),
        ...(waiting?.question === undefined ? {} : { question: waiting.question }),
        ...(waiting?.options === undefined ? {} : { options: waiting.options }),
        ...(waiting?.selectedOption === undefined ? {} : { selectedOption: waiting.selectedOption }),
        waitingMs,
      }];
    });
  }

  private async waitAcrossSessions(res: http.ServerResponse, url: URL): Promise<void> {
    const hide = queryFlag(url, 'hideReasoning');
    const now = queryFlag(url, 'now');
    const stalled = queryFlag(url, 'stalled');
    const prompt = queryFlag(url, 'prompt');
    const timeoutText = url.searchParams.get('timeout');
    const timeout = timeoutText === null ? DEFAULT_WAIT_TIMEOUT_MS : Number(timeoutText);
    if (hide === null || now === null || stalled === null || prompt === null || (!prompt && !stalled) ||
        !Number.isFinite(timeout) || timeout < 0 || timeout > MAX_WAIT_TIMEOUT_MS ||
        ['text', 'regex', 'quiet', 'debounce', 'matchAfterInput'].some((key) => url.searchParams.has(key))) {
      json(res, 400, { error: 'A multi-session wait needs prompt=true and/or stalled=true, optional now, hideReasoning and a timeout from 0 to 300000 ms.' });
      return;
    }
    const requested = url.searchParams.getAll('session');
    const missing = requested.find(id => this.manager.get(id) === undefined);
    if (missing !== undefined) {
      json(res, 404, { error: this.sessionIds?.earlierRunError(missing) ?? 'No such session in session list.' });
      return;
    }
    const ids = requested.length === 0 ? undefined : new Set(requested);
    const started = Date.now();
    this.waitsInFlight += 1;
    try {
      while (!res.destroyed) {
        const waiting = prompt ? this.waitingSessions(hide, { ids }) : [];
        const stalledSessions = stalled ? this.listWithPrompts(hide).flatMap(session =>
          session.exited || session.stalled === undefined || (ids !== undefined && !ids.has(session.id)) ? [] :
            [{ id: session.id, label: session.label, reason: 'stalled' as const, stalled: session.stalled }]) : [];
        const sessions = [...(stalled ? waiting.map(session => ({ ...session, reason: 'prompt' as const })) : waiting), ...stalledSessions];
        const waitedMs = Date.now() - started;
        if (sessions.length > 0 || now || waitedMs >= timeout) {
          json(res, 200, { matched: sessions.length > 0, reason: waiting.length > 0 ? 'prompt' : stalledSessions.length > 0 ? 'stalled' : 'timeout', waitedMs, sessions });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(WAIT_POLL_INTERVAL_MS, timeout - waitedMs)));
      }
    } finally {
      this.waitsInFlight -= 1;
    }
  }

  /** Cookie-authenticated `GET /sessions`. A missing or wrong proof is a 403. */
  private serveDashboardSessionList(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
    const presented = this.dashboardCookiePresented(req.headers.cookie);
    const cookie = this.dashboardCookieToken(req.headers.cookie);
    if (cookie === null) {
      if (presented) this.auditDashboardRefusal(req, 'unauthenticated');
      json(res, 401, { error: 'Unauthorised: a valid client token is required.' });
      return;
    }
    if (!this.isSameOriginRead(req)) {
      this.auditDashboardRefusal(req, this.cookieRefusalReason(req));
      json(res, 403, { error: 'Forbidden.' });
      return;
    }
    const proof = headerOne(req, 'x-shellpuppet-csrf');
    if (!this.tokens.acceptsDashboardProof(proof)) {
      this.auditDashboardRefusal(req, 'proof');
      json(res, 403, { error: 'Forbidden.' });
      return;
    }
    this.lastActivity = Date.now();
    this.writeSessionList(res, url);
  }

  /** Build the metadata response without creating a text-bearing mailbox entry. */
  private writeUnreadAge(res: http.ServerResponse, actor: string): void {
    const messages = this.mailbox.unreadAge(this.now());
    res.setHeader('Cache-Control', 'no-store');
    this.audit.record(actor, 'unread-age-read', undefined, { count: messages.length });
    this.lastActivity = Date.now();
    json(res, 200, { messages, notices: this.notices.counts });
  }

  /** Owner-wide history is available only with the dashboard cookie and document proof. */
  private serveDashboardMessages(req: http.IncomingMessage, res: http.ServerResponse, url: URL,
    unreadAge = false): void {
    const presented = this.dashboardCookiePresented(req.headers.cookie);
    if (this.dashboardCookieToken(req.headers.cookie) === null) {
      if (presented) this.auditDashboardRefusal(req, 'unauthenticated');
      json(res, 401, { error: 'Unauthorised.' });
      return;
    }
    if (!this.isSameOriginRead(req)) {
      this.auditDashboardRefusal(req, this.cookieRefusalReason(req));
      json(res, 403, { error: 'Forbidden.' });
      return;
    }
    if (!this.tokens.acceptsDashboardProof(headerOne(req, 'x-shellpuppet-csrf'))) {
      this.auditDashboardRefusal(req, 'proof');
      json(res, 403, { error: 'Forbidden.' });
      return;
    }
    if (unreadAge) {
      this.writeUnreadAge(res, 'dashboard');
      return;
    }
    const messages = this.mailbox.log();
    const counts: Record<string, number> = {};
    for (const entry of messages) {
      if (entry.state === 'waiting' || entry.state === 'nudged')
        counts[entry.to.id] = (counts[entry.to.id] ?? 0) + 1;
    }
    const summary = url.searchParams.get('summary') === '1';
    const groups = (this.reload?.state.messaging.allow ?? []).filter((rule) => typeof rule !== 'string')
      .map((rule) => ({ group: rule.group, members: rule.members, roles: rule.roles ?? [] }));
    this.audit.record('dashboard', 'msg-log', undefined, { count: messages.length });
    this.lastActivity = Date.now();
    json(res, 200, { enabled: this.reload?.state.messaging.enabled === true,
      counts, ...(summary ? {} : { messages, groups }) });
  }

  /** A cookie mutation: same-origin Fetch Metadata and a matching Origin. */
  private isSameOriginMutation(req: http.IncomingMessage): boolean {
    if (headerOne(req, 'sec-fetch-site') !== 'same-origin') return false;
    return this.originMatchesRequest(req);
  }

  /**
   * Why a cookie mutation is refused, for the audit. A missing or foreign
   * `Origin` is `origin`; a request whose `Origin` is this page's but whose
   * `Sec-Fetch-Site` is not `same-origin` is `fetch-site`. The route needs
   * both, so this only decides the reason a request failing both is recorded
   * under: naming the Origin keeps the two defences apart in the log.
   */
  private mutationRefusalReason(req: http.IncomingMessage): string {
    const origin = headerOne(req, 'origin');
    if (origin === undefined || origin === '' || !this.originMatchesRequest(req)) return 'origin';
    return 'fetch-site';
  }

  /**
   * What the page needs to show a profile, and nothing secret: the command
   * and arguments are the profile's own, and `envFromDaemon` contributes
   * configured names or "all". `{folder}` stays unexpanded here because it
   * depends on the click.
   */
  private async profileDescription(profile: LaunchProfile): Promise<Record<string, unknown>> {
    return {
      name: profile.name,
      role: profile.role ?? 'delegate',
      label: describeProfileText(profile.label ?? '', profile.name),
      purpose: describeProfileText(profile.purpose ?? '', profile.name),
      command: profile.command,
      args: [...profile.args],
      ...(profile.resume ? { canResume: true, resumeArgs: profile.resume,
        resumeCwd: profile.askCwd ? undefined : path.resolve(os.homedir(), profile.cwd ?? '.') } : {}),
      folderRequired: profile.askCwd,
      anyFolder: profile.anyFolder,
      folders: profile.folders.map((folder) => ({ name: folder.name, path: folder.path })),
      rootFolders: (await listRootFolders(profile.folderRoots.map((root) => path.resolve(os.homedir(), root))))
        .map((choice) => profile.anyFolder
          ? { ...choice, path: path.join(path.resolve(os.homedir(), profile.folderRoots[choice.rootIndex] ?? ''), choice.name) }
          : choice),
      envFromDaemon: profile.envFromDaemon === 'all' ? 'all' : [...profile.envFromDaemon],
    };
  }

  /** Cookie-authenticated `GET /dashboard/profiles`. A missing proof is a 403. */
  private async serveDashboardProfiles(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const presented = this.dashboardCookiePresented(req.headers.cookie);
    const cookie = this.dashboardCookieToken(req.headers.cookie);
    if (cookie === null) {
      if (presented) this.auditDashboardRefusal(req, 'unauthenticated');
      json(res, 401, { error: 'Unauthorised: a valid client token is required.' });
      return;
    }
    if (!this.isSameOriginRead(req)) {
      this.auditDashboardRefusal(req, this.cookieRefusalReason(req));
      json(res, 403, { error: 'Forbidden.' });
      return;
    }
    if (!this.tokens.acceptsDashboardProof(headerOne(req, 'x-shellpuppet-csrf'))) {
      this.auditDashboardRefusal(req, 'proof');
      json(res, 403, { error: 'Forbidden.' });
      return;
    }
    this.lastActivity = Date.now();
    const catalogue = this.launchProfiles;
    json(res, 200, {
      profiles: await Promise.all(catalogue.profiles.map(profile => this.profileDescription(profile))),
      problems: [...catalogue.problems],
    });
  }

  /** The desktop picker is available only to an authenticated any-folder profile. */
  private async handleDashboardFolderPicker(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const presented = this.dashboardCookiePresented(req.headers.cookie);
    if (this.dashboardCookieToken(req.headers.cookie) === null) {
      if (presented) this.auditDashboardRefusal(req, 'unauthenticated');
      json(res, 401, { error: 'Unauthorised: a valid client token is required.' });
      return;
    }
    if (!this.isSameOriginMutation(req)) {
      this.auditDashboardRefusal(req, this.mutationRefusalReason(req));
      json(res, 403, { error: 'Forbidden.' });
      return;
    }
    if (!this.tokens.acceptsDashboardProof(headerOne(req, 'x-shellpuppet-csrf'))) {
      this.auditDashboardRefusal(req, 'proof');
      json(res, 403, { error: 'Forbidden.' });
      return;
    }
    if ((headerOne(req, 'content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      json(res, 415, { error: 'The picker body must be JSON (application/json).' });
      return;
    }
    let body: JsonBody;
    try { body = await readBody(req); }
    catch { json(res, 400, { error: 'Invalid picker body.' }); return; }
    if (this.stopping) { json(res, 503, { error: 'The daemon is stopping.' }); return; }
    if (Object.keys(body).length !== 1 || typeof body['profile'] !== 'string' ||
        !this.launchProfiles.profiles.some((profile) => profile.name === body['profile'] && profile.anyFolder)) {
      json(res, 400, { error: 'This profile does not allow a folder picker.' });
      return;
    }
    // Stop sets `stopping` synchronously. There is no await between this
    // check, installing the controller and creating the runner.
    if (this.stopping) { json(res, 503, { error: 'The daemon is stopping.' }); return; }
    if (this.folderPickerBusy) {
      json(res, 409, { error: 'A folder picker is already open.' });
      return;
    }
    const pickerProfile = this.launchProfiles.profiles.find(profile => profile.name === body['profile']);
    this.folderPickerBusy = true;
    const controller = new AbortController();
    this.folderPickerAbort = controller;
    let finishPicker: (() => void) | undefined;
    this.folderPickerDone = new Promise<void>((resolve) => { finishPicker = resolve; });
    let rejectAbort: ((reason: unknown) => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
    const onAbort = (): void => {
      rejectAbort?.(controller.signal.reason instanceof Error
        ? controller.signal.reason : new FolderPickerFailureError('The folder picker was cancelled.'));
    };
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new FolderPickerTimeoutError('The folder picker timed out.')),
      this.options.folderPickerTimeoutMs ?? FOLDER_PICKER_TIMEOUT_MS);
    let run: Promise<string | null>;
    try { run = (this.options.folderPicker ?? chooseFolder)(controller.signal); }
    catch (error) { run = Promise.reject(error instanceof Error ? error : new FolderPickerFailureError('The folder picker failed.')); }
    const finish = (): void => {
      if (this.folderPickerAbort === controller) {
        this.folderPickerBusy = false;
        this.folderPickerAbort = null;
        this.folderPickerDone = null;
      }
      finishPicker?.();
    };
    void run.then(finish, finish);
    try {
      const selected = await Promise.race([run, aborted]);
      if (controller.signal.aborted) throw controller.signal.reason;
      if (selected === null || selected === '') { res.writeHead(204); res.end(); return; }
      if (!isDeepStrictEqual(pickerProfile, this.launchProfiles.profiles.find(profile => profile.name === body['profile']))) {
        json(res, 409, { error: 'The profile changed while choosing a folder. Choose the folder again.' });
        return;
      }
      json(res, 200, { path: selected });
    } catch (error) {
      const failure: unknown = controller.signal.aborted && controller.signal.reason instanceof Error ? controller.signal.reason : error;
      if (failure instanceof FolderPickerTimeoutError) json(res, 504, { error: failure.message });
      else if (failure instanceof FolderPickerUnavailableError) json(res, 503, { error: failure.message });
      else if (failure instanceof FolderPickerFailureError) json(res, 502, { error: failure.message });
      else json(res, 502, { error: 'The folder picker failed.' });
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * The directory a launch starts in: the selected folder's configured path,
   * the profile's fixed path, or the user's home. Relative paths are taken
   * from the user's home, as a direct `POST /sessions` does. The path is a
   * spawn `cwd`, never a command-line fragment.
   */
  private resolveLaunchCwd(
    profile: LaunchProfile,
    folder: LaunchFolder | undefined,
  ): { cwd: string } | { error: string } {
    const configured = folder?.path ?? profile.cwd;
    const cwd = configured === undefined ? os.homedir() : path.resolve(os.homedir(), configured);
    try {
      if (!fs.statSync(cwd).isDirectory()) return { error: `Working directory is not a directory: ${cwd}` };
    } catch {
      return { error: `Working directory does not exist: ${cwd}` };
    }
    return { cwd };
  }

  /** Accepted launch times inside the last sixty seconds, oldest first. */
  private pruneLaunchTimes(now: number): void {
    while (this.launchTimes.length > 0 && (this.launchTimes[0] ?? now) <= now - 60_000) {
      this.launchTimes.shift();
    }
  }

  /**
   * `POST /dashboard/launch`: one configured profile, and nothing else. The
   * body names a profile and, when that profile asks, a folder. Only profiles
   * configured for any folder may receive a path. The page cannot supply a
   * command, arguments or an environment value.
   */
  private async handleDashboardLaunch(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const presented = this.dashboardCookiePresented(req.headers.cookie);
    const cookie = this.dashboardCookieToken(req.headers.cookie);
    if (cookie === null) {
      if (presented) this.auditDashboardRefusal(req, 'unauthenticated');
      json(res, 401, { error: 'Unauthorised: a valid client token is required.' });
      return;
    }
    if (!this.isSameOriginMutation(req)) {
      this.auditDashboardRefusal(req, this.mutationRefusalReason(req));
      json(res, 403, { error: 'Forbidden.' });
      return;
    }
    // Only `application/json`, with optional parameters such as `charset`.
    // A missing header and `application/jsonp` are both refused: the launch
    // body is JSON and nothing else.
    const mediaType = (headerOne(req, 'content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (mediaType !== 'application/json') {
      this.auditDashboardRefusal(req, 'content-type');
      json(res, 415, { error: 'The launch body must be JSON (application/json).' });
      return;
    }
    const documentProof = headerOne(req, 'x-shellpuppet-csrf');
    if (!this.tokens.acceptsDashboardProof(documentProof)) {
      this.auditDashboardRefusal(req, 'proof');
      json(res, 403, { error: 'Forbidden.' });
      return;
    }

    await this.launchProfile(req, res, { documentProof });
  }

  private async launchProfile(req: http.IncomingMessage, res: http.ServerResponse,
    { launcher, documentProof }: { launcher?: { id: string; name: string }; documentProof?: string }): Promise<void> {
    let body: JsonBody;
    try {
      body = await readBody(req);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        this.auditDashboardRefusal(req, 'body-size', launcher?.name);
        json(res, 413, { error: error.message });
        return;
      }
      if (error instanceof Error && error.message.startsWith('Request body')) {
        this.auditDashboardRefusal(req, 'body', launcher?.name);
        json(res, 400, { error: error.message });
        return;
      }
      throw error;
    }
    const profileName = asString(body['profile']);
    if (profileName === undefined || profileName === '') {
      json(res, 400, { error: 'profile (string) is required.' });
      return;
    }
    const allowedKeys = ['profile', 'name', 'folder', 'rootIndex', 'folderPath', 'resumeId', 'parent', 'previousSessionId', 'previousInstanceId'];
    if (documentProof !== undefined) allowedKeys.push('window');
    for (const key of Object.keys(body)) {
      if (!allowedKeys.includes(key)) {
        this.auditDashboardRefusal(req, 'body', launcher?.name);
        json(res, 400, {
          error:
            `The launch body may name only ${allowedKeys.join(', ')}: "${key}" is not accepted. ` +
            'A command, arguments and environment value come from the profile.',
        });
        return;
      }
    }
    const requestedWindow = body['window'];
    const previousSessionId = asString(body['previousSessionId']);
    const previousInstanceId = asString(body['previousInstanceId']);
    if ((body['previousSessionId'] !== undefined || body['previousInstanceId'] !== undefined) &&
        (!previousSessionId || !/^s[0-9]+$/.test(previousSessionId) || !isRestartInstanceId(previousInstanceId))) {
      json(res, 400, { error: 'Supply a previous session id and instance together.' });
      return;
    }
    const launchingWindow = requestedWindow === undefined || documentProof === undefined ? undefined
      : this.dashboardWindows().find(window => window.pair === requestedWindow &&
        tokensEqual(window.socket.protocol, `sp-csrf.${documentProof}`));
    if (requestedWindow !== undefined && launchingWindow === undefined) {
      json(res, 409, { error: 'The launching dashboard window has closed.' });
      return;
    }
    const profileIndex = this.launchProfiles.profiles.findIndex((entry) => entry.name === profileName);
    const profile = this.launchProfiles.profiles[profileIndex];
    if (profile === undefined) {
      json(res, 400, { error: `No such launch profile: ${profileName}` });
      return;
    }
    const resumeId = body['resumeId'];
    if (resumeId !== undefined && (!profile.resume || !validResumeId(resumeId))) {
      json(res, 400, { error: 'Resume requires a profile with resume arguments and a valid resume id.' });
      return;
    }
    const args = [...profile.args];
    if (typeof resumeId === 'string') args.push(...profile.resume!.map(arg => arg === '{id}' ? resumeId : arg));
    const caller = this.resolveCallerIdentity(req);
    if (caller.presented && caller.session === undefined) {
      json(res, 403, { error: START_PARENT_REFUSAL });
      return;
    }
    const requestedName = body['name'] === undefined ? profile.name : body['name'];
    if (typeof requestedName !== 'string' || !NAME_PATTERN.test(requestedName) ||
      (body['name'] !== undefined && (/^s[0-9]+$/.test(requestedName) || this.isReservedClaimName(requestedName)))) {
      json(res, 400, { error: 'Name must be 1 to 40 letters, digits, dots, underscores or hyphens, and must not be reserved.' });
      return;
    }

    const folderName = body['folder'];
    const rootIndex = body['rootIndex'];
    const freePath = body['folderPath'];
    let folder: LaunchFolder | undefined;
    let rootCwd: string | undefined;
    let freeCwd: string | undefined;
    if (profile.askCwd) {
      if (freePath !== undefined) {
        if (!profile.anyFolder || folderName !== undefined || rootIndex !== undefined) {
          this.auditDashboardRefusal(req, 'body', launcher?.name);
          json(res, 400, { error: 'This profile does not accept that folder path.' });
          return;
        }
        const choice = resolveAnyFolder(freePath);
        if ('error' in choice) {
          this.auditDashboardRefusal(req, 'body', launcher?.name);
          json(res, 400, { error: choice.error });
          return;
        }
        freeCwd = choice.cwd;
      } else {
        if (folderName === undefined) {
          const field = profile.anyFolder ? 'folderPath' : 'folder';
          const error = profile.anyFolder && profile.folderRoots.length > 0
            ? `Supply folderPath or folder with rootIndex for profile "${profileName}".`
            : `${field} (string) is required for profile "${profileName}".`;
          json(res, 400, { error });
          return;
        }
        if (typeof folderName !== 'string') {
          json(res, 400, { error: 'folder must be a string.' });
          return;
        }
        if (rootIndex !== undefined) {
          const choice = await resolveRootFolder(profile.folderRoots.map((root) => path.resolve(os.homedir(), root)), rootIndex, folderName);
          if ('error' in choice) {
            this.auditDashboardRefusal(req, 'body', launcher?.name);
            json(res, 400, { error: choice.error });
            return;
          }
          rootCwd = choice.cwd;
        } else {
          folder = profile.folders.find((entry) => entry.name === folderName);
          if (folder === undefined) {
            this.auditDashboardRefusal(req, 'body', launcher?.name);
            json(res, 400, { error: `No such folder for profile "${profileName}": ${folderName}` });
            return;
          }
        }
      }
    } else if (folderName !== undefined || rootIndex !== undefined || freePath !== undefined) {
      this.auditDashboardRefusal(req, 'body', launcher?.name);
      json(res, 400, {
        error: `Profile "${profileName}" uses a fixed working directory and does not accept a folder.`,
      });
      return;
    }

    const resolved = freeCwd !== undefined ? { cwd: freeCwd } : rootCwd === undefined ? this.resolveLaunchCwd(profile, folder) : { cwd: rootCwd };
    if ('error' in resolved) {
      this.auditDashboardRefusal(req, 'body', launcher?.name);
      json(res, 400, { error: resolved.error });
      return;
    }

    // Global policy runs first, then the profile's own deny and allow lists.
    // Both see the real command line, before any Windows shell wrap.
    const policy = this.compiledPolicy;
    const globalDecision = evaluateCommand(policy, profile.command, args);
    if (!globalDecision.allowed) {
      this.auditDashboardRefusal(req, 'policy', launcher?.name);
      json(res, 403, { error: globalDecision.reason ?? 'Command refused by policy.' });
      return;
    }
    if (profile.policy !== undefined) {
      const ownDecision = evaluateCommand(
        compileProfilePolicy(profile.policy, profile.configIndex ?? profileIndex),
        profile.command,
        args,
      );
      if (!ownDecision.allowed) {
        this.auditDashboardRefusal(req, 'policy', launcher?.name);
        json(res, 403, { error: ownDecision.reason ?? 'Command refused by policy.' });
        return;
      }
    }

    // Resolve the command to the file that will run before anything starts.
    // Policy and the page keep the written command; the spawn gets the
    // absolute path, so the folder's contents cannot choose the program.
    const resolvedCommand = resolveLaunchCommand(profile.command, resolved.cwd);
    if ('error' in resolvedCommand) {
      this.auditDashboardRefusal(req, 'command', launcher?.name);
      json(res, 400, {
        error: `Profile "${profile.name}" cannot be started: ${resolvedCommand.error}`,
      });
      return;
    }

    const { env, copied } = copyDaemonEnv(profile.envFromDaemon, this.daemonEnv, undefined, this.omitInheritedNoColor);
    if (profile.mailboxChannel) {
      const problem = mailboxChannelProblem(profile.mailboxChannel, args, profile.mailboxChannelIndex, profile.shell);
      if (problem) { json(res, 400, { error: problem }); return; }
      env['SHELLPUPPET_MAILBOX_CHANNEL'] = '1';
    }
    const envNames = Object.keys(env);
    const folderLabel = freeCwd !== undefined ? freeCwd : folder?.name ?? (rootCwd !== undefined ? folderName : undefined);
    const profileOptions = {
      command: resolvedCommand.file,
      args,
      cwd: resolved.cwd,
      ...(profile.shell !== undefined ? { shell: profile.shell } : {}),
      ...(profile.agent !== undefined ? { agent: profile.agent } : {}),
      ...(profile.readyText !== undefined ? { readyText: profile.readyText } : {}),
      ...(profile.readyQuiet !== undefined ? { readyQuiet: profile.readyQuiet } : {}),
      // An explicit launcher name becomes the label. A configured profile
      // label remains the default when the launch request omits a name.
      label: body['name'] === undefined
        ? (profile.label !== undefined ? expandProfileText(profile.label, profile.name, folderLabel) : profile.name)
        : requestedName,
      labelExplicit: body['name'] !== undefined,
      launchProfile: { profile: profile.name, folder: resolved.cwd,
        folderChoice: freeCwd !== undefined ? { folderPath: freeCwd } : typeof folderName === 'string'
          ? { folder: folderName, ...(typeof rootIndex === 'number' ? { rootIndex } : {}) } : {},
        ...(typeof resumeId === 'string' ? { resumeId } : {}) },
      role: launcher !== undefined || caller.session === undefined ? (profile.role ?? ('delegate' as const)) : ('delegate' as const),

      ...(profile.purpose !== undefined
        ? { purpose: expandProfileText(profile.purpose, profile.name, folderLabel) }
        : {}),
      ...(envNames.length > 0 ? { env } : {}),
      // The audit actor, not a caller-declared identity: the dashboard page
      // has no client environment and no other way to name itself.
      startedBy: launcher?.name ?? 'dashboard',
    };

    // Keep the path check adjacent to spawn. A local writer can still replace
    // a directory after this check, as the security model records.
    if (rootCwd !== undefined) {
      const latest = await resolveRootFolder(profile.folderRoots.map((root) => path.resolve(os.homedir(), root)), rootIndex, folderName);
      if ('error' in latest || latest.cwd !== rootCwd) {
        this.auditDashboardRefusal(req, 'body', launcher?.name);
        json(res, 400, { error: 'Folder is no longer available from this root.' });
        return;
      }
    }
    if (freeCwd !== undefined) {
      const latest = resolveAnyFolder(freePath);
      if ('error' in latest || latest.cwd !== freeCwd) {
        this.auditDashboardRefusal(req, 'body', launcher?.name);
        json(res, 400, { error: 'The chosen folder is no longer available.' });
        return;
      }
    }

    if (!this.sessionIds?.ready && !(await this.recoverSessionIds(res))) return;
    if (this.stopping) { json(res, 503, { error: 'The daemon is stopping.' }); return; }
    if (launcher) {
      const current = this.grantedLauncher(req, res, true);
      if (!current) return;
      if (current.id !== launcher.id) { json(res, 403, { error: 'Session launch permission required.' }); return; }
    }
    if (!isDeepStrictEqual(profile, this.launchProfiles.profiles.find(entry => entry.name === profileName))) {
      json(res, 409, { error: 'Configuration changed while preparing the launch. Try again.' });
      return;
    }
    if (policy !== this.compiledPolicy) {
      const decision = evaluateCommand(this.compiledPolicy, profile.command, args);
      if (!decision.allowed) {
        this.auditDashboardRefusal(req, 'policy', launcher?.name);
        json(res, 403, { error: decision.reason ?? 'Command refused by policy.' });
        return;
      }
    }
    const now = this.now();
    this.pruneLaunchTimes(now);
    if (this.launchTimes.length + this.pendingProfileStarts.size >= this.launchesPerMinute) {
      this.auditDashboardRefusal(req, 'rate', launcher?.name);
      json(res, 429, {
        error:
          `Dashboard launch rate reached (${String(this.launchesPerMinute)} in 60 seconds). Wait before starting another profile.`,
      });
      return;
    }

    const live = this.manager.liveCount();
    if (this.compiledPolicy.maxSessions === undefined) {
      if (live >= 32) {
        this.auditDashboardRefusal(req, 'limit', launcher?.name);
        json(res, 403, {
          error:
            'Session limit reached (32 live sessions). Kill a session or set policy.maxSessions.',
        });
        return;
      }
    } else {
      const capacity = checkSessionCapacity(this.compiledPolicy, live);
      if (!capacity.allowed) {
        this.auditDashboardRefusal(req, 'limit', launcher?.name);
        json(res, 403, { error: capacity.reason ?? 'Session limit reached.' });
        return;
      }
    }

    const link = this.resolveStartParent(req, res, body['parent'], profileOptions.role,
      documentProof !== undefined ? 'dashboard' : 'agent');
    if (!link) return;
    const options = { ...profileOptions, ...link };
    let session: Session;
    let recoveredLayout = false;
    try {
      session = (this.options.dashboardSessionFactory ?? ((value) => this.manager.create(value)))(options);
    } catch (error) {
      if (this.refuseStartForHomeError(res, error)) return;
      if (error instanceof IdUnavailableError) throw error;
      if (error instanceof PolicyViolationError) {
        this.auditDashboardRefusal(req, 'policy', launcher?.name);
        json(res, 403, { error: error.message });
        return;
      }
      if (error instanceof CommandNotFoundError) {
        json(res, 400, { error: error.message });
        return;
      }
      if (error instanceof WindowsWithoutConPTYError) {
        json(res, 400, { error: error.message });
        return;
      }
      this.logger.error('dashboard session start failed', {
        error: error instanceof Error ? (error.stack ?? String(error)) : String(error),
      });
      if (error instanceof NativePtyUnavailableError) {
        json(res, 500, { error: error.message });
        return;
      }
      json(res, 500, { error: `Failed to start session: ${String(error)}` });
      return;
    }
    // Reserve before yielding. Only a confirmed program starts its rolling minute.
    const mailboxName = this.reserveMailboxName(session, requestedName);
    const reserved = session;
    this.pendingProfileStarts.add(reserved);
    const releaseReservation = (): void => { this.pendingProfileStarts.delete(reserved); mailboxName.release(); };
    try {
      const started = await this.programStarted(session, options, res, 'dashboard session start failed', mailboxName, releaseReservation, (final, mayMatch) => {
        const window = launchingWindow && this.dashboardWindowIds.has(launchingWindow.socket) ? launchingWindow.id : undefined;
        recoveredLayout = this.assignDashboardSession(final, window,
          previousSessionId && previousInstanceId ? { id: previousSessionId, instance: previousInstanceId } : undefined, mayMatch);
      });
      if (started === null) return;
      session = started;
      this.launchTimes.push(this.now());
    } finally {
      releaseReservation();
    }
    // A launch is an API call: the idle timer counts from it, so a session
    // that has just started is not reaped sooner than `idleMinutes` allows.
    this.lastActivity = Date.now();

    session.onExit(() => {
      this.geometryController.delete(session.id);
      this.dashboardGeometryOwner.delete(session.id);
      this.dashboardCredentialOwner.delete(session.id);
      this.dashboardTransferable.delete(session.id);
      this.updateFeedSession(session.id);
    });
    session.onReady(() => this.updateFeedSession(session.id));

    // The profile name and the written command line, the file that was
    // actually resolved and started, and copied variable names or "all".
    // Never a value.
    this.audit.record(options.startedBy, 'start', session.id, {
      startedBy: options.startedBy, ...(launcher ? { launcherId: launcher.id } : {}),
      profile: profile.name,
      command: profile.command,
      args,
      resolvedCommand: resolvedCommand.file,
      agent: session.agent,
      ...(profile.envFromDaemon === 'all'
        ? { envFromDaemon: 'all' }
        : copied.length > 0 ? { envFromDaemon: copied } : {}),
      ...(folderLabel !== undefined ? { folder: folderLabel } : {}),
      ...(rootCwd !== undefined ? { rootIndex } : {}),
      ...(freeCwd !== undefined ? { folderPath: freeCwd } : {}),
      ...(session.label !== '' ? { label: session.label } : {}),
    });

    // No viewer window and no viewer grant: the dashboard page is the
    // window, and it acts on the profile's `open` value.
    json(res, 200, {
      id: session.id,
      open: recoveredLayout ? 'grid' : profile.open,
      profile: profile.name,
      ...(profile.envFromDaemon === 'all'
        ? { envFromDaemon: 'all' }
        : copied.length > 0 ? { envFromDaemon: [...copied] } : {}),
    });
  }

  /**
   * `DELETE /sessions/<id>` for the dashboard cookie. Origin, Fetch Metadata
   * and the document proof are the same checks as launch. One call kills the
   * session and audits actor `dashboard`. A client token never reaches here.
   */
  private async handleDashboardKill(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    id: string,
  ): Promise<void> {
    const presented = this.dashboardCookiePresented(req.headers.cookie);
    const cookie = this.dashboardCookieToken(req.headers.cookie);
    if (cookie === null) {
      if (presented) this.auditDashboardRefusal(req, 'unauthenticated');
      json(res, 401, { error: 'Unauthorised: a valid client token is required.' });
      return;
    }
    if (!this.isSameOriginMutation(req)) {
      this.auditDashboardRefusal(req, this.mutationRefusalReason(req));
      json(res, 403, { error: 'Forbidden.' });
      return;
    }
    if (!this.tokens.acceptsDashboardProof(headerOne(req, 'x-shellpuppet-csrf'))) {
      this.auditDashboardRefusal(req, 'proof');
      json(res, 403, { error: 'Forbidden.' });
      return;
    }
    // Drain the body so a keep-alive connection is not left holding it. The
    // kill takes nothing from the body: a command there cannot change it.
    try {
      await readBody(req);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        this.auditDashboardRefusal(req, 'body-size');
        json(res, 413, { error: error.message });
        return;
      }
      if (error instanceof Error && error.message.startsWith('Request body')) {
        this.auditDashboardRefusal(req, 'body');
        json(res, 400, { error: error.message });
        return;
      }
      throw error;
    }
    if (this.manager.get(id) === undefined) {
      json(res, 404, { error: this.missingSession(id) });
      return;
    }
    this.lastActivity = Date.now();
    this.audit.record('dashboard', 'kill', id);
    await this.killSession(id);
    json(res, 200, { ok: true, killed: id });
  }

  private async handleDashboardRename(
    req: http.IncomingMessage, res: http.ServerResponse, id: string,
  ): Promise<void> {
    const presented = this.dashboardCookiePresented(req.headers.cookie);
    if (this.dashboardCookieToken(req.headers.cookie) === null) {
      if (presented) this.auditDashboardRefusal(req, 'unauthenticated');
      json(res, 401, { error: 'A dashboard credential is required.' });
      return;
    }
    if (!this.isSameOriginMutation(req)) {
      this.auditDashboardRefusal(req, this.mutationRefusalReason(req));
      json(res, 403, { error: 'Forbidden.' });
      return;
    }
    if (!this.tokens.acceptsDashboardProof(headerOne(req, 'x-shellpuppet-csrf'))) {
      this.auditDashboardRefusal(req, 'proof');
      json(res, 403, { error: 'Forbidden.' });
      return;
    }
    if ((headerOne(req, 'content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      json(res, 415, { error: 'The rename body must be JSON.' });
      return;
    }
    let body: JsonBody;
    try { body = await readBody(req); }
    catch (error) {
      if (error instanceof RequestBodyTooLargeError) { json(res, 413, { error: error.message }); return; }
      if (error instanceof Error && error.message.startsWith('Request body')) {
        json(res, 400, { error: error.message }); return;
      }
      throw error;
    }
    if (Object.keys(body).some((key) => key !== 'name') || typeof body['name'] !== 'string' ||
      !NAME_PATTERN.test(body['name']) || /^s[0-9]+$/.test(body['name'])) {
      json(res, 400, { error: 'Name must be 1 to 40 letters, digits, dots, underscores or hyphens, and must not be reserved.' });
      return;
    }
    const session = this.manager.get(id);
    if (session === undefined) { json(res, 404, { error: this.missingSession(id) }); return; }
    if (session.exited) { json(res, 409, { error: `Session ${id} has ended and cannot be renamed.` }); return; }
    const previous = this.mailbox.participant(id)?.name;
    if (previous === undefined) { json(res, 409, { error: 'The session has ended.' }); return; }
    try {
      this.mailbox.rename(id, body['name']);
    } catch (error) {
      if (error instanceof MailboxError) {
        json(res, error.code === 'duplicate-name' ? 409 : 400, { error: error.message });
        return;
      }
      throw error;
    }
    const oldLabel = session.label;
    session.label = body['name'];
    session.labelExplicit = true;
    this.autoSuffixedSessionNames.delete(session);
    this.audit.record('dashboard', 'rename', id, { oldName: previous, newName: body['name'], oldLabel });
    this.updateFeedSession(id);
    this.publishDashboardWindows();
    json(res, 200, { id, name: body['name'], label: session.label });
  }

  /**
   * Authenticate a dashboard upgrade and select the offered protocol that proved it.
   */
  private dashboardUpgradeCredential(
    req: http.IncomingMessage,
  ): DashboardSocketCredential | { code: number; reason: string; audit: string } {
    const token = this.dashboardCookieToken(req.headers.cookie);
    if (token === null) {
      return { code: 401, reason: 'Unauthorized', audit: 'unauthenticated' };
    }
    if (!this.originMatchesRequest(req)) {
      return { code: 403, reason: 'Forbidden', audit: 'origin' };
    }
    // Chromium's WebSocket handshake omits both Fetch Metadata headers. The
    // exact Origin and document proof above still bind it to this page. When
    // either header is present, require the complete same-origin pair.
    const site = headerOne(req, 'sec-fetch-site');
    const mode = headerOne(req, 'sec-fetch-mode');
    if (!((site === 'same-origin' && mode === 'websocket') ||
      (site === undefined && mode === undefined))) {
      return { code: 403, reason: 'Forbidden', audit: 'fetch-site' };
    }
    const protocol = offeredProtocols(req).find(offer =>
      this.tokens.acceptsDashboardProof(dashboardProofFromProtocol(offer)));
    if (protocol === undefined) return { code: 403, reason: 'Forbidden', audit: 'proof' };
    return { kind: 'dashboard', readOnly: false, dashboardToken: token, protocol };
  }

  /**
   * Who may open `/sessions/<id>/stream`, or why not.
   *
   * A client token and a viewer cookie for this session keep the check they
   * already have: a missing Origin is allowed, and a foreign one is refused.
   * The dashboard cookie is a third way in, and only with the events
   * upgrade's rules: a live `sp-csrf` subprotocol, a matching Origin, and
   * same-origin Fetch Metadata. A header is not the proof. A viewer cookie,
   * including a read-only one, is never treated as the dashboard credential.
   * When both are present and the dashboard checks pass, the dashboard cookie is the
   * one that opens the socket, so a read-only viewer cookie in the same jar
   * does not mask it. When the dashboard checks fail, a viewer cookie for this
   * session still opens the socket on its own rules.
   */
  private sessionStreamDecision(
    req: http.IncomingMessage,
    url: URL,
    sessionId: string,
  ):
    | { ok: true; credential: SessionStreamCredential; frozen?: { bytes: string; cols: number; rows: number } }
    | { ok: false; code: number; reason: string; audit: string | null } {
    const client = this.tokens.verify(url.searchParams.get('token'));
    if (client?.kind === 'client') {
      if (!this.originAllowed(req.headers.origin)) {
        return { ok: false, code: 403, reason: 'Forbidden', audit: null };
      }
      return { ok: true, credential: { kind: 'client', readOnly: false } };
    }

    const dashboard = this.dashboardUpgradeCredential(req);
    if ('kind' in dashboard) {
      return { ok: true, credential: dashboard };
    }

    const viewer = cookieValues(req.headers.cookie, VIEWER_COOKIE)
      .map((value) => ({ value, credential: this.tokens.verifyStreamToken(value) }))
      .find((found) => found.credential?.kind === 'viewer' && found.credential.sessionId === sessionId);
    if (viewer?.credential?.kind === 'viewer') {
      if (!this.originAllowed(req.headers.origin)) {
        return { ok: false, code: 403, reason: 'Forbidden', audit: null };
      }
      const frozen = [...this.captureSnapshots.values()]
        .find((snapshot) => snapshot.streamToken === viewer.value);
      return {
        ok: true,
        credential: { kind: 'viewer', readOnly: viewer.credential.readOnly },
        ...(frozen === undefined ? {} : { frozen }),
      };
    }

    // The dashboard cookie was offered and did not authenticate. Say why,
    // including a planted value. A stream with no dashboard cookie and no
    // other credential is the ordinary 401, and it is not a dashboard refusal.
    if (this.dashboardCookiePresented(req.headers.cookie)) {
      return { ok: false, code: dashboard.code, reason: dashboard.reason, audit: dashboard.audit };
    }
    return { ok: false, code: 401, reason: 'Unauthorized', audit: null };
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    res.setHeader('Referrer-Policy', 'no-referrer');
    // DNS-rebinding defence (design §4.2): a browser on any website can make
    // requests reach a loopback port; the Host header gives the rebind away.
    if (!this.hostAllowed(req.headers.host)) {
      if (pathOnly(req.url).startsWith('/dashboard')) this.auditDashboardRefusal(req, 'host');
      json(res, 403, { error: 'Forbidden: unexpected Host header.' });
      return;
    }

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${String(this.portValue ?? 0)}`);
    if (req.method === 'POST' && ['/sessions', '/launcher/launch', '/dashboard/launch'].some(path => url.pathname === '/v1/supervised' + path)) {
      url.pathname = url.pathname.slice('/v1/supervised'.length);
    }
    const segments = url.pathname.split('/').filter((s) => s !== '');

    if (req.method === 'GET' && url.pathname === '/client-proof') {
      const nonce = url.searchParams.get('nonce');
      if (!validClientNonce(nonce) || [...url.searchParams.keys()].some(key => key !== 'nonce')) {
        json(res, 400, { error: 'Invalid client proof request.' });
        return;
      }
      const digest = clientProof(this.tokens.token, nonce, this.portValue!, this.instanceId).toString('hex');
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '64', 'cache-control': 'no-store' });
      res.end(digest);
      return;
    }

    // Unauthenticated by design (§4.1): clients must be able to poll before
    // the token file settles. The instance id is an identity, not a secret.
    if (req.method === 'GET' && url.pathname === '/health') {
      const nonce = url.searchParams.get('nonce');
      json(res, 200, { ok: true, version: this.version, pid: process.pid, instanceId: this.instanceId, inputSubmitMode: 1,
        ...(validClientNonce(nonce) ? { proof: clientProof(this.tokens.token, nonce, this.portValue!, this.instanceId).toString('hex') } : {}) });
      return;
    }

    // The viewer page itself is served without auth, and must stay that way:
    // refusing it would tell an unauthenticated caller which session ids
    // exist. The page holds no secrets either.
    //
    // What DOES happen here is the one-use exchange (§4.1): a `vt` in the
    // query is redeemed, once, for a stream credential delivered as an
    // HttpOnly cookie. After this the URL is inert, the page's own scripts
    // never see a credential and the browser attaches the cookie to the
    // WebSocket upgrade by itself. An absent, stale or already-redeemed grant
    // is NOT an error here: the page loads and then reports that it could not
    // connect, which keeps this route's silence about session ids intact.
    if (req.method === 'GET' && segments[0] === 'view') {
      const html = fs.readFileSync(viewerHtmlPath, 'utf8');
      const headers: Record<string, string | string[]> = {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        // `style-src 'unsafe-inline'` is required: xterm.js sizes
        // rows, the cursor and its character-measurement element with inline
        // styles, and a real browser reported ten CSP violations per load
        // without it. Scripts stay restricted to local files and the guard.
        'content-security-policy': pageCsp(html),
      };
      const redeemed = this.tokens.redeemViewerGrant(url.searchParams.get('vt'));
      if (redeemed !== null) {
        const frozen = this.captureSnapshots.get(url.searchParams.get('vt') ?? '');
        if (frozen !== undefined) frozen.streamToken = redeemed.streamToken;
        headers['set-cookie'] = viewerCookie(redeemed.sessionId, redeemed.streamToken);
        this.audit.record('viewer', 'grant-redeem', redeemed.sessionId, {
          readOnly: redeemed.readOnly,
        });
        // The grant says which session this is for; `s=` is only how the page
        // learns it. A link whose `s=` had been edited would otherwise spend
        // its grant on a page that then asks for the wrong stream.
        if (url.searchParams.get('s') !== redeemed.sessionId) {
          headers['location'] = `/view?s=${encodeURIComponent(redeemed.sessionId)}${passiveDrive(url) ? '&drive=0' : ''}`;
          res.writeHead(302, headers);
          res.end();
          return;
        }
      }
      res.writeHead(200, headers);
      res.end(html);
      return;
    }

    // Browsers request this unprompted, before any <link rel="icon"> is parsed,
    // and a Chrome --app window asks for it when it builds the taskbar
    // button. Serving the real mark here is what stops that button falling
    // back to the generic globe.
    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      const body = fs.readFileSync(STATIC_ASSETS['/viewer/icon-32.png']!.file);
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(body);
      return;
    }
    if (req.method === 'GET') {
      const asset = STATIC_ASSETS[url.pathname];
      if (asset !== undefined) {
        const body = fs.readFileSync(asset.file);
        res.writeHead(200, {
          // charset belongs on text only: `image/png; charset=utf-8` is
          // meaningless, and stating an encoding for binary invites a proxy or
          // a browser to treat the bytes as text.
          'content-type': asset.binary === true ? asset.type : `${asset.type}; charset=utf-8`,
          'cache-control': 'no-store',
        });
        res.end(body);
        return;
      }
    }

    // The dashboard page is served without a client token. A live grant is
    // redeemed only on an accepted document navigation. Anything else gets
    // the page with no cookie and no proof, unless Fetch Metadata forbids it.
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/dashboard') {
      this.handleDashboardPage(req, res, url);
      return;
    }

    // The two launch routes are dashboard-cookie routes. They are checked
    // before the client token so a bearer token cannot take the profile list
    // or the launch path as an ordinary API call.
    if (req.method === 'GET' && url.pathname === '/dashboard/profiles') {
      await this.serveDashboardProfiles(req, res);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/dashboard/messages') {
      this.serveDashboardMessages(req, res, url);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/dashboard/messages/unread-age') {
      this.serveDashboardMessages(req, res, url, true);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/dashboard/launch') {
      await this.handleDashboardLaunch(req, res);
      return;
    }
    if (req.method === 'POST' && segments.length === 4 && segments[0] === 'dashboard' && segments[1] === 'sessions' && segments[3] === 'rename') {
      await this.handleDashboardRename(req, res, segments[2] ?? '');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/dashboard/folder-picker') {
      const handler = this.handleDashboardFolderPicker(req, res);
      this.folderPickerHandlers.add(handler);
      try { await handler; }
      finally { this.folderPickerHandlers.delete(handler); }
      return;
    }

    const auth = this.tokens.verify(bearerToken(req.headers.authorization));
    if (auth === null || auth.kind !== 'client') {
      if (req.method === 'GET' && url.pathname === '/dashboard/layout') {
        const cookie = this.dashboardCookieToken(req.headers.cookie);
        if (!cookie || !this.isSameOriginRead(req) || !this.tokens.acceptsDashboardProof(headerOne(req, 'x-shellpuppet-csrf'))) {
          this.audit.record('dashboard', 'refuse', undefined, { path: '/dashboard/layout', reason: 'credential-or-proof' }, undefined, 'dashboard');
          json(res, cookie ? 403 : 401, { error: 'Dashboard credential and document proof required.' });
          return;
        }
        this.lastActivity = Date.now();
        await this.handleDashboardLayout(req, res, url, 'dashboard');
        return;
      }
      // `GET /sessions` is the HTTP read the dashboard cookie may make.
      // `DELETE /sessions/<id>` is the kill: the same origin, Fetch Metadata
      // and document proof as launch. A bearer token, handled above, does
      // not reach this branch, so a client-token kill keeps its own actor.
      if (req.method === 'GET' && segments.length === 1 && segments[0] === 'sessions') {
        this.serveDashboardSessionList(req, res, url);
        return;
      }
      if (req.method === 'DELETE' && segments.length === 2 && segments[0] === 'sessions') {
        await this.handleDashboardKill(req, res, segments[1] ?? '');
        return;
      }
      // Audit a refused preparation once, even when a dashboard cookie
      // was presented. Never take an actor label from an unauthenticated request.
      if (
        this.dashboardCookiePresented(req.headers.cookie) ||
        url.pathname.startsWith('/dashboard')
      ) {
        this.auditDashboardRefusal(req, 'unauthenticated');
      } else if (req.method === 'POST' && url.pathname === '/daemon/prepare-restart') {
        this.auditDashboardRefusal(req, 'unauthenticated', 'client');
      }
      json(res, 401, { error: 'Unauthorised: a valid client token is required.' });
      return;
    }
    this.lastActivity = Date.now();

    // The adapter label remains the audit actor even when a session proves
    // which session it is. It is still a client-supplied label.
    const starting = req.method === 'POST' && ['/sessions', '/launcher/launch'].includes(url.pathname);
    if (starting &&
      req.headers['x-shellpuppet-expected-instance'] !== undefined && req.headers['x-shellpuppet-expected-instance'] !== this.instanceId) {
      // The instance mismatch already refuses the start. A readable parent
      // id tells the caller which earlier session ended.
      const parent = await readBody(req).then(body => body['parent'], () => undefined);
      json(res, 409, { error: this.sessionIds?.earlierRunError(parent) ?? START_PARENT_REFUSAL });
      return;
    }
    const actorHeader = req.headers['x-shellpuppet-actor'];
    const actor =
      (typeof actorHeader === 'string'
        ? // eslint-disable-next-line no-control-regex
          actorHeader.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 64)
        : '') || 'client';
    if (actor.trim().toLowerCase() === 'dashboard' || actor.trim().toLowerCase() === 'viewer' ||
        actor.trim().toLowerCase() === 'daemon') {
      json(res, 400, { error: 'This audit actor name is reserved for an authenticated credential.' });
      return;
    }

    const caller = this.resolveCallerIdentity(req);
    if (caller.presented && caller.session === undefined) {
      this.audit.record(actor, 'refuse', undefined, { reason: 'session identity not recognised' });
      json(res, 403, { error: starting ? START_PARENT_REFUSAL : 'Session identity was not recognised.' });
      return;
    }

    if (caller.session !== undefined) {
      const session = this.manager.get(caller.session);
      const candidates = headerOne(req, 'x-shellpuppet-resume-ids') ?? headerOne(req, 'x-shellpuppet-resume-id');
      if (candidates) session?.observeResumeId(...candidates.split(','));
      const fileResumeId = headerOne(req, 'x-shellpuppet-claude-file-resume-id');
      if (fileResumeId !== undefined && session?.observeClaudeFileResumeId(fileResumeId)) {
        res.setHeader('x-shellpuppet-resume-id-recorded', fileResumeId);
      }
    }
    return this.callerContext.run(caller.session, () =>
      this.handleClientRequest(req, res, url, segments, actor));
  }

  private resolveCallerIdentity(req: http.IncomingMessage): { presented: boolean; session?: string } {
    const id = req.headers['x-shellpuppet-session'];
    const token = req.headers['x-shellpuppet-session-token'];
    return {
      presented: id !== undefined || token !== undefined,
      ...(typeof id === 'string' && typeof token === 'string'
        && this.manager.recognisesCaller(id, token) ? { session: id } : {}),
    };
  }

  private verifiedRestartSnapshot(record: unknown): boolean {
    const state = this.publishedState;
    const snapshot = snapshotSourceId(record);
    if (!state || !snapshot) return false;
    let discovery;
    try { discovery = this.requireHomeOwner(); } catch { return false; }
    if (state.restartCandidates) {
      const resolved = retryRestartSource(this.configPermissions!, state, snapshot, this.logger, () => this.requireHomeOwner());
      if (resolved.restartCandidates) return false;
      // Remember a verified writer even when it rules out the rows just read.
      // A later loss of the source must not revive those older rows.
      delete state.restartCandidates;
      delete state.restartSourcePending;
      Object.assign(state, resolved);
      if (discovery.kind === 'record') {
        try {
          writePrivateRecord(daemonStatePath(this.configPermissions!.homePath), state, () => {
            if (this.requireHomeOwner().kind !== 'record') throw new Error('Discovery changed during recovery.');
          });
        } catch (error) {
          this.logger.warn('Could not update restart evidence in daemon.json.', { code: (error as NodeJS.ErrnoException).code });
        }
      } else {
        void this.keepStatePublished();
      }
    }
    return state.restartFrom === snapshot;
  }

  private savePreviousSessions(): void {
    this.requireHomeOwner();
    const endedAt = new Date(this.now()).toISOString();
    const sessions = this.manager.liveProfileSessions().flatMap(session => {
      // A deferred start has no participant until the program has started and acquired its name.
      const participant = this.mailbox.participant(session.id);
      if (!participant) return [];
      return [{ ...session.launchProfile, sessionId: session.id, name: participant.name === session.id ? null : participant.name,
        agent: session.agent, resumeId: session.resumeId, endedAt }];
    });
    writePrivateRecord(path.join(this.configPermissions!.homePath, 'previous-sessions.json'), { version: 1, outgoingInstanceId: this.instanceId, sessions });
  }

  private saveLauncherClaims(excludeId?: string, next?: SavedClaim, beforePublish?: () => void): void {
    const grants = this.launchProfiles.sessionLaunch ?? [];
    const file = path.join(this.configPermissions!.homePath, 'launcher-claims.json');
    if (!this.claimsRestored) throw new Error('Saved launcher claims could not be restored.');
    if (grants.length || fs.existsSync(file)) {
      let discovery = this.requireHomeOwner();
      const claims = this.mailbox.savedClaims(grants).filter(claim => claim.id !== excludeId);
      if (next) claims.push(next);
      writePrivateRecord(file, claims, retry => {
        // Audit the replacement once, but verify ownership before every rename.
        if (!retry) beforePublish?.();
        discovery = this.requireHomeOwner();
      });
      if (!this.stopping && (discovery.kind === 'missing' || discovery.kind === 'not-a-record')) {
        void this.keepStatePublished();
      }
    }
  }

  private auditReplacement(actor: string, oldClaimId: string, next: SavedClaim): void {
    const failure = 'Could not write the audit record for the claim replacement.';
    if (!this.audit.recordRequired) throw new ClaimAuditError(failure);
    try {
      this.audit.recordRequired(actor, 'msg-replace', next.id, {
        name: next.name, oldClaimId, newClaimId: next.id, member: this.isReservedClaimName(next.name),
      });
    } catch { throw new ClaimAuditError(failure); }
  }

  private presentedClaim(req: http.IncomingMessage): { id?: string; refused?: true } {
    const id = req.headers['x-shellpuppet-claim'];
    const secret = req.headers['x-shellpuppet-claim-secret'];
    if (id === undefined && secret === undefined) return {};
    const marked = req.headers['x-shellpuppet-inside-session'] === '1';
    if (typeof id === 'string' && typeof secret === 'string' &&
        this.mailbox.verifyClaim(id, secret, !marked)) return { id };
    return { refused: true };
  }

  private grantedLauncher(req: http.IncomingMessage, res: http.ServerResponse, starting = false) {
    this.lapseIdleClaims();
    const claim = this.presentedClaim(req);
    if (claim.refused) {
      json(res, 403, { error: starting ? START_PARENT_REFUSAL : 'Session launch permission required.', ...invalidClaim });
      return undefined;
    }
    const session = this.callerContext.getStore();
    if (starting && !session && req.headers['x-shellpuppet-inside-session'] !== undefined) {
      json(res, 403, { error: START_PARENT_REFUSAL });
      return undefined;
    }
    const id = session ?? (req.headers['x-shellpuppet-inside-session'] === '1' ? undefined : claim.id);
    const caller = id === undefined ? undefined : this.mailbox.participant(id);
    if (caller && this.launchProfiles.sessionLaunch?.includes(caller.name)) return caller;
    json(res, 403, { error: 'Session launch permission required.' });
    return undefined;
  }

  private messageAudit(action: string, entry: MailboxEntry, actor = 'daemon'): void {
    this.audit.record(actor, action, entry.from.id, {
      fromId: entry.from.id, fromName: entry.from.name,
      toId: entry.to.id, toName: entry.to.name,
      messageId: entry.id, length: Buffer.byteLength(entry.text, 'utf8'),
    });
  }

  private endMailboxParticipant(id: string): void {
    for (const [name, pendingId] of this.pendingSchedules) if (pendingId === id) this.pendingSchedules.delete(name);
    this.unreadableEpisodes?.delete(id);
    this.nudges.remove(id);
    this.reminderSessions?.get(id)?.mailReminder.unwatch(true);
    this.reminderSessions?.delete(id);
    // Audit before end can trim old tombstones from retained history.
    for (const entry of this.mailbox.log({ participantId: id })) {
      if (!entry.notice && entry.to.id === id && (entry.state === 'waiting' || entry.state === 'nudged')) {
        this.messageAudit('msg-undelivered', entry);
      }
    }
    this.notices.end(id);
    this.clearPromptGraceCheck(id);
    this.promptGeometryGrace.delete(id);
    this.promptStates.delete(id);
    this.waitingReports.delete(id);
    this.stallReports.delete(id);
    this.unsentReports.delete(id);
    const children = this.unlinkChildren(id);
    this.mailbox.end(id);
    this.publishParentChanges(children);
    this.closeParticipantSockets(id);
  }

  private unlinkChildren(former: string): Session[] {
    const children = this.manager.childrenOf(former).filter(child => !this.startingIds.has(child.id));
    for (const child of children) this.unlinkParent(child, former);
    return children;
  }

  private publishParentChanges(children: Session[]): void {
    // A subscriber can read the whole list from the first parent update.
    for (const child of children) this.sessionFeed.updateParent(child.summary());
  }

  private unlinkParent(child: Session, former: string): void {
    const formerKind = child.parentKind;
    child.parent = undefined;
    child.parentKind = undefined;
    child.parentRevision++;
    this.audit.record('daemon', 'parent-ended', child.id, {
      instance: this.instanceId, former, formerKind: formerKind ?? null, parent: null, parentKind: null,
      beforeRevision: child.parentRevision - 1, afterRevision: child.parentRevision, reason: 'parent-ended', outcome: 'lost',
    });
  }

  private closeParticipantSockets(id: string): void {
    this.mailboxFeeds.close(id);
    for (const [ws, participant] of this.eventSockets) {
      if (participant === id) ws.close();
    }
  }

  private lapseIdleClaims(): void {
    // Retiring a claim can publish updates and take another claim past its deadline.
    for (let due = this.mailbox.expiredClaims(); due.length; due = this.mailbox.expiredClaims()) {
      for (const id of due) if (this.mailbox.claimExpired(id)) this.lapseClaim(id);
    }
  }

  private lapseClaim(id: string): void {
    this.claimCount--;
    this.endMailboxParticipant(id);
    this.audit.record('daemon', 'msg-lapse', id);
  }

  private notifyHeldMail(id: string, hold: HeldMail): void {
    this.lapseIdleClaims();
    const child = this.manager.get(id);
    const meta: ParentNoticeMetadata = { kind: 'mail-held', phase: 'first', episode: ++this.serial,
      parentRevision: child?.parentRevision ?? 0 };
    const fields = { instance: this.instanceId, ageMs: hold.ageMs, count: hold.count, holdReason: hold.reason };
    const skip = (reason: string, recipient: string | null = null) =>
      this.notices.auditDisposition(id, { ...meta, ...fields, recipient, outcome: 'skipped', reason });
    if (!child || !this.liveParent(id)) return skip('child-ended');
    if (!hold.oldestSender) return skip('notice-only');

    const body = heldMailNoticeBody({ id, label: child.label || null, cwd: child.cwd, agent: child.agent }, hold);
    const send = (recipient: ParticipantRef, route: 'live-parent' | 'oldest-sender') => {
      try {
        this.mailbox.sendHeldMail(id, recipient, body, { notice: meta, format: heldMailSummary,
          beforeInsert: time => {
            if (this.mailbox.claimExpired(recipient.id, time)) throw new MailboxError('unknown-name', 'The parent claim expired.');
          },
          inserted: (messageId, bytes) => this.notices.auditMessage(messageId, id, { ...meta, ...fields, recipient: recipient.id,
            outcome: 'accepted', reason: route, bytes }),
        });
      } catch (error) {
        if (error instanceof MailboxError && error.code === 'unknown-name' && recipient.kind === 'claim' &&
          this.mailbox.claimExpired(recipient.id)) {
          this.lapseClaim(recipient.id);
          meta.parentRevision = child.parentRevision;
          return false;
        }
        skip(error instanceof MailboxError ? error.code : 'send-failed', recipient.id);
      }
      return true;
    };
    const parent = child.parent && this.liveParent(child.parent);
    if (parent && parent.id !== id && send(parent, 'live-parent')) return;
    if (hold.oldestSender.kind !== 'session') return skip('oldest-sender-is-claim');
    if (hold.oldestSender.id === id) return skip('oldest-sender-is-held-session');
    const sender = this.liveParent(hold.oldestSender.id);
    if (!sender) return skip('oldest-sender-ended');
    send(sender, 'oldest-sender');
  }

  private recordNudgeHold(id: string, reason: string, attempt?: { ids: readonly string[]; acceptedChars: number },
    route?: 'typed' | 'typed-owned'): 'wait' {
    const session = this.manager.get(id);
    if (session) this.observeUnreadable(session, reason, 'mail');
    const timing = session?.mailHoldTiming;
    const ownHold = timing?.reason === reason || timing?.reason === UNCONFIRMED_OWN_LINE ? timing : undefined;
    for (const messageId of this.mailbox.observeNudgeHold(id, reason, route, session?.awaitingInboxIds, ownHold)) {
      this.recordNudgeAudit('nudge-held', id, { reason, messageIds: [messageId], count: 1,
        ...(attempt && { acceptedChars: attempt.ids.includes(messageId) ? attempt.acceptedChars : 0 }) });
    }
    return 'wait';
  }

  private recordNudgeAudit(action: string, id: string, meta: Record<string, unknown>): void {
    this.audit.record('daemon', action, id, meta, undefined, 'daemon');
  }

  private clearUnreadableMail(id: string): void {
    const episode = this.unreadableEpisodes?.get(id);
    if (!episode) return;
    delete episode.mailSince;
    if (episode.scheduleRuns >= 2) return;
    if (episode.serial !== undefined) this.notices.close(episode.serial);
    this.unreadableEpisodes!.delete(id);
  }

  private refreshUnreadable(session: Session): void {
    if (!this.unreadableEpisodes?.has(session.id) || typeof session.nudgeState !== 'function') return;
    const state = session.nudgeState(this.now(), undefined, false, true);
    this.observeUnreadable(session, state.reason ?? 'ready', 'observation');
  }

  private observeUnreadable(session: Session, reason: string | undefined, source: 'schedule' | 'mail' | 'observation'): void {
    const episodes = this.unreadableEpisodes ??= new Map<string, UnreadableEpisode>();
    if (!unreadableInput(reason)) {
      if (source === 'schedule') {
        const old = episodes.get(session.id);
        if (old) old.scheduleRuns = 0;
      }
      if (!['busy', 'draft', 'prompt', 'stalled', 'quiet', 'recent-input', 'batch-limit', 'ready'].includes(reason ?? 'ready')) return;
      const old = episodes.get(session.id);
      if (old?.serial !== undefined) this.notices.close(old.serial);
      episodes.delete(session.id);
      return;
    }
    if (source === 'observation' && !episodes.has(session.id)) return;
    let episode = episodes.get(session.id);
    if (!episode) {
      episode = { reason, scheduleRuns: 0 };
      episodes.set(session.id, episode);
    }
    if (source === 'mail' && !this.mailbox.inbox(session.id, { markRead: false }).some(message => message.state === 'waiting')) {
      this.clearUnreadableMail(session.id);
      return;
    }
    const now = this.options?.monotonicNow?.() ?? performance.now();
    if (!episode.reported) episode.reason = reason;
    if (source === 'schedule') episode.scheduleRuns++;
    else if (source === 'mail') episode.mailSince ??= now;
    if (episode.reported || (episode.scheduleRuns < 2 &&
      (episode.mailSince === undefined || now - episode.mailSince < 15 * 60_000)) || !this.notices) return;
    episode.reported = true;
    const serial = ++this.serial;
    if (!session.parent) {
      this.notices.auditDisposition(session.id, { instance: this.instanceId, episode: serial, kind: 'unreadable',
        phase: 'first', recipient: null, parentRevision: session.parentRevision, originalTime: this.now(),
        ageMs: 0, reason: 'no-live-parent', unreadableReason: episode.reason });
      return;
    }
    episode.serial = serial;
    this.notices.open({ child: session.id, recipient: session.parent, parentRevision: session.parentRevision,
      kind: 'unreadable', serial, since: now, originalTime: this.now(), unreadableReason: episode.reason });
  }

  private hasTypedNudge(id: string): boolean {
    const session = this.manager.get(id);
    return !!session && (session.hasPendingMailOperation || this.mailbox.waitingNudges(id, 'typed-owned').length > 0);
  }

  private remindersEnabled(): boolean {
    const config = this.reload?.state.messaging ?? this.options.messaging;
    return config?.enabled === true && config.announceUnreadAgain !== false;
  }

  private stopReminders(): void {
    for (const session of this.reminderSessions.values()) session.mailReminder.unwatch(true);
    this.reminderSessions.clear();
  }

  /** A separate round after every recipient has had its chance at a first announcement. */
  private remindUnread(): void {
    if (!this.remindersEnabled()) {
      if (this.reminderSessions.size) this.stopReminders();
      return;
    }
    const groups = this.mailbox.unreadReminders();
    for (const [id, session] of this.reminderSessions) {
      if (!groups.has(id)) {
        session.mailReminder.unwatch();
        if (!session.mailReminder.watching) this.reminderSessions.delete(id);
      }
    }
    for (const [id, messages] of groups) {
      const session = this.manager.get(id);
      if (!session) continue;
      this.reminderSessions.set(id, session);
      if (!session.mailReminder.observe(this.monotonic()) || !messages.length) continue;
      const route = this.mailboxFeeds.deliveryMode(id);
      if (route === 'channel-wait' || !this.nudges.canRemind(id, route === 'typed')) continue;
      const batch = this.mailbox.reminderBatch(messages, route);
      const current = () => this.remindersEnabled() && this.manager.get(id) === session && batch.current();
      if (!current()) continue;
      const offered = () => {
        batch.spend();
        this.nudges.chargeReminder(id);
        if (route === 'typed') {
          const reason = this.mailboxFeeds.takeFallback(id);
          if (reason) this.recordNudgeAudit('nudge-channel-fallback', id, { reason });
        }
        this.recordNudgeAudit('nudge-repeated', id, batch.offered());
      };
      if (route === 'channel') {
        if (this.mailboxFeeds.remind(id, batch.line)) offered();
      } else {
        session.mailReminder.offer(batch.line, () => {
          // A different recipient may have used the remaining allowance while this writer waited.
          if (!this.nudges.canRemind(id, true)) return false;
          return this.mailboxFeeds.deliveryMode(id) === 'typed';
        }, current, offered);
      }
    }
  }

  private async deliverChannelNudge(id: string, reserve: () => () => void): Promise<'sent' | 'wait' | 'done'> {
    const waiting = this.mailbox.waitingNudges(id, 'channel');
    if (!waiting.length) return 'done';
    const { ids, line } = buildNudgeBatch(waiting);
    const guard = waiting.some(entry => entry.notice) ? this.mailbox.noticeNudgeGuard(id) : undefined;
    if (guard?.() === false) return this.recordNudgeHold(id, 'notice-changed');
    this.recordNudgeAudit('nudge-channel-pending', id, { messageIds: ids, count: ids.length });
    this.mailbox.assignNudge(ids, 'channel');
    const refund = reserve();
    const outcome = await this.mailboxFeeds.write(id, line, () => {
      if (guard?.() === false) {
        this.recordNudgeAudit('nudge-pending-stale', id, { messageIds: ids, count: ids.length, channel: true });
      }
      // Reads or withdrawals during the offer can settle individual members of a batch.
      const confirmed = this.mailbox.markNudged(ids);
      if (confirmed.length) this.recordNudgeAudit('nudge', id, { messageIds: confirmed, count: confirmed.length, channel: true });
    }, [...ids, ...(guard?.ids ?? [])]);
    if (outcome !== 'confirmed') {
      if (outcome === 'not-sent') {
        this.mailbox.assignNudge(ids, undefined);
        refund();
      }
      this.recordNudgeAudit('nudge-unconfirmed', id, { messageIds: ids, count: ids.length, channel: true });
      return this.recordNudgeHold(id, 'channel-unconfirmed');
    }
    return ids.length < waiting.length ? this.recordNudgeHold(id, 'batch-limit') : 'sent';
  }

  private async deliverNudge(id: string, onWrite?: () => void, confirmOnly = false,
    mode?: 'channel' | 'channel-wait' | 'typed'): Promise<'sent' | 'wait' | 'done'> {
    const session = this.manager.get(id);
    if (!session || session.exited || this.mailbox.participant(id)?.kind !== 'session') return 'done';
    const route = mode && mode !== 'typed' ? 'typed-owned' : 'typed';
    const hold = (reason: string) => confirmOnly ? 'wait' as const : this.recordNudgeHold(id, reason, undefined, route);
    if (session.pendingSchedule() !== undefined && !await this.clearScheduledBody(session)) return hold('pending-schedule');
    const waiting = confirmOnly ? [] : this.mailbox.waitingNudges(id, route);
    if (waiting.length === 0 && !session.hasUnconfirmedMail && !session.hasOwnedExpiredMail && !session.hasStaleMail) return 'done';
    if (mode === 'typed' && (waiting.length || session.hasPendingMailOperation)) {
      const reason = this.mailboxFeeds.takeFallback(id);
      if (reason) this.recordNudgeAudit('nudge-channel-fallback', id, { reason });
    }
    const selected = buildNudgeBatch(waiting);
    const batch = confirmOnly ? null : {
      ...selected,
      finished: this.mailbox.nudgeBatchFinished(selected.ids),
      leftWithoutRead: this.mailbox.nudgeBatchLeftWithoutRead(selected.ids),
      report: (action: string, queued: boolean, reason?: string) => {
        if (action === 'nudge-typed') {
          this.mailbox.assignNudge(selected.ids, 'typed');
          this.mailbox.clearOwnLineHold(id, OCCUPIED_OWN_LINE);
        }
        if (action === 'nudge-retired') this.mailbox.assignNudge(selected.ids, 'released');
        if (action === 'nudge-released') {
          if (reason === 'retained-draft') this.mailbox.assignNudge(selected.ids, undefined);
          if (reason === UNCONFIRMED_OWN_LINE || reason === OCCUPIED_OWN_LINE || reason === 'expired-line-timeout') {
            this.mailbox.assignNudge(selected.ids, 'released');
          }
          this.mailbox.clearOwnLineHold(id, OCCUPIED_OWN_LINE);
          this.mailbox.clearOwnLineHold(id, UNCONFIRMED_OWN_LINE);
        }
        record(action, selected.ids, queued, reason);
        if (action === 'nudge-expired' && reason === UNCONFIRMED_OWN_LINE) this.recordNudgeHold(id, reason);
      },
      ...(waiting.some(entry => entry.notice) && { current: this.mailbox.noticeNudgeGuard(id) }),
    };
    const live = () => !session.exited && !session.programEnded && !session.isKilled &&
      this.manager.get(id) === session && this.mailbox.participant(id)?.kind === 'session';
    const record = (action: string, messageIds: string[], queued: boolean, reason?: string) =>
      this.recordNudgeAudit(action, id, { messageIds, count: messageIds.length, ...(queued && { queued }), ...(reason && { reason }) });
    let result;
    try {
      result = await session.deliverMailNudge(batch, () => this.now(), onWrite, (confirmed, queued, readDuringPaste) => {
        if (!live()) return;
        const nudged = this.mailbox.markNudged(confirmed);
        // A marking read during the paste already settled the message before Enter.
        const delivered = readDuringPaste ? confirmed.filter(id => !readDuringPaste.has(id) || nudged.includes(id)) : confirmed;
        if (delivered.length) record('nudge', delivered, queued);
        if (this.mailbox.inbox(id, { markRead: false }).some(entry => entry.state === 'waiting')) this.nudges.queue(id);
      }, () => this.reload?.state.messaging.nudgeWhenBusy !== 'hold', (messageIds, typedChars) => {
        if (live()) this.recordNudgeAudit('nudge-aborted', id, { reason: 'cleanup-timeout',
          messageIds, count: messageIds.length, pendingBody: true, submitSent: false, typedChars });
      });
    } catch (failure) {
      const error = failure instanceof MailNudgeWriteError ? failure.cause : failure;
      if (failure instanceof MailNudgeWriteError && failure.typedChars > 0) {
        const ids = batch?.ids ?? [];
        const reason = error instanceof SessionInputFailedError ? 'input-failed'
          : error instanceof SessionProgramEndedError ? 'session-ended' : 'write-failed';
        this.recordNudgeAudit('nudge-aborted', id, { messageIds: ids, count: ids.length, reason,
          pendingBody: true, typedChars: failure.typedChars, submitSent: false });
      }
      if (error instanceof SessionInputFailedError) return hold('input-failed');
      if (error instanceof SessionProgramEndedError || session.exited) return 'done';
      hold('write-failed');
      throw error;
    }
    if (!live()) return 'done';
    if (result.outcome === 'unconfirmed') {
      record('nudge-unconfirmed', result.ids, result.queued);
      return hold('pending-confirmation');
    }
    if (result.outcome === 'unknown') return hold(result.reason ?? 'input-box-not-found');
    if (result.outcome === 'wait') {
      const reason = result.reason ?? session.pendingMailReason ?? 'delivery-deferred';
      if (batch && result.acceptedChars !== undefined) {
        return this.recordNudgeHold(id, reason, { ids: batch.ids, acceptedChars: result.acceptedChars }, route);
      }
      return hold(reason);
    }
    if (result.outcome === 'sent' && !confirmOnly) this.recordNudgeHold(id, 'batch-limit');
    return result.outcome;
  }

  private async clearScheduledBody(session: Session): Promise<boolean> {
    const name = session.pendingSchedule();
    if (name === undefined || !await session.clearConsumedNudge()) return false;
    if (this.pendingSchedules.get(name) === session.id) this.pendingSchedules.delete(name);
    if (this.sessionFeed) this.updateFeedSession(session.id);
    return true;
  }

  private async deliverScheduled(schedule: Schedule, current: () => boolean, hops = 0): Promise<ScheduleOutcome> {
    const id = this.mailbox.sessionIdByName(schedule.session);
    const session = id === undefined ? undefined : this.manager.get(id);
    if (!session || session.exited) return { outcome: 'skipped', reason: 'no-session' };
    if (session.mailReminder?.unsent) {
      session.mailReminder.unwatch(true);
      if (!await session.clearUnsentReminder()) return { sessionId: id, outcome: 'skipped', reason: 'pending' };
    }
    const routeChanged = () => (this.mailboxFeeds?.deliveryMode(session.id) ?? 'typed') !== 'typed';
    const otherScheduleDraft = () => session.nudgePendingLine() !== null &&
      session.pendingSchedule() !== undefined && session.pendingSchedule() !== schedule.name;
    const reroute = (): Promise<ScheduleOutcome> => hops < 4 ? this.deliverScheduled(schedule, current, hops + 1) :
      Promise.resolve({ sessionId: id, outcome: 'pending', route: 'channel', reason: 'route-changed' });
    const pendingId = this.pendingSchedules.get(schedule.name);
    if (pendingId !== undefined) {
      const previous = this.manager.get(pendingId);
      if (previous?.pendingSchedule() === schedule.name && !await this.clearScheduledBody(previous)) {
        const episode = this.unreadableEpisodes?.get(session.id);
        if (episode) episode.scheduleRuns = 0;
        return { sessionId: id, outcome: 'skipped', reason: 'pending' };
      }
      this.pendingSchedules.delete(schedule.name);
    }
    const mode = this.mailboxFeeds?.deliveryMode(session.id) ?? 'typed';
    if (session.recentInput) {
      const episode = this.unreadableEpisodes?.get(session.id);
      if (episode) episode.scheduleRuns = 0;
      return { sessionId: id, outcome: 'skipped', route: mode === 'typed' ? 'typed' : 'channel', reason: 'recent-input' };
    }
    if (mode !== 'typed') {
      const episode = this.unreadableEpisodes?.get(session.id);
      if (episode) episode.scheduleRuns = 0;
      if (schedule.whenBusy === 'skip' && session.nudgeState(this.now(), 'skip').reason === 'busy') {
        return { sessionId: id, outcome: 'skipped', route: 'channel', reason: 'busy' };
      }
      if (mode === 'channel-wait') return { sessionId: id, outcome: 'pending', route: 'channel', reason: 'channel-wait' };
      if (!current() || this.mailbox.sessionIdByName(schedule.session) !== id) {
        return { sessionId: id, outcome: 'skipped', route: 'channel', reason: 'schedule-changed' };
      }
      const written = await this.mailboxFeeds.write(session.id, schedule.message, () => {}, []);
      if (written === 'not-sent') {
        const next = this.mailboxFeeds.deliveryMode(session.id);
        if (!current()) return { sessionId: id, outcome: 'pending', route: 'channel', reason: 'channel-unavailable' };
        if (next === 'typed' && hops < 4) return this.deliverScheduled(schedule, current, hops + 1);
        return { sessionId: id, outcome: 'pending', route: 'channel', reason: next === 'channel-wait' ?
          'channel-wait' : 'channel-unavailable' };
      }
      return { sessionId: id, route: 'channel', ...(written === 'confirmed' ? { outcome: 'sent' as const } :
        { outcome: 'unconfirmed' as const, reason: 'channel-unconfirmed' }) };
    }
    if (session.hasUnconfirmedMail || session.hasOwnedExpiredMail) {
      await this.deliverNudge(session.id, undefined, true);
      if (routeChanged()) return reroute();
    }
    const mailPending = session.hasUnconfirmedMail || session.hasOwnedExpiredMail;
    let bodyPending = false;
    if (!mailPending && session.nudgePendingLine() !== null) {
      bodyPending = !await this.clearScheduledBody(session);
      if (routeChanged()) return reroute();
    }
    if (mailPending || bodyPending) {
      const episode = this.unreadableEpisodes?.get(session.id);
      if (episode) episode.scheduleRuns = 0;
      return { sessionId: id, outcome: bodyPending && otherScheduleDraft() ? 'pending' : 'skipped', reason: 'pending' };
    }
    try {
      const { bodyAcceptance, ...result } = await this.deliverLine(session, schedule.message, schedule.whenBusy,
        () => current() && this.mailbox.sessionIdByName(schedule.session) === id, schedule.name);
      if (bodyAcceptance === 'zero' && result.outcome !== 'sent' && result.outcome !== 'queued' &&
          result.outcome !== 'unconfirmed' && (result.acceptedChars ?? 0) === 0 &&
          routeChanged()) return reroute();
      if (bodyAcceptance === 'zero' && result.outcome === 'skipped' && result.reason === 'pending' &&
          otherScheduleDraft()) result.outcome = 'pending';
      // Ordinary input can also arrive while the scheduled write waits in the input queue.
      if (result.outcome === 'skipped' && session.recentInput) result.reason = 'recent-input';
      this.observeUnreadable(session, result.reason ?? 'ready', 'schedule');
      return { ...result, route: 'typed', sessionId: id };
    } finally {
      if (!session.exited && session.pendingSchedule() === schedule.name) this.pendingSchedules.set(schedule.name, session.id);
    }
  }

  private deliverLine(session: Session, line: string, whenBusy: Schedule['whenBusy'] | undefined,
    currentDelivery: () => boolean, schedule: string): Promise<TypedScheduleOutcome>;
  private deliverLine(session: Session, line: string, whenBusy: Schedule['whenBusy'] | undefined,
    currentDelivery: () => boolean): Promise<ScheduleOutcome>;
  private async deliverLine(session: Session, line: string, whenBusy: Schedule['whenBusy'] | undefined,
    currentDelivery: () => boolean, schedule?: string): Promise<ScheduleOutcome | TypedScheduleOutcome> {
    if (!session.hasPainted()) return { outcome: 'skipped', reason: 'not-painted', bodyAcceptance: 'zero' };
    const inputVersion = session.nudgeInputVersion();
    const queuedInputVersion = session.nudgeQueuedInputVersion();
    const snapshot = await session.snapshot();
    if (snapshot.exited) return { outcome: 'skipped', reason: 'session-ended', bodyAcceptance: 'zero' };
    const prompt = session.answerablePrompt(snapshot.screen);
    const state = session.nudgeState(this.now(), whenBusy);
    // Schedule calls carry zero-body evidence for rerouting. A direct prompt
    // check keeps the plain outcome shape.
    const promptOutcome = schedule === undefined ? { outcome: 'skipped' as const, reason: 'prompt' } :
      { outcome: 'skipped' as const, reason: 'prompt', bodyAcceptance: 'zero' as const };
    if (prompt !== null && !(session.agent === 'claude' && state.reason === 'plan-panel-open')) {
      return promptOutcome;
    }
    if (!state.ready) return { outcome: 'skipped',
      reason: state.reason === 'busy' && whenBusy === 'queue' ? 'cannot-queue' : state.reason ?? 'input-box-not-found',
      bodyAcceptance: 'zero' };
    if (prompt !== null) return promptOutcome;
    // Check the same region again before typing. A running turn can repaint
    // its transcript, and a separate sidebar can repaint beside an idle pane.
    let queued = state.queued;
    const outputAt = session.lastChangeAt();
    const screenRevision = session.nudgeScreenRevision();
    let failedCheck: NudgeAbortReason = 'line-not-seen';
    const ready = (screen: string, phase: 'before' | 'submit'): boolean | 'idle' | 'queue' => {
      if (phase === 'before' && schedule !== undefined &&
          (this.mailboxFeeds?.deliveryMode(session.id) ?? 'typed') !== 'typed') {
        failedCheck = 'route-changed'; return false;
      }
      if (session.exited) { failedCheck = 'session-ended'; return false; }
      if (session.getStalled()) { failedCheck = 'stalled'; return false; }
      const panelHold = session.panelHoldReason();
      if (panelHold && (phase !== 'submit' ||
        !session.nudgeReadyWithLine(line, queued, whenBusy, state.suggestion))) {
        failedCheck = panelHold; return false;
      }
      const current = phase === 'before' ? session.nudgeState(this.now(), whenBusy) : undefined;
      if (session.nudgeScreenRevision() !== screenRevision ||
        (phase === 'before' && (queued || state.paneQuiet ? current?.regionKey !== state.regionKey
          : session.lastChangeAt() !== outputAt || screen !== snapshot.screen))) {
        failedCheck = 'screen-changed'; return false;
      }
      // A suggestion can persist through a paste. The session separately
      // interrupts this delivery as soon as a viewer queues input.
      if (((phase === 'before' || !state.suggestion) && session.nudgeQueuedInputVersion() !== queuedInputVersion) ||
        session.nudgeInputVersion() !== inputVersion + (phase === 'submit' ? 1 : 0)) {
        failedCheck = 'other-input-arrived'; return false;
      }
      if (!session.panelOpen() && session.answerablePrompt(screen) !== null) { failedCheck = 'prompt-showing'; return false; }
      if (!currentDelivery()) { failedCheck = 'schedule-changed'; return false; }
      if (phase === 'before') {
        if (current?.ready && current.queued === queued && current.suggestion === state.suggestion) return true;
        failedCheck = 'line-not-seen'; return false;
      }
      if (!session.nudgeReadyWithLine(line, queued, whenBusy, state.suggestion)) {
        // The exact Codex draft can reveal a different key from the empty editor.
        if (session.agent !== 'codex' || whenBusy !== 'queue' || !session.nudgeReadyWithLine(line, !queued, whenBusy)) {
          failedCheck = 'line-not-seen'; return false;
        }
        queued = !queued;
      }
      if (session.agent === 'codex') return queued ? 'queue' : 'idle';
      return true;
    };
    const failedReason = (): NudgeAbortReason => failedCheck;
    let bodyWriteAttempted = false;
    const bodyAcceptance = (): TypedScheduleOutcome['bodyAcceptance'] => bodyWriteAttempted ? 'possible' : 'zero';
    try {
      const result = await session.writeNudgeWithReason(line + session.nudgeSubmit(queued), ready,
        failedReason, schedule, queued, state.suggestion, () => { bodyWriteAttempted = true; });
      if (result === 'wait') {
        const reason = failedReason() === 'route-changed' ? 'route-changed' :
          session.hasUnconfirmedMail || session.nudgePendingLine() !== null ? 'pending' : failedReason();
        return { outcome: 'skipped', reason, bodyAcceptance: bodyAcceptance(),
          ...(reason === 'other-input-arrived' && { acceptedChars: 0 }) };
      }
      if (result !== 'sent') {
        if (this.sessionFeed) this.updateFeedSession(session.id);
        return { ...result, bodyAcceptance: bodyWriteAttempted || (result.acceptedChars ?? 0) > 0 ? 'possible' : 'zero' };
      }
    } catch (error) {
      if (this.sessionFeed && session.summary().deliveryAbort) this.updateFeedSession(session.id);
      if (error instanceof SessionInputFailedError) return { outcome: 'skipped', reason: 'input-failed',
        bodyAcceptance: bodyAcceptance() };
      if (error instanceof SessionProgramEndedError) return { outcome: 'skipped', reason: 'session-ended',
        bodyAcceptance: bodyAcceptance() };
      throw error;
    }
    return { outcome: queued ? 'queued' : 'sent', bodyAcceptance: 'possible' };
  }

  private reserveMailboxName(session: Session, profileName?: string) {
    const label = profileName ?? session.label;
    const granted = profileName === undefined && this.launchProfiles.sessionLaunch?.includes(label);
    let name = !granted && NAME_PATTERN.test(label) &&
      (!/^s[0-9]+$/.test(label) || label === session.id) &&
      !this.mailbox.nameTaken(label) ? label : session.id;
    let autoSuffixed = false;
    if (profileName !== undefined && name === session.id && NAME_PATTERN.test(label) &&
      !/^s[0-9]+$/.test(label) && !this.isReservedClaimName(label)) {
      for (let index = 2; index < 10_000; index++) {
        const candidate = `${label.slice(0, 40 - String(index).length - 1)}-${index}`;
        if (!this.mailbox.nameTaken(candidate)) { name = candidate; autoSuffixed = true; break; }
      }
    }
    return { name, autoSuffixed, release: this.mailbox.reserveSessionName(name, session.id) };
  }

  private registerMailboxSession(session: Session, { name, autoSuffixed }: MailboxName): void {
    this.mailbox.register({ kind: 'session', id: session.id, name, role: session.role });
    if (autoSuffixed) this.autoSuffixedSessionNames.add(session);
    if (NAME_PATTERN.test(session.label)) session.label = name;
    const ended = () => {
      if (!this.stopping && !session.isKilled && this.dashboardLayout.preparation) {
        this.expireRestartPreparation();
        const metadata = this.dashboardPredecessor(session.id);
        const evicted = metadata && this.dashboardLayout.retainExit(metadata);
        if (evicted) this.auditPreparation('evicted-oldest', undefined, evicted);
      }
      this.endMailboxParticipant(session.id);
    };
    session.onExit(() => {
      ended();
      if (!this.stopping && this.layoutReady) this.publishDashboardWindows();
    });
    if (session.exited) ended();
  }

  private isReservedClaimName(name: string): boolean {
    return (this.reload?.state.messaging.allow ?? []).some((rule) => rule !== 'parent-child' && rule.members.includes(name));
  }

  private async handleMessages(req: http.IncomingMessage, res: http.ServerResponse,
    url: URL, segments: string[], actor: string): Promise<void> {
    this.lapseIdleClaims();
    const route = segments[1];
    const creatingClaim = req.method === 'POST' && route === 'claims' && segments.length === 2;
    const { id: claimId, refused } = this.presentedClaim(req);
    if (refused) {
      json(res, 403, { error: 'Messaging claim was not recognised.', ...invalidClaim });
      return;
    }
    const caller = this.callerContext.getStore() ?? claimId;
    const reading = req.method === 'GET' && ['inbox', 'outbox', 'wait', 'log'].includes(route ?? '');
    const releasing = req.method === 'DELETE' && route === 'claims';
    if (!this.reload?.state.messaging.enabled && !(caller !== undefined && (reading || releasing))) {
      json(res, 403, { error: 'Messaging is off.' }); return;
    }
    if (creatingClaim) {
      // Each refusal says only what the daemon knows: a verified session, a valid claim, a mark on the request.
      if (this.callerContext.getStore() !== undefined) {
        json(res, 409, { error: 'This session already messages under its own name.' }); return;
      }
      const marked = req.headers['x-shellpuppet-inside-session'] === '1';
      if (claimId !== undefined || marked) {
        const reasons: string[] = [];
        if (claimId !== undefined) {
          reasons.push('This client already holds a messaging claim: release it first (msg release), or stop ' +
            'presenting it (SHELLPUPPET_CLAIM), to make another.');
        }
        if (marked) {
          reasons.push('This request is marked as coming from inside a ShellPuppet session, and a session ' +
            'messages under its own name. A ShellPuppet client adds that mark when SHELLPUPPET_SESSION, ' +
            'SHELLPUPPET_SESSION_TOKEN or SHELLPUPPET_DAEMON_INSTANCE is set in its environment; if this is not ' +
            'a session, clear them.');
        }
        json(res, 409, { error: reasons.join(' ') }); return;
      }
      const body = await readBody(req);
      if (!this.reload?.state.messaging.enabled) { json(res, 403, { error: 'Messaging is off.' }); return; }
      const name = body['name'];
      const replace = body['replace'] === true;
      if (typeof name !== 'string') { json(res, 400, { error: 'A valid name is required.' }); return; }
      if (body['replace'] !== undefined && typeof body['replace'] !== 'boolean') {
        json(res, 400, { error: 'replace must be a boolean.' }); return;
      }
      if (replace) this.lapseIdleClaims();
      const bind = this.mailboxFeeds.claimBinding(body['mailboxTicket']);
      if (body['mailboxTicket'] !== undefined && !bind) {
        json(res, 409, { error: 'The claiming connection has closed or already claimed a name.' }); return;
      }
      const now = this.now();
      while (this.claimTimes.length > 0 && (this.claimTimes[0] ?? now) <= now - 60_000) this.claimTimes.shift();
      if (this.claimCount >= 64) {
        json(res, 429, { error: 'Messaging claim limit reached (64 live claims).' }); return;
      }
      if (this.claimTimes.length >= 8) {
        json(res, 429, { error: 'Messaging claim rate reached (8 in 60 seconds).' }); return;
      }
      const { claimId: newId, secret, previousId } = this.mailbox.claim(name, {
        replace,
        beforeCommit: (next, oldId) => {
          this.claimTimes.push(now);
          const audit = oldId === undefined ? undefined : () => this.auditReplacement(actor, oldId, next);
          if (this.launchProfiles.sessionLaunch?.includes(name)) this.saveLauncherClaims(oldId, next, audit);
          else audit?.();
        },
      });
      if (previousId !== undefined) {
        this.nudges.remove(previousId);
        this.notices.end(previousId);
        this.publishParentChanges(this.unlinkChildren(previousId));
        this.closeParticipantSockets(previousId);
      } else {
        this.claimCount++;
        this.audit.record(actor, 'msg-claim', newId, {
          fromId: newId, fromName: name, toId: null, toName: null,
          messageId: null, length: 0, member: this.isReservedClaimName(name),
        });
      }
      bind?.(newId);
      json(res, 201, { claimId: newId, secret });
      return;
    }
    if (caller === undefined) { json(res, 403, { error: 'Not a messaging participant.' }); return; }
    if (req.method === 'DELETE' && route === 'claims' && segments.length === 3) {
      if (claimId === undefined || claimId !== segments[2]) {
        json(res, 403, { error: 'The matching claim is required.' });
        return;
      }
      const name = this.mailbox.participant(claimId)?.name;
      if (name && this.launchProfiles.sessionLaunch?.includes(name)) this.saveLauncherClaims(claimId);
      this.endMailboxParticipant(claimId);
      this.claimCount--;
      this.audit.record(actor, 'msg-release', claimId, {
        fromId: claimId, fromName: name, toId: null, toName: null, messageId: null, length: 0,
      });
      json(res, 200, { released: true });
      return;
    }
    const limitText = url.searchParams.get('limit');
    const limit = limitText === null ? undefined : Number(limitText);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 0 || limit > 2000)) {
      json(res, 400, { error: 'limit must be an integer from 0 to 2000.' }); return;
    }
    if (req.method === 'POST' && route === undefined) {
      const body = await readBody(req);
      const send = () => {
        this.lapseIdleClaims();
        if (claimId === caller) {
          if (this.presentedClaim(req).refused) {
            json(res, 403, { error: 'Messaging claim was not recognised.', ...invalidClaim }); return;
          }
        }
        const earlier = this.sessionIds?.earlierRunError(body['to']);
        if (earlier) { json(res, 404, { error: earlier }); return; }
        const result = this.mailbox.send(caller, body['to'] as string, body['text'] as string);
        json(res, 201, result);
      };
      if (this.messageIds) await this.messageIds.admit(send);
      else send();
      return;
    }
    if (req.method === 'GET' && route === 'inbox') {
      const mark = url.searchParams.get('markRead');
      if (mark !== null && mark !== 'true' && mark !== 'false') {
        json(res, 400, { error: 'markRead must be true or false.' }); return;
      }
      const entries = this.mailbox.inbox(caller, { markRead: mark !== 'false', limit });
      if (this.callerContext.getStore() === caller) {
        const session = this.manager.get(caller);
        const ids = entries.map(entry => entry.id);
        if (mark === 'false') session?.noteInboxRead(ids, late => { this.mailbox.markNudged(late); });
        else session?.noteInboxRead(ids);
      }
      const liveNotices = this.mailbox.liveNoticeCount(caller) + entries.filter(m => m.notice && m.state === 'read').length;
      this.audit.record(actor, 'msg-read', caller, { count: entries.length, source: 'inbox' });
      json(res, 200, { messages: entries, ...(liveNotices && { liveNotices }) }); return;
    }
    if (req.method === 'GET' && route === 'outbox') {
      const messages = this.mailbox.outbox(caller, { limit });
      this.audit.record(actor, 'msg-read', caller, { count: messages.length, source: 'outbox' });
      json(res, 200, { messages }); return;
    }
    if (req.method === 'GET' && route === 'directory') {
      json(res, 200, { participants: this.mailbox.directory(caller) }); return;
    }
    if (req.method === 'GET' && route === 'wait') {
      const raw = url.searchParams.get('timeoutMs');
      const requested = raw === null ? DEFAULT_WAIT_TIMEOUT_MS : Number(raw);
      if (!Number.isInteger(requested) || requested < 0) {
        json(res, 400, { error: 'timeoutMs must be a non-negative integer.' }); return;
      }
      const controller = new AbortController();
      const onClose = (): void => controller.abort();
      const onRequestClose = (): void => {
        if (req.aborted || req.socket?.destroyed || res.destroyed) onClose();
      };
      req.on?.('aborted', onClose);
      req.on?.('close', onRequestClose);
      res.on('close', onClose);
      if (req.aborted || req.socket?.destroyed || res.destroyed) onClose();
      try {
        await this.mailbox.waitForMessage(caller, {
          ...(url.searchParams.has('from') ? { from: url.searchParams.get('from')! } : {}),
          timeoutMs: Math.min(requested, MAX_WAIT_TIMEOUT_MS), signal: controller.signal,
          isClosed: () => req.aborted || req.socket?.destroyed || res.destroyed,
          refreshClaim: caller === claimId && req.headers['x-shellpuppet-inside-session'] !== '1',
        }, entry => {
          if (entry && this.callerContext.getStore() === caller) {
            this.manager.get(caller)?.noteInboxRead([entry.id], late => { this.mailbox.markNudged(late); }, 'wait');
          }
          const liveNotices = this.mailbox.liveNoticeCount(caller) + Number(!!entry?.notice);
          if (!res.destroyed) json(res, 200, { message: entry ?? null, ...(liveNotices && { liveNotices }) });
          if (entry) this.audit.record(actor, 'msg-read', caller, { count: 1, source: 'wait' });
        });
      } catch (error) {
        if (!(error instanceof Error) || error.name !== 'AbortError') throw error;
      } finally {
        req.off?.('aborted', onClose);
        req.off?.('close', onRequestClose);
        res.off('close', onClose);
      }
      return;
    }
    if (req.method === 'GET' && route === 'log') {
      if (url.searchParams.has('participant') && url.searchParams.get('participant') !== caller) {
        json(res, 403, { error: 'Log participant must be the caller.' }); return;
      }
      const messages = this.mailbox.log({ participantId: caller, limit });
      this.audit.record(actor, 'msg-log', caller, { count: messages.length });
      json(res, 200, { messages }); return;
    }
    json(res, 404, { error: 'Messaging route not found.' });
  }

  private async handleClientRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    segments: string[],
    actor: string,
  ): Promise<void> {
    try {
      if (url.pathname === '/dashboard/layout' && (req.method === 'GET' || req.method === 'POST')) {
        await this.handleDashboardLayout(req, res, url, actor);
        return;
      }
      if (url.pathname === '/schedules' && req.method === 'GET') {
        json(res, 200, { schedules: this.promptScheduler.list() });
        return;
      }
      if (url.pathname === '/daemon/prepare-restart' && req.method === 'POST') {
        const body = await readBody(req).catch((error: unknown) => {
          this.auditPreparation('refused', actor);
          throw error;
        });
        if (this.stopping || body['instanceId'] !== this.instanceId || typeof body['cancel'] !== 'boolean') {
          this.auditPreparation('refused', actor);
          json(res, 409, { error: 'Supply the current running daemon instance and a cancellation flag.' });
          return;
        }
        this.expireRestartPreparation();
        clearTimeout(this.preparationTimer);
        if (body['cancel']) {
          this.auditPreparation('cancel', actor);
          this.dashboardLayout.cancelPreparation();
        } else {
          const action = this.dashboardLayout.preparation ? 'renew' : 'start';
          this.dashboardLayout.prepareRestart(this.now());
          this.auditPreparation(action, actor);
          this.preparationTimer = setTimeout(() => {
            this.expireRestartPreparation(Infinity);
            this.publishDashboardWindows();
          }, PREPARE_RESTART_MS).unref();
        }
        this.publishDashboardWindows();
        json(res, 200, { preparation: this.dashboardLayout.preparation });
        return;
      }
      if (url.pathname === '/daemon/stop-info' && req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        const completion = { version: 1,
          role: this.options.exitProcessOnStop === true ? 'standalone' : 'embedded',
          pid: process.pid, instanceId: this.instanceId };
        const deadline = Number(req.headers['x-shellpuppet-stop-deadline']);
        const remaining = deadline - Date.now();
        if (process.platform === 'win32' && this.options.exitProcessOnStop && Number.isSafeInteger(deadline) &&
            remaining > 0 && remaining <= DAEMON_STOP_TIMEOUT_MS) {
          // Announce this caller before it opens its Windows process handle.
          // Its connection owns the reservation until disconnect or expiry.
          const hostDeadline = deadline - 2_000;
          this.stopObservers.set(res, hostDeadline);
          this.shortenHostSweep?.(hostDeadline);
          const expiry = setTimeout(() => res.end(JSON.stringify({ completion })), remaining).unref();
          res.once('close', () => { clearTimeout(expiry); this.stopObservers.delete(res); });
          res.setHeader('x-shellpuppet-stop-info', JSON.stringify(completion));
          res.flushHeaders();
          return;
        }
        json(res, 200, { completion });
        return;
      }
      if (segments[0] === 'daemon' && segments[1] === 'shutdown' && req.method === 'POST') {
        const body = await readBody(req);
        const completion = { version: 1, role: this.options.exitProcessOnStop === true ? 'standalone' : 'embedded',
          pid: process.pid, instanceId: this.instanceId };
        if (this.stopping) {
          const deadline = asNumber(body['consoleHostDeadline']);
          if (deadline !== undefined) this.shortenHostSweep?.(deadline);
          await this.shutdownRecords;
          json(res, 200, { ok: true, stopping: true, warnings: this.shutdownWarnings, completion });
          return;
        }
        const force = asBoolean(body['force']) ?? false;
        const live = this.manager.liveCount();
        if (live > 0 && !force) {
          if (this.dashboardLayout.preparation) this.auditPreparation('stop-refused', actor);
          json(res, 409, {
            error:
              `Refusing to stop: ${String(live)} live session(s). ` +
              `Pass force to kill them.`,
          });
          return;
        }
        const stopping = this.stop({ restart: body['restart'] === true || body['reopenDashboards'] === true, reopenDashboards: body['reopenDashboards'] === true,
          consoleHostDeadline: asNumber(body['consoleHostDeadline']) });
        this.audit.record(actor, 'shutdown', undefined, { force, liveSessions: live, reopenDashboards: body['reopenDashboards'] === true }, undefined, 'client');
        await this.shutdownRecords;
        json(res, 200, { ok: true, stopping: true, warnings: this.shutdownWarnings, completion });
        void stopping.then(() => {
          this.options.onSelfStop?.('shutdown-request');
        });
        return;
      }

      // Behind the token, unlike /health: names of credential-shaped
      // variables are not for anyone who can reach the port.
      if (req.method === 'GET' && segments.length === 1 && segments[0] === 'environment') {
        const report = this.environmentReport();
        json(res, 200, url.searchParams.get('include') === 'config' ? {
          ...report, ...(this.dashboardLayout.preparation ? { preparation: this.dashboardLayout.preparation } : {}),
          configReload: this.reload?.status, messagingEnabled: this.reload?.state.messaging.enabled === true,
          ...(process.platform === 'win32' ? { pendingConsoleHostReleases: pendingConsoleHostReleases() } : {}),
          supervision: { reminderMinutes: this.reload?.state.config.supervision?.reminderMinutes ?? 15 },
        } : report);
        return;
      }

      if (req.method === 'POST' && segments[0] === 'dashboard' && segments[1] === 'open' && segments.length === 2) {
        await this.handleDashboardOpen(req, res, actor);
        return;
      }

      if (req.method === 'POST' && segments[0] === 'desktop' && segments[1] === 'open' && segments.length === 2) {
        await this.handleDesktopOpen(req, res, actor);
        return;
      }

      if (url.pathname === '/launcher/previous' && req.method === 'GET') {
        if (!this.grantedLauncher(req, res)) return;
        try {
          // Older version 1 records used the generated session id as an explicit name.
          const record: unknown = JSON.parse(readHomeRecord(this.configPermissions!, 'previous-sessions.json'), (key, value: unknown) =>
            key === 'name' && typeof value === 'string' && /^s[0-9]+$/.test(value) ? null : value);
          if (!this.verifiedRestartSnapshot(record)) {
            json(res, 409, { error: 'No verified session snapshot is available for the previous restart.' });
            return;
          }
          json(res, 200, record);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            json(res, 409, { error: 'No verified session snapshot is available for the previous restart.' });
          } else json(res, 500, { error: 'The previous sessions record could not be read.' });
        }
        return;
      }

      if (url.pathname === '/launcher/launch' && req.method === 'POST') {
        const caller = this.grantedLauncher(req, res, true);
        if (!caller) return;
        if ((headerOne(req, 'content-type') ?? '').split(';')[0]?.trim().toLowerCase() !== 'application/json') {
          json(res, 415, { error: 'The launch body must be JSON.' }); return;
        }
        await this.launchProfile(req, res, { launcher: caller });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/messages/unread-age') {
        res.setHeader('Cache-Control', 'no-store');
        if (this.callerContext.getStore() !== undefined ||
          req.headers['x-shellpuppet-inside-session'] !== undefined ||
          req.headers['x-shellpuppet-claim'] !== undefined ||
          req.headers['x-shellpuppet-claim-secret'] !== undefined) {
          json(res, 403, { error: 'Owner access is required.' });
          return;
        }
        this.writeUnreadAge(res, actor);
        return;
      }

      if (segments[0] === 'messages') {
        await this.handleMessages(req, res, url, segments, actor);
        return;
      }

      if (segments[0] !== 'sessions') {
        json(res, 404, { error: 'Not found.', path: url.pathname });
        return;
      }

      if (req.method === 'GET' && segments.length === 1) {
        this.writeSessionList(res, url);
        return;
      }

      if (req.method === 'POST' && segments.length === 1) {
        await this.handleStart(req, res, actor);
        return;
      }

      if (req.method === 'GET' && segments.length === 2 && segments[1] === 'wait') {
        await this.waitAcrossSessions(res, url);
        return;
      }

      const id = segments[1] ?? '';
      const operation = segments[2];
      const observeParent = req.method === 'GET' && operation === 'parent-observation';
      if (segments.length === 3 && (observeParent || (req.method === 'POST' && (operation === 'adopt' || operation === 'reassign')))) {
        if (!observeParent && ['requestId', 'instanceId', 'expectedParentRevision', 'instance', 'revision',
          'parentRevision', 'beforeRevision', 'request-id', 'expected-parent-revision'].some(key => url.searchParams.has(key))) {
          json(res, 400, { error: 'Supply parent transfer retry fields in the JSON body.' });
          return;
        }
        const body = observeParent ? {} : await readBody(req, true);
        this.lapseIdleClaims();
        const recorded = this.manager.get(id)?.parent;
        if (recorded && !this.liveParent(recorded)) this.endMailboxParticipant(recorded);
        const session = this.resolveCallerIdentity(req);
        const claim = this.presentedClaim(req);
        if (claim.refused || (!session.session && (session.presented || req.headers['x-shellpuppet-inside-session'] !== undefined))) {
          json(res, 403, { error: 'The caller proof was not recognised.', ...(claim.refused ? invalidClaim : {}) });
          return;
        }
        const caller = session.session ?? claim.id;
        const participant = caller ? this.liveParent(caller) : undefined;
        const expected = req.headers['x-shellpuppet-expected-instance'];
        if (expected !== undefined && expected !== this.instanceId) {
          const earlier = participant && this.sessionIds?.earlierRunError(id);
          json(res, 409, { error: earlier ?? 'The daemon instance has changed.' });
          return;
        }
        if (observeParent && participant && url.searchParams.has('requestId')) {
          json(res, 400, { error: 'A request id requires the original daemon instance and parent revision.' });
          return;
        }
        const result = operation === 'parent-observation'
          ? this.transfers.observe(id, participant)
          : this.transfers.change(operation, id, participant, actor, body);
        json(res, result.status, result.body);
        return;
      }
      const session = this.manager.get(id);
      if (session === undefined) {
        json(res, 404, { error: this.missingSession(id) });
        return;
      }

      if (req.method === 'DELETE' && segments.length === 2) {
        this.audit.record(actor, 'kill', id);
        await this.killSession(id);
        json(res, 200, { ok: true, killed: id });
        return;
      }

      const action = segments[2];

      // A fresh viewer link (§4.1). Grants are one-use and short-lived, so
      // there has to be a way to get another without restarting the session:
      // the human closed the window, the link expired unopened or a second
      // device wants its own. Client token only: a viewer cannot mint itself
      // a new credential, let alone a wider one.
      if (req.method === 'POST' && action === 'viewer') {
        const body = await readBody(req);
        const readOnly = body['readOnly'] === true;
        const grant = this.tokens.mintViewerGrant(id, { readOnly });
        this.audit.record(actor, 'grant-mint', id, { readOnly });
        json(res, 200, {
          viewerUrl: this.viewerUrlFor(id, grant),
          readOnly,
          expiresInMs: VIEWER_GRANT_TTL_MS,
        });
        return;
      }

      // A picture of the viewer, as a browser draws it (§5). The daemon's
      // text snapshot is what the agent reads; this is what the human sees,
      // and the two can disagree in ways no text-level check can catch.
      // Also the faithful way to illustrate documentation.
      if (req.method === 'POST' && action === 'screenshot') {
        const body = await readBody(req);
        if (body['hideReasoning'] !== undefined && typeof body['hideReasoning'] !== 'boolean') {
          json(res, 400, { error: BAD_HIDE_REASONING });
          return;
        }
        const hide = body['hideReasoning'] === true;
        if (hide && this.readerFor(session, res) === null) return;
        // Absent means the default; present and not a number is a mistake to
        // report, not to paper over with the default.
        const width = body['width'] === undefined ? CAPTURE_WIDTH : asNumber(body['width']);
        const height = body['height'] === undefined ? CAPTURE_HEIGHT : asNumber(body['height']);
        if (
          width === undefined ||
          height === undefined ||
          !Number.isInteger(width) ||
          !Number.isInteger(height) ||
          width < 200 ||
          width > 4_000 ||
          height < 200 ||
          height > 4_000
        ) {
          json(res, 400, { error: 'width and height must be integers between 200 and 4000.' });
          return;
        }
        // A caller who knows its machine is slow, or wants to fail faster,
        // can say how long a capture may take, within these bounds.
        const timeoutMs =
          body['timeoutMs'] === undefined
            ? DEFAULT_CAPTURE_TIMEOUT_MS
            : asNumber(body['timeoutMs']);
        if (
          timeoutMs === undefined ||
          !Number.isInteger(timeoutMs) ||
          timeoutMs < MIN_CAPTURE_TIMEOUT_MS ||
          timeoutMs > MAX_CAPTURE_TIMEOUT_MS
        ) {
          json(res, 400, {
            error:
              `timeoutMs must be an integer between ${String(MIN_CAPTURE_TIMEOUT_MS)} and ` +
              `${String(MAX_CAPTURE_TIMEOUT_MS)}.`,
          });
          return;
        }
        const browser = await findBrowser(this.viewer.browserPath, this.logger);
        if (browser === null) {
          // No silent fallback to re-rendering the cells ourselves: that would
          // return a picture of what the daemon thinks, labelled as what the
          // browser drew, which is exactly the disagreement this exists to find.
          json(res, 503, {
            error:
              'No Chromium-family browser found, so the viewer cannot be photographed. ' +
              'Install one, or set viewer.browserPath in config.json.',
          });
          return;
        }
        const capturedScreen = await session.captureViewerScreen(
          hide ? REASONING_CONTEXT_LINES : 0,
          VIEWER_SNAPSHOT_SCROLLBACK_LINES,
        );
        let redactedRows: Map<number, string> | undefined;
        let expectedRows: string[] | undefined;
        if (hide) {
          const signature = this.readerFor(session, res);
          if (signature === null) return;
          const view = capturedScreen.view;
          const filtered = hideReasoning(view.lines, signature, view.firstVisible);
          if (filtered === null) {
            json(res, 400, { error: overBudgetMessage(signature) });
            return;
          }
          redactedRows = new Map<number, string>();
          const visibleRows = view.lines.length - view.firstVisible;
          expectedRows = normaliseScreenshotRows(view.lines.slice(view.firstVisible).map(line => line.text));
          filtered.lines.forEach((line, index) => {
            if (!filtered.markers[index]) return;
            const from = filtered.rows[index]!;
            const to = filtered.rows[index + 1] ?? visibleRows;
            for (let row = from; row < to; row++) redactedRows!.set(row, row === from ? line : '');
          });
        }
        // Read-only, because a photograph must not be able to type into the
        // thing it is photographing.
        const grant = this.tokens.mintViewerGrant(id, { readOnly: true });
        this.captureSnapshots.set(grant, {
          bytes: VIEWER_WIPE + capturedScreen.state,
          cols: capturedScreen.cols,
          rows: capturedScreen.rows,
        });
        try {
          const capture = await (this.options.capture ?? captureViewer)({
            browser,
            viewerUrl: this.viewerUrlFor(id, grant),
            width,
            height,
            timeoutMs,
            profileRoot: captureProfileRoot(this.configPermissions!.homePath),
            stop: this.captureStop.signal,
            ...(redactedRows === undefined ? {} : { hiddenRows: [...redactedRows.keys()] }),
            logger: this.logger,
          });
          if (expectedRows !== undefined &&
              JSON.stringify(capture.rows) !== JSON.stringify(expectedRows)) {
            const diagnostics = rowDifferenceDiagnostics(expectedRows, capture.rows);
            this.logger.warn('filtered screenshot rows differ', { id, ...diagnostics });
            json(res, 409, {
              error: 'The browser rows differ from the frozen screen. The filtered screenshot was withheld.',
              diagnostics,
            });
            return;
          }
          this.audit.record(actor, 'screenshot', id, { width, height });
          json(res, 200, {
            png: capture.png.toString('base64'),
            // The picture's own dimensions, read from it rather than the request.
            width: capture.width,
            height: capture.height,
            cols: capturedScreen.cols,
            rows: capturedScreen.rows,
            lines: redactedRows === undefined
              ? capture.rows
              : capture.rows.map((line, row) => redactedRows.get(row) ?? line),
          });
        } catch (error) {
          const details = error instanceof CaptureFailure
            ? { stage: error.stage, method: error.method, code: error.code,
              elapsedMs: error.elapsedMs, remainingMs: error.remainingMs, timings: error.timings,
              ...(error.browserStartup === undefined ? {} : { browserStartup: error.browserStartup }) }
            : { stage: 'capture' };
          this.logger.warn('screenshot failed', { id, ...details });
          json(res, 500, {
            error: error instanceof CaptureFailure && error.stage === 'cover hidden rows'
              ? 'Could not cover every hidden row. The filtered screenshot was withheld. Try again.'
              : error instanceof CaptureFailure && error.stage === 'profile cleanup'
                ? 'Could not remove the capture browser profile. The screenshot was withheld. Try again.'
                : 'Could not photograph the viewer. Try again; if it repeats, check that the browser can open the viewer.',
            diagnostics: details,
          });
        } finally {
          // End access even if the capture failed or the browser is still closing.
          this.tokens.revokeViewerGrant(grant);
          this.captureSnapshots.delete(grant);
        }
        return;
      }

      if (req.method === 'GET' && action === 'snapshot') {
        const lastLinesParam = url.searchParams.get('lastLines');
        let count: number | undefined;
        if (lastLinesParam !== null) {
          count = Number(lastLinesParam);
          if (!Number.isInteger(count) || count < 1 || count > 10_000) {
            json(res, 400, { error: 'lastLines must be an integer between 1 and 10000.' });
            return;
          }
        }
        const hide = queryFlag(url, 'hideReasoning');
        if (hide === null) {
          json(res, 400, { error: BAD_HIDE_REASONING });
          return;
        }
        // Fails closed: without a signature to read the screen by, nothing
        // is returned, never the screen unfiltered.
        if (hide && this.readerFor(session, res) === null) return;
        const read = async (): Promise<Record<string, unknown> | null> => {
          const snapshot = await session.snapshot();
          if (!hide) return count === undefined ? { ...snapshot } : { ...snapshot, lastLines: await session.lastLines(count) };
          const view = await session.styledScreen(REASONING_CONTEXT_LINES);
          const tailSource = count === undefined ? undefined : await session.styledTail(count, REASONING_CONTEXT_LINES);
          const signature = this.readerFor(session, res);
          if (signature === null) return null;
          const pane = filteredView(view, signature);
          const screen = pane.filtered;
          const tailView = tailSource && filteredView(tailSource, signature, session.rows);
          const tail = tailView?.filtered;
          if (screen === null || tail === null) {
            json(res, 400, { error: overBudgetMessage(signature) });
            return null;
          }
          return {
            ...snapshot,
            screen: markFilteredSelectedOption(screen.lines, pane.lines, session.agent).join('\n'),
            cursor: filteredCursor(snapshot.cursor, screen, pane.left),
            ...(tail !== undefined && tailView !== undefined
              ? { lastLines: markFilteredSelectedOption(tail.lines, tailView.lines, session.agent) }
              : {}),
            reasoning: {
              agent: signature.name,
              hiddenLines: screen.hiddenLines,
              hiddenBlocks: screen.hiddenBlocks,
              ...(tail !== undefined ? { lastLinesHiddenLines: tail.hiddenLines } : {}),
            },
          };
        };
        const wider = url.searchParams.get('wider');
        if (wider === null) {
          const payload = await read();
          if (payload !== null) json(res, 200, payload);
          return;
        }
        const match = /^(\d+)x(\d+)$/.exec(wider);
        const cols = match === null ? undefined : Number(match[1]);
        const rows = match === null ? undefined : Number(match[2]);
        if (cols === undefined || rows === undefined || !Number.isInteger(cols) || !Number.isInteger(rows) ||
            cols < MIN_GRID_SIDE || rows < MIN_GRID_SIDE || cols > MAX_VIEWPORT_COLS || rows > MAX_VIEWPORT_ROWS) {
          json(res, 400, { error: `wider must be COLSxROWS with 2 to ${MAX_VIEWPORT_COLS} columns and 2 to ${MAX_VIEWPORT_ROWS} rows.` });
          return;
        }
        const timeoutParam = url.searchParams.get('widerTimeout');
        const timeout = timeoutParam === null ? 1500 : Number(timeoutParam);
        if (!Number.isInteger(timeout) || timeout < 250 || timeout > 30_000) {
          json(res, 400, { error: 'widerTimeout must be an integer from 250 to 30000 ms.' });
          return;
        }
        if ((cols > session.cols || rows > session.rows) && !this.widerReads.has(id) &&
            this.promptGeometryDeadlineReached(id) && !session.exited && !session.geometryHeld) {
          await this.scanPromptSession(session);
          const grace = this.promptGeometryGrace.get(id);
          if (grace !== undefined && this.promptGeometryDeadlineReached(id) && !this.widerReads.has(id)) {
            // Give a drawing left by the last temporary read its one settle
            // window while the grid is still available to the prompt scanner.
            if (grace.until > this.monotonic()) await delay(grace.until - this.monotonic());
            await this.scanPromptSession(session, false, grace);
          }
          if (res.destroyed) return;
          if (this.stopping) { json(res, 503, { error: 'The daemon is stopping.' }); return; }
        }
        if (session.exited) {
          json(res, 409, { error: endedRefusal(id, session.exitCode, session.fault) });
          return;
        }
        if (session.geometryHeld) {
          json(res, 409, { error: 'The grid is held by its owner; a wider read cannot resize it.' });
          return;
        }
        if (this.widerReads.has(id)) {
          json(res, 409, { error: 'A wider read is already in progress for this session.' });
          return;
        }
        const original = { cols: session.cols, rows: session.rows };
        const requested = { cols, rows };
        const target = { cols: Math.max(cols, original.cols), rows: Math.max(rows, original.rows) };
        const epoch = this.geometryEpoch.get(id) ?? 0;
        const announce = (): void => { if (!session.exited) this.announceGeometry(id, session); };
        const changesSize = target.cols !== original.cols || target.rows !== original.rows;
        const ownsGeometry = () => (this.geometryEpoch.get(id) ?? 0) === epoch;
        let grew = false;
        const isTemporary = () => grew && ownsGeometry() && session.cols === target.cols && session.rows === target.rows;
        if (changesSize && this.promptGeometryDeadlineReached(id)) {
          json(res, 409, { error: 'A prompt scan must finish before the grid can grow again.' });
          return;
        }
        const abort = new AbortController();
        let finish = (): void => undefined;
        const done = new Promise<void>((resolve) => { finish = resolve; });
        const onClose = (): void => { if (!res.writableEnded) abort.abort(); };
        res.on('close', onClose);
        this.widerReads.set(id, { abort, done, isTemporary });
        let payload: Record<string, unknown> | null = null;
        let restored = true;
        let readError: unknown;
        this.audit.record(actor, 'wider-read', id, { requested, original });
        try {
          if (changesSize) {
            await session.resize(target.cols, target.rows, {
              temporarySignal: abort.signal, shouldApply: ownsGeometry,
              onApplied: () => {
                grew = true;
                this.deferPromptGeometry(session, 'read', original.cols);
              },
            });
            if (grew) announce();
          }
          const settled = await session.waitFor({ quiet: 250 }, {
            timeout,
            quietSince: Date.now(),
            signal: abort.signal,
          });
          if (settled.reason === 'exited' || session.exited) {
            readError = new SessionProgramEndedError(id, session.exitCode);
          } else if (!abort.signal.aborted) {
            payload = await read();
          }
        } catch (error) {
          readError = error;
        } finally {
          try {
            // Only a deliberate geometry act wins. A departing controller does
            // not choose a new size; keep the control state its departure left.
            const mayRestore = (): boolean => ownsGeometry() &&
              this.manager.get(id) === session && !session.isKilled &&
              !session.geometryHeld && !session.exited &&
              session.cols === target.cols && session.rows === target.rows;
            const onRestore = (): void => {
              // Reflow exposes the wide drawing until the program repaints.
              if (!this.stopping && !session.exited) this.deferPromptGeometry(session, 'restore');
              announce();
            };
            restored = changesSize
              ? await session.resizeIfCurrent(original.cols, original.rows, mayRestore, onRestore)
              : mayRestore();
          } catch (error) {
            // node-pty can record the program's code before the exit event.
            if (error instanceof SessionProgramEndedError || readError === undefined) readError = error;
            restored = false;
          } finally {
            res.off('close', onClose);
            this.widerReads.delete(id);
            if (changesSize && !restored && !this.stopping && !session.exited) {
              if (grew && ownsGeometry()) this.deferPromptGeometry(session, 'restore');
              else this.schedulePromptGraceCheck(id, 0);
            }
            finish();
          }
        }
        if (abort.signal.aborted || res.writableEnded) return;
        if (session.exited || readError instanceof SessionProgramEndedError) {
          const code = readError instanceof SessionProgramEndedError ? readError.exitCode : session.exitCode;
          json(res, 409, { error: endedRefusal(id, code, session.fault) });
        } else if (readError instanceof TemporaryResizeNotReadyError) {
          json(res, 409, { error: readError.message });
        } else if (readError !== undefined) {
          throw readError instanceof Error ? readError : new Error('Wider read failed with a non-Error value.');
        } else if (payload !== null) {
          json(res, 200, { ...payload, restored });
        }
        return;
      }

      if (req.method === 'GET' && action === 'result') {
        const { lines } = await session.styledTail(RESULT_LINES);
        const signature = this.readerFor(session, res);
        if (signature === null) return;
        json(res, 200, {
          id: session.id,
          agent: signature.name,
          exited: session.exited,
          exitCode: session.exitCode,
          ...latestResult(lines, signature, session.rows),
        });
        return;
      }

      // resize is refused alongside input/key once the session has ended. In
      // the moment before that, once node-pty has seen the program end,
      // `Session.resize` refuses it itself, and the route below answers that
      // with the same 409.
      if (
        (action === 'input' || action === 'key' || action === 'resize') &&
        session.exited
      ) {
        json(res, 409, { error: endedRefusal(id, session.exitCode) });
        return;
      }

      if (req.method === 'POST' && action === 'input') {
        const header = req.headers['x-shellpuppet-submit'];
        const submitMode = header === undefined ? undefined : header === 'auto' || header === 'on' || header === 'off' ? header : null;
        if (submitMode === null) { json(res, 400, { error: 'Invalid submit mode.' }); return; }
        if (req.headers['x-shellpuppet-expected-instance'] !== undefined &&
          req.headers['x-shellpuppet-expected-instance'] !== this.instanceId) {
          json(res, 409, { error: 'The daemon changed after submit preflight.' }); return;
        }
        const body = await readBody(req);
        const data = asString(body['data']);
        if (data === undefined) {
          json(res, 400, { error: 'data (string) is required.' });
          return;
        }
        const report = (submitMode === undefined || submitMode === 'off') && body['submit'] !== true
          ? terminalReportBatchKind(data) : null;
        // Awaited: long input is chunked (Session.write), so verify below must
        // not read the screen until every chunk has actually been written.
        // The write resolves with the screen as it was just before this input
        // went in, which verify compares with, so what was already on screen
        // cannot make up the typed text's wrapped pieces.
        //
        // The exit guard above is not enough on its own: a chunked write spans
        // real time, so the session can die between the guard and the last
        // chunk. That is the same "you are writing to a dead session" condition
        // the guard reports, so it gets the same 409. A 500 would blame the
        // caller's request for a race in the session's lifetime. A session
        // whose input pipe has failed refuses the write too, and its error
        // says what to do.
        const submit = body['submit'] === true;
        let written: Awaited<ReturnType<typeof session.writeWithResult>>;
        const request = new AbortController();
        const cancel = () => { if (!res.writableEnded) request.abort(); };
        res.once('close', cancel);
        if (res.destroyed) cancel();
        try {
          written = await session.writeWithResult(data, {
            ...(submitMode !== undefined ? { submitMode } : {}), terminalReport: report !== null, signal: request.signal,
          });
        } catch (error) {
          if (request.signal.aborted || res.destroyed) return;
          json(res, 409, {
            error:
              error instanceof SessionInputFailedError
                ? error.message
                : `Session ${id} exited while the input was being written: ${String(error)}`,
          });
          return;
        } finally { res.off('close', cancel); }
        const reporting = written.writeWithheld ? submitOutcome(written)
          : submitMode === undefined ? submit ? submitOutcome(written) : undefined
          : submitMode === 'off' || (submitMode === 'auto' && !written.submitApplied)
            ? { outcome: 'not-requested' as const, ...(written.submitReason && { reason: written.submitReason }) }
            : submitOutcome(written, true);
        const bytes = written.inputBytes ?? data.length;
        if (report !== null) {
          this.audit.record(actor, 'report', id, { kind: report, chars: bytes,
            ...(this.reload?.state.config.audit?.captureContent ? { data } : {}) }, undefined, 'client');
        } else {
          this.audit.record(actor, 'input', id, { chars: bytes,
            ...(submitMode !== undefined ? { submitMode } : submit ? { submit: true } : {}), ...reporting }, undefined, 'client');
          // The viewer already announced the input that interrupted this writer.
          if (!written.writeWithheld) this.broadcastControl(id, { type: 'input-source', source: 'agent' });
        }
        // A disconnect cancels the check. Keep the PTY receipt in the audit
        // even when there is no longer a client to receive it.
        if (request.signal.aborted || res.destroyed) return;
        // §3.1: TUIs silently swallow input while loading or when a panel has
        // stolen focus. verify re-reads the screen and reports whether the
        // text landed (best effort: hidden-input prompts and heavy
        // transforms legitimately fail it; `escape` is the focus reset).
        if (asBoolean(body['verify']) === true) {
          const verified = !written.writeWithheld && await this.verifyTyped(session, data, written.before);
          if (res.destroyed) return;
          json(res, 200, {
            ok: true,
            bytes,
            ...reporting,
            verified,
            ...(written.submitted !== undefined ? { submitted: written.submitted } : {}),
            ...(written.submitRetried ? { submitRetried: true } : {}),
            ...(written.message !== undefined ? { message: written.message } : {}),
          });
          return;
        }
        json(res, 200, { ok: true, bytes,
          ...reporting,
          ...(written.submitted !== undefined ? { submitted: written.submitted } : {}),
          ...(written.submitRetried ? { submitRetried: true } : {}),
          ...(written.message !== undefined ? { message: written.message } : {}),
        });
        return;
      }

      if (req.method === 'POST' && action === 'key') {
        const body = await readBody(req);
        const key = asString(body['key']);
        const bytes = key === undefined ? null : keyToBytes(key);
        if (key === undefined || bytes === null) {
          json(res, 400, {
            error: `Unknown key: ${key ?? '(missing)'}. Known keys: ${knownKeys().join(', ')}`,
          });
          return;
        }
        // Same exit race and failed input pipe as the input endpoint above:
        // 409, not 500.
        let warning: string | undefined;
        try {
          if (key.trim().toLowerCase() === 'enter') warning = await session.writeEnter();
          // Ctrl+J and Ctrl+M submit too, so an open plan panel must not hold them.
          else if (bytes === '\r' || bytes === '\n') await session.write(bytes, { humanInput: true, explicitKey: true });
          else await session.write(bytes);
        } catch (error) {
          if (error instanceof PersonInputQueued || error instanceof AutomaticInputHeld) {
            const reporting = { outcome: 'withheld', reason: error instanceof PersonInputQueued ? 'other-input-arrived' : error.reason,
              acceptedChars: error.acceptedChars };
            this.audit.record(actor, 'key', id, { key, ...reporting }, undefined, 'client');
            json(res, 409, { error: error.message, ...reporting });
            return;
          }
          json(res, 409, {
            error:
              error instanceof SessionInputFailedError
                ? error.message
                : `Session ${id} exited while the key was being written: ${String(error)}`,
          });
          return;
        }
        this.audit.record(actor, 'key', id, { key }, undefined, 'client');
        this.broadcastControl(id, { type: 'input-source', source: 'agent' });
        json(res, 200, { ok: true, key, ...(warning && { warning }) });
        return;
      }

      if (req.method === 'GET' && action === 'wait') {
        // Checked before waiting, so a wait that could only end refused is
        // refused at once.
        const hide = queryFlag(url, 'hideReasoning');
        if (hide === null) {
          json(res, 400, { error: BAD_HIDE_REASONING });
          return;
        }
        const stalled = queryFlag(url, 'stalled');
        if (stalled === null) { json(res, 400, { error: 'stalled must be true or false.' }); return; }
        const prompt = url.searchParams.get('prompt');
        const metadataOnly = stalled && (prompt === null || prompt === 'false' || prompt === '0');
        const reader = hide && !metadataOnly ? this.readerFor(session, res) : null;
        if (hide && !metadataOnly && reader === null) return;
        const condition: WaitCondition = {};
        const text = url.searchParams.get('text');
        const regex = url.searchParams.get('regex');
        const quiet = url.searchParams.get('quiet');
        if (text !== null) condition.text = text;
        if (regex !== null) condition.regex = regex;
        if (quiet !== null) condition.quiet = Number(quiet);
        // Presence alone is not enough: `?prompt=false` must not silently
        // become a prompt wait, and the waiter's exactly-one check counts
        // `prompt === true` only.
        if (prompt !== null) condition.prompt = prompt !== 'false' && prompt !== '0';
        if (stalled) condition.stalled = true;
        const filteredMatch = reader !== null && (condition.text !== undefined || condition.regex !== undefined || condition.prompt === true);
        let matchView: ReturnType<typeof filteredWaitScreen> | undefined;
        const timeoutParam = url.searchParams.get('timeout');
        const debounceParam = url.searchParams.get('debounce');
        const afterInputParam = url.searchParams.get('matchAfterInput');
        // A wait ends with its caller. A response that closes before it has
        // been written means the client gave up or its process died, so the
        // wait is aborted rather than left to poll to its full timeout for an
        // answer nobody would read. A response that completed normally has
        // already cleared this.
        const abort = new AbortController();
        const onClose = (): void => {
          if (!res.writableEnded) abort.abort();
        };
        res.on('close', onClose);
        this.waitsInFlight += 1;
        let result;
        try {
          result = await session.waitFor(condition, {
            ...(timeoutParam !== null ? { timeout: Number(timeoutParam) } : {}),
            ...(debounceParam !== null ? { debounce: Number(debounceParam) } : {}),
            // Same parse as `prompt` above: `false`/`0` mean false, anything
            // else present means true.
            ...(afterInputParam !== null
              ? { matchAfterInput: afterInputParam !== 'false' && afterInputParam !== '0' }
              : {}),
            ...(filteredMatch ? { screenForMatch: () => {
              const current = signatureForSession(session);
              if (!current) throw new WaitConditionError('The reading signature for this session is unavailable.');
              matchView = filteredWaitScreen(session, current, condition.prompt === true);
              return matchView.screen;
            }, stylesForMatch: () => matchView?.styled } : {}),
            ...(moduleFor(session.agent)?.readingRules?.pendingComposer === true ? {
              composerPending: () => {
                const current = signatureForSession(session);
                if (!current) return false;
                const result = latestResult(session.styledScreenNow(REASONING_CONTEXT_LINES).lines, current);
                return !result.found && result.reason === 'prompt-typed';
              },
            } : {}),
            signal: abort.signal,
          });
        } finally {
          this.waitsInFlight -= 1;
          res.off('close', onClose);
        }
        // Nobody to answer, and writing to a closed response throws.
        if (abort.signal.aborted) return;
        if (result.reason === 'stalled') {
          json(res, 200, { ...result, id: session.id, exited: session.exited, exitCode: session.exitCode });
          return;
        }
        if (reader !== null) {
          if (filteredMatch && matchView !== undefined) {
            json(res, 200, {
              ...result,
              reasoning: { agent: reader.name, hiddenLines: matchView.filtered.hiddenLines, hiddenBlocks: matchView.filtered.hiddenBlocks },
              id: session.id,
              exited: session.exited,
              exitCode: session.exitCode,
            });
            return;
          }
          // The screen as it stands now, a moment after the wait resolved,
          // with the reasoning left out.
          const view = await session.styledScreen(REASONING_CONTEXT_LINES);
          const current = this.readerFor(session, res);
          if (!current) return;
          const pane = filteredView(view, current);
          const { filtered } = pane;
          if (filtered === null) {
            json(res, 400, { error: overBudgetMessage(reader) });
            return;
          }
          const marked = markFilteredSelectedOption(filtered.lines, pane.lines, session.agent);
          const visiblePrompt = result.prompt === undefined
            ? null
            : detectPrompt(marked.join('\n'), session.agent, undefined,
                filteredPromptStyles(filtered, pane));
          const prompt = visiblePrompt !== null && visiblePrompt.signature === result.prompt?.signature
            ? {
                question: visiblePrompt.question,
                options: visiblePrompt.options,
                signature: visiblePrompt.signature,
                ...(visiblePrompt.selectedOption === undefined ? {} : { selectedOption: visiblePrompt.selectedOption }),
              }
            : undefined;
          json(res, 200, {
            ...result,
            screen: marked.join('\n'),
            ...(result.prompt === undefined ? {} : { prompt }),
            reasoning: { agent: reader.name, hiddenLines: filtered.hiddenLines, hiddenBlocks: filtered.hiddenBlocks },
            id: session.id,
            exited: session.exited,
            exitCode: session.exitCode,
          });
          return;
        }
        json(res, 200, {
          ...result,
          id: session.id,
          exited: session.exited,
          exitCode: session.exitCode,
        });
        return;
      }

      if (req.method === 'GET' && action === 'find') {
        const pattern = url.searchParams.get('pattern');
        if (pattern === null || pattern === '') {
          json(res, 400, { error: 'pattern is required.' });
          return;
        }
        try {
          const hide = queryFlag(url, 'hideReasoning');
          if (hide === null) {
            json(res, 400, { error: BAD_HIDE_REASONING });
            return;
          }
          if (!hide) {
            const result = findOnScreen(await session.viewportLines(), pattern);
            json(res, 200, { id: session.id, pattern, ...result });
            return;
          }
          const view = await session.styledScreen(REASONING_CONTEXT_LINES);
          const signature = this.readerFor(session, res);
          if (signature === null) return;
          const filtered = hideReasoning(view.lines, signature, view.firstVisible);
          if (filtered === null) {
            json(res, 400, { error: overBudgetMessage(signature) });
            return;
          }
          // Only the kept rows are searched, each reported by the screen's
          // own row number, so a hidden row can neither match nor count
          // towards the cap on matches.
          const keptRows: number[] = [];
          const keptText: string[] = [];
          filtered.lines.forEach((text, k) => {
            if (filtered.markers[k]) return;
            keptRows.push(filtered.rows[k]!);
            keptText.push(text);
          });
          const result = findOnScreen(keptText, pattern);
          json(res, 200, {
            id: session.id,
            pattern,
            matches: result.matches.map((match) => ({ ...match, line: keptRows[match.line - 1]! + 1 })),
            truncated: result.truncated,
            reasoning: { agent: signature.name, hiddenLines: filtered.hiddenLines },
          });
        } catch (error) {
          // A pattern that will not finish is a different mistake from one
          // that will not compile, and the caller can only fix the one it is
          // told about.
          json(res, 400, {
            error:
              error instanceof RegexBudgetError
                ? error.message
                : `Invalid pattern: ${pattern}`,
          });
        }
        return;
      }

      if (req.method === 'POST' && action === 'resize') {
        const body = await readBody(req);
        const cols = asNumber(body['cols']);
        const rows = asNumber(body['rows']);
        if (cols === undefined || rows === undefined || gridOutOfBounds(cols, rows)) {
          json(res, 400, { error: GRID_BOUNDS_ERROR });
          return;
        }
        const hold = body['hold'] === true;
        try {
          if (!await this.resizeFromClient(session, cols, rows, hold, actor)) {
            this.audit.record(actor, 'refuse', id, { cols, rows, reason: WATCHED_PANE_REFUSAL.code },
              this.callerContext.getStore());
            json(res, 409, WATCHED_PANE_REFUSAL);
            return;
          }
        } catch (error) {
          if (!(error instanceof SessionProgramEndedError)) throw error;
          json(res, 409, { error: endedRefusal(id, error.exitCode) });
          return;
        }
        json(res, 200, { ok: true, cols, rows, geometryHeld: session.geometryHeld });
        return;
      }

      json(res, 404, { error: 'Not found.', path: url.pathname });
    } catch (error) {
      if (error instanceof HomeIdentityError && segments[0] === 'messages') {
        json(res, 500, { error: error.message }); return;
      }
      if (error instanceof HomeOwnershipError || error instanceof MessageIdsHeldError) { json(res, 409, { error: error.message }); return; }
      if (error instanceof ClaimAuditError) { json(res, 503, { error: error.message }); return; }
      if (error instanceof MailboxError) {
        const status = error.code === 'unknown-name' ? 404 :
          error.code === 'not-allowed' || error.code === 'unknown-sender' || error.code === 'messaging-disabled' ? 403 :
          error.code === 'duplicate-name' || error.code === 'mailbox-full' ? 409 : 400;
        const messages: Record<string, string> = {
          'invalid-name': 'A valid participant name is required.',
          'duplicate-name': 'That participant name is already held.',
          'duplicate-id': 'That participant id is already held.',
          'messaging-disabled': 'Messaging is off.',
          'unknown-sender': 'Not a messaging participant.',
          'unknown-name': 'No live participant has that name.',
          'not-allowed': error.message,
          'empty-text': 'A message cannot be empty.',
          'text-too-large': 'A message exceeds the 16 KiB limit.',
          'mailbox-full': 'The mailbox is full.',
        };
        json(res, status, { error: messages[error.code], hint: error.hint }); return;
      }
      if (error instanceof WaitConditionError) {
        json(res, 400, { error: error.message });
        return;
      }
      if (error instanceof RequestBodyTooLargeError) {
        json(res, 413, { error: error.message });
        return;
      }
      if (error instanceof Error && error.message.startsWith('Request body')) {
        json(res, 400, { error: error.message });
        return;
      }
      throw error;
    }
  }

  private missingSession(id: string): string {
    return this.sessionIds?.earlierRunError(id) ?? `No such session: ${id}`;
  }

  private liveParent(id: string) {
    const participant = this.mailbox.participant(id);
    if (participant?.kind !== 'session') return participant;
    const session = this.manager.get(id);
    return session && !session.exited && !session.programEnded && !session.isKilled &&
      !this.startingIds.has(id) ? participant : undefined;
  }

  private resolveStartParent(req: http.IncomingMessage, res: http.ServerResponse, requested: unknown,
    role: 'delegate' | 'chair', origin: 'agent' | 'dashboard') {
    const expected = req.headers['x-shellpuppet-expected-instance'];
    if (expected !== undefined && expected !== this.instanceId) {
      json(res, 409, { error: this.sessionIds?.earlierRunError(requested) ?? START_PARENT_REFUSAL });
      return;
    }
    this.lapseIdleClaims();
    const session = this.resolveCallerIdentity(req);
    const claim = this.presentedClaim(req);
    if (claim.refused || ((session.presented || req.headers['x-shellpuppet-inside-session'] !== undefined) && !session.session)) {
      json(res, 403, { error: START_PARENT_REFUSAL, ...(claim.refused ? invalidClaim : {}) });
      return;
    }
    const starter = session.session ?? claim.id;
    const ownClaim = role === 'chair' && claim.id !== undefined && requested === claim.id && !session.session;
    if (requested !== undefined && !ownClaim && (typeof requested !== 'string' || !/^s[0-9]+$/.test(requested))) {
      json(res, 400, { error: START_PARENT_REFUSAL });
      return;
    }
    if (requested !== undefined && expected === undefined) {
      json(res, 400, { error: 'Supply the daemon instance shown with the selected parent.' });
      return;
    }
    const id = requested ?? (role !== 'chair' ? starter : undefined);
    const participant = typeof id === 'string' ? this.liveParent(id) : undefined;
    if (id !== undefined && (!participant || (requested !== undefined && !ownClaim && participant.kind !== 'session'))) {
      json(res, 409, { error: this.sessionIds?.earlierRunError(id) ?? START_PARENT_REFUSAL });
      return;
    }
    const launchOrigin: SessionOptions['launchOrigin'] = origin === 'agent' && !starter && role === 'delegate' ? 'unattributed' : origin;
    return { launchOrigin, starter, parent: participant?.id, parentKind: participant?.kind };
  }

  /** Respond before the start failure logger can write through the disputed home path. */
  private refuseStartForHomeError(res: http.ServerResponse, error: unknown): boolean {
    if (error instanceof HomeIdentityError) json(res, 500, { error: `Failed to start session: ${String(error)}` });
    else if (error instanceof HomeOwnershipError) json(res, 409, { error: error.message });
    else return false;
    return true;
  }

  private async recoverSessionIds(res: http.ServerResponse): Promise<boolean> {
    if (!this.sessionIds) throw new IdUnavailableError('The daemon is starting. Retry the session start.');
    try { await this.sessionIds.recover(); return true; }
    catch (error) {
      if (this.refuseStartForHomeError(res, error)) return false;
      throw error;
    }
  }

  private async handleStart(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    actor: string,
  ): Promise<void> {
    const body = await readBody(req);
    if (!this.sessionIds?.ready && !(await this.recoverSessionIds(res))) return;
    if (this.stopping) { json(res, 503, { error: 'The daemon is stopping.' }); return; }
    const command = asString(body['command']);
    if (command === undefined || command === '') {
      json(res, 400, { error: 'command (string) is required.' });
      return;
    }
    const shapeError = startShapeError(body);
    if (shapeError !== null) {
      json(res, 400, { error: shapeError });
      return;
    }
    if (gridOutOfBounds(asNumber(body['cols']), asNumber(body['rows']))) {
      json(res, 400, { error: GRID_BOUNDS_ERROR });
      return;
    }
    const agent = asString(body['agent']);
    if (agent !== undefined && !agentNames().includes(agent)) {
      json(res, 400, {
        error:
          `agent must be one of: ${agentNames().join(', ')}. Config agents.signatures can ` +
          'describe another.',
      });
      return;
    }
    // A session starts in the user's home directory unless the caller names a
    // folder, and a relative one is taken from there. Never the daemon's own
    // working directory: that is wherever the daemon happened to be started,
    // and the ShellPuppet home would put a program beside daemon.json and its
    // token. The CLI and the MCP server send their own working directory, so
    // this default is for a direct caller of the API.
    const cwd = path.resolve(os.homedir(), asString(body['cwd']) ?? '.');
    // A working directory that is not one is a caller mistake, reported as
    // one here rather than left to fail deep inside ConPTY as "Cannot create
    // process, error code: 267", which gives the caller nothing to act on.
    let isDirectory: boolean;
    try {
      isDirectory = fs.statSync(cwd).isDirectory();
    } catch {
      json(res, 400, { error: `cwd does not exist: ${cwd}` });
      return;
    }
    if (!isDirectory) {
      json(res, 400, { error: `cwd is not a directory: ${cwd}` });
      return;
    }
    const link = this.resolveStartParent(req, res, body['parent'], 'delegate', 'agent');
    if (!link) return;
    const options = {
      command,
      ...(asStringArray(body['args']) !== undefined ? { args: asStringArray(body['args']) } : {}),
      cwd,
      ...(asNumber(body['cols']) !== undefined ? { cols: asNumber(body['cols']) } : {}),
      ...(asNumber(body['rows']) !== undefined ? { rows: asNumber(body['rows']) } : {}),
      ...(body['hold'] === true ? { hold: true } : {}),
      ...(asString(body['label']) !== undefined ? { label: asString(body['label']) } : {}),
      ...(asString(body['purpose']) !== undefined ? { purpose: asString(body['purpose']) } : {}),
      ...(agent !== undefined ? { agent } : {}),
      // From the request's audit identity rather than the body, so it cannot
      // diverge from the audit trail. Self-declared, not authenticated: see
      // SessionOptions.startedBy.
      startedBy: actor,
      ...link,
      ...(body['waitReady'] === true ? { waitReady: true } : {}),
      ...(asNumber(body['readyTimeout']) !== undefined ? { readyTimeout: asNumber(body['readyTimeout']) } : {}),
      ...(asString(body['readyText']) !== undefined
        ? { readyText: asString(body['readyText']) }
        : {}),
      ...(asNumber(body['readyQuiet']) !== undefined
        ? { readyQuiet: asNumber(body['readyQuiet']) }
        : {}),
      ...(asBoolean(body['shell']) !== undefined ? { shell: asBoolean(body['shell']) } : {}),
      // Only the validated profile launch can supply the mailbox channel switch.
      ...(body['env'] !== undefined ? { env: Object.fromEntries(Object.entries(body['env'] as Record<string, string>)
        .filter(([name]) => name.toUpperCase() !== 'SHELLPUPPET_MAILBOX_CHANNEL')) } : {}),
    };
    const envNames = Object.keys(options.env ?? {});

    let session: Session;
    try {
      session = this.manager.create(options);
    } catch (error) {
      if (this.refuseStartForHomeError(res, error)) return;
      if (error instanceof IdUnavailableError) throw error;
      if (error instanceof PolicyViolationError) {
        json(res, 403, { error: error.message });
        return;
      }
      if (error instanceof CommandNotFoundError || error instanceof WaitConditionError) {
        json(res, 400, { error: error.message });
        return;
      }
      // The Windows build cannot run a terminal at all: named and refused,
      // like any other start the caller cannot get.
      if (error instanceof WindowsWithoutConPTYError) {
        json(res, 400, { error: error.message });
        return;
      }
      this.logger.error('session start failed', {
        error: error instanceof Error ? (error.stack ?? String(error)) : String(error),
      });
      // The install cannot open a terminal at all. The message says what to
      // do, so it goes out as written.
      if (error instanceof NativePtyUnavailableError) {
        json(res, 500, { error: error.message });
        return;
      }
      json(res, 500, { error: `Failed to start session: ${String(error)}` });
      return;
    }

    // node-pty 1.2.0-beta.18 creates a Windows terminal's program only once
    // its output worker has connected, a few hundred milliseconds after the
    // spawn returns, and reports pid 0 until then. The start contract is what
    // it always was: a started session has a program, and its pid is real.
    const mailboxName = this.reserveMailboxName(session);
    try {
      const started = await this.programStarted(session, options, res, 'session start failed', mailboxName, mailboxName.release);
      if (!started) return;
      session = started;
    } finally { mailboxName.release(); }
    session.onExit(() => {
      this.clearPromptGraceCheck(session.id);
      this.promptStates.delete(session.id);
      this.geometryController.delete(session.id);
      this.dashboardGeometryOwner.delete(session.id);
      this.dashboardCredentialOwner.delete(session.id);
      this.dashboardTransferable.delete(session.id);
      this.updateFeedSession(session.id);
    });
    session.onReady(() => this.updateFeedSession(session.id));

    // Commands are policy-visible by definition, so the command line IS
    // audited (§4.5), unlike typed content. Passed variables are audited by
    // name only, whatever `audit.captureContent` says: a value is a secret
    // the caller handed over, not something anyone typed.
    this.audit.record(actor, 'start', session.id, {
      command: options.command,
      args: options.args ?? [],
      ...(envNames.length > 0 ? { envNames } : {}),
      agent: session.agent,
      label: session.label,
    });

    // The human's way in (design §3.1): the dashboard, a single-session viewer
    // window, or a viewer URL the caller hands them when no window opened.
    // Dashboard and viewer grants are separate; neither is the client token.
    // The session id goes in the QUERY, not the path, and that is load-bearing
    // on Windows. Chrome derives an `--app` window's AppUserModelID from
    // host + PATH only, and Windows groups taskbar buttons
    // by AppUserModelID. A per-session path would give every viewer its own
    // taskbar icon; a constant path puts them all under ONE icon whose hover
    // list is the open sessions, which is how a human with five agent CLIs
    // running actually navigates. Measured:
    //   /view/s1  -> Chrome.127.0.0.1_/view/s1.…   (separate buttons)
    //   /view?s=s1 -> Chrome.127.0.0.1_/view.…     (one button, five windows)
    // `/view/<id>` serves the same page.
    // A start that asks for no window (the CLI's `--no-viewer`, for a short
    // scripted session nobody needs to watch) mints no grant and opens
    // nothing; the session is listed as any other, and `viewer-url` gives a
    // link to it whenever someone asks.
    const wantsViewer = body['openViewer'] !== false;
    // A connected dashboard is the human's window. Do not mint a viewer grant
    // that would sit unused, and do not open a second window.
    const dashboardWatching = wantsViewer && this.hasLiveDashboardSocket();
    const mode = this.viewer.launchMode ?? 'no-window';
    let viewerUrl =
      wantsViewer && !dashboardWatching && mode !== 'dashboard'
        ? this.viewerUrlFor(session.id, this.tokens.mintViewerGrant(session.id))
        : '';

    // Open the window for the human, and wait to hear whether anything
    // opened: the launcher only spawns, detached, so the wait costs the start
    // milliseconds, and the answer decides what the caller is told. A browser
    // that will not start must never fail a session start, the one path every
    // delegate depends on, so the launcher is built not to throw, and a
    // failure here is logged and counts as "nothing opened".
    const launch = this.options.launcher ?? launchViewer;
    let opened: ViewerLaunchResult;
    if (dashboardWatching) {
      opened = { launched: false, mode: 'dashboard', reason: 'a dashboard is connected' };
    } else if (!wantsViewer) {
      opened = { launched: false, mode: 'no-window', reason: 'not requested at start' };
    } else if (mode === 'dashboard') {
      opened = await this.openDashboardForStart(req, actor);
      if (!opened.launched && opened.reason === 'the dashboard window did not open') {
        viewerUrl = this.viewerUrlFor(session.id, this.tokens.mintViewerGrant(session.id));
      }
    } else {
      try {
        opened = await launch(viewerUrl, this.configPermissions!.homePath, this.viewer, this.logger,
          { onBrowserStarted: this.browserChildren.started });
      } catch (error: unknown) {
        this.logger.warn('viewer launch failed', { id: session.id, error: String(error) });
        opened = {
          launched: false,
          mode,
          reason: String(error),
        };
      }
    }

    // A window that opened gives the caller no link: a link nobody asked for
    // would sit in a transcript as a live capability until it expired (§4.1).
    // When a viewer window did not open, its unspent link goes to the caller.
    // When a dashboard launch failed, the revoked dashboard grant is replaced
    // with a fresh viewer link. A handed-over link is audited under the actor
    // that asked for the session.
    const handOver = wantsViewer && !dashboardWatching && !opened.launched && viewerUrl !== '';
    if (handOver) this.audit.record(actor, 'grant-mint', session.id, { readOnly: false });

    const cancelled = new AbortController();
    const onClose = (): void => cancelled.abort();
    res.on('close', onClose);
    if (res.destroyed) cancelled.abort();
    const readyWait = options.waitReady === true
      ? await session.waitUntilReady(options.readyTimeout, cancelled.signal)
      : undefined;
    res.off('close', onClose);

    json(res, 200, {
      id: session.id,
      label: session.label,
      pid: session.pid,
      cols: session.cols,
      rows: session.rows,
      ready: session.ready,
      // Without the reason, `ready: true` is ambiguous: it may mean nothing
      // was checked. Callers need to tell those apart before they type.
      readyReason: session.readyReason,
      ...(readyWait === undefined ? {} : { readyWait, exited: session.exited, exitCode: session.exitCode }),
      geometryHeld: session.geometryHeld,
      viewer: {
        opened: opened.launched,
        mode: opened.mode,
        ...(opened.reason !== undefined ? { reason: opened.reason } : {}),
      },
      ...(handOver ? { viewerUrl } : {}),
    });
  }

  /**
   * The signature that reads a session's screen for `hideReasoning` and
   * `terminal_result`. Without one, a 400 is sent and null returned: those
   * readers fail closed.
   */
  private readerFor(session: Session, res: http.ServerResponse): CompiledSignature | null {
    const signature = signatureForSession(session);
    if (signature !== null) return signature;
    const known = agentNames().join(', ');
    json(res, 400, {
      error:
        session.agentSource !== 'fallback'
          ? `Session ${session.id} was started as agent "${session.agent}", whose signature is not ` +
            `available now (removed from config, or set aside for running past its time budget), ` +
            `so its screen is not read for hideReasoning or a result.`
          : `Session ${session.id} runs ${programName(session.command)}, which has no agent ` +
            `signature, so its screen is not returned with hideReasoning or read for a result. ` +
            `Start it with agent set to one of: ${known}. Read it without hideReasoning only if ` +
            `no agent's reasoning is on it.`,
    });
    return null;
  }

  /**
   * Poll for the typed text to appear on screen, for longer the longer the
   * text (VERIFY_MS_PER_CHAR). Matches on the last
   * printable run of the input (up to 40 chars) so a trailing Enter or an
   * embedded control sequence does not defeat the check. For input long
   * enough to be lost in pieces, it matches on the FIRST run as well (see the
   * needle comments below for the loss this exists to catch).
   *
   * Both needles must appear, read the way a TUI wraps typed text
   * (`screenShows`): a long prompt is redrawn across the rows of an input
   * box, and the line break, the continuation row's indent, the box's border
   * and any side panel drawn on the same rows land in the middle of the
   * needle. `before` is the screen as it was before the input: rows still the
   * same are not read as wrapped pieces of it.
   */
  private async verifyTyped(session: Session, typed: string, before: string): Promise<boolean> {
    // eslint-disable-next-line no-control-regex
    const printableRuns = typed.split(/[\x00-\x1f\x7f]+/).filter((s) => s.length > 0);

    // Check the HEAD as well as the tail, and only for input long enough to be
    // lost in pieces. A long prompt can reach a TUI with its front missing and
    // its tail intact, so a tail-only check could not fail on the one loss
    // mode it needs to catch. A check that cannot fail is worse than no check:
    // it converts a silent problem into a confident wrong answer.
    const needles: string[] = [];
    const last = printableRuns[printableRuns.length - 1];
    if (last !== undefined) needles.push(last.slice(-40));
    const first = printableRuns[0];
    if (first !== undefined && typed.length > 200) needles.push(first.slice(0, 40));

    // A false report for text that arrived perfectly is not harmless: an agent
    // trusting it would retype and DUPLICATE its input, which is worse than
    // not checking at all.
    const visible = needles.filter((n) => n.trim() !== '');
    if (visible.length === 0) return true; // control/whitespace only: nothing to see

    const deadline =
      Date.now() + Math.min(VERIFY_BASE_MS + typed.length * VERIFY_MS_PER_CHAR, VERIFY_MAX_MS);
    for (;;) {
      const { screen } = await session.snapshot();
      if (visible.every((needle) => screenShows(screen, needle, before))) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /**
   * Reap naturally-exited sessions once their grace lapses, releasing what a
   * kill releases: the renderer, the session's viewer grants and credentials, and its
   * watcher sockets, so an abandoned viewer tab cannot hold off idle shutdown.
   */
  private async sweepExited(): Promise<void> {
    const graceMs = this.options.exitedGraceMs ?? EXITED_SESSION_GRACE_MS;
    const reaped = await this.manager.reapExited(graceMs);
    for (const id of reaped) {
      this.audit.record('daemon', 'reap', id);
      this.dropSessionArtifacts(id);
    }
  }

  private async killSession(id: string): Promise<void> {
    // A process-tree kill can take seconds. Retire its notices before yielding.
    this.mailbox.withdrawNotices('child-ended', { child: id });
    this.dashboardLayout.forgetExit(id);
    await this.manager.kill(id);
    this.dropSessionArtifacts(id);
  }

  /** Revoke a removed session's viewer grants and credentials and close its watcher sockets. */
  private dropSessionArtifacts(id: string): void {
    this.tokens.revokeViewerTokens(id);
    for (const [ws, sync] of this.sessionSockets.get(id) ?? []) {
      sync.close();
      try {
        ws.close();
      } catch {
        // Best effort.
      }
    }
    this.sessionSockets.delete(id);
    this.geometryController.delete(id);
    this.dashboardGeometryOwner.delete(id);
    this.dashboardCredentialOwner.delete(id);
    this.dashboardTransferable.delete(id);
    this.geometryEpoch.delete(id);
    this.geometryOrder.delete(id);
    this.choiceRevision.delete(id);
    this.controllerChoiceRevision.delete(id);
    this.explicitResizeRevision.delete(id);
  }

  private async resizeFromClient(session: Session, cols: number, rows: number, hold: boolean, actor: string): Promise<boolean> {
    const id = session.id;
    let applied = false;
    // A viewport can take or leave the grid while this resize waits behind a submit.
    await session.resize(cols, rows, {
      hold,
      shouldApply: () => hold || session.geometryHeld || !this.isPaneWatched(id),
      onApplied: () => {
        applied = true;
        this.audit.record(actor, 'resize', id, { cols, rows, hold }, undefined, 'client');
        this.geometryEpoch.set(id, (this.geometryEpoch.get(id) ?? 0) + 1);
        this.explicitResizeRevision.set(id, this.recordGeometryChoice(id));
        this.geometryController.delete(id);
        this.dashboardGeometryOwner.delete(id);
        this.dashboardCredentialOwner.delete(id);
        this.dashboardTransferable.delete(id);
        this.announceGeometry(id, session, { clientResize: true });
      },
    });
    return applied;
  }

  /** Whether a live viewport is currently driving this session's grid. */
  private hasGeometryController(sessionId: string): boolean {
    const controller = this.geometryController.get(sessionId);
    if (controller === undefined) return false;
    if (controller.readyState === controller.OPEN) return true;
    this.geometryController.delete(sessionId);
    return false;
  }

  /** Only a plain client resize needs recent evidence from the controller. */
  private isPaneWatched(sessionId: string): boolean {
    const controller = this.geometryController.get(sessionId);
    if (!controller || controller.readyState !== controller.OPEN) return false;
    return this.socketHeartbeats.get(controller)?.isRecent() ?? false;
  }

  private nextGeometryOrder(id: string): number {
    const order = (this.geometryOrder.get(id) ?? 0) + 1;
    this.geometryOrder.set(id, order);
    return order;
  }

  private recordGeometryChoice(id: string, controller = false): number {
    const revision = this.nextGeometryOrder(id);
    this.choiceRevision.set(id, revision);
    if (controller) this.controllerChoiceRevision.set(id, revision);
    return revision;
  }

  /** A document can reserve its grid only while its credential and proof are valid. */
  private hasDashboardGeometryOwner(id: string): boolean {
    const owner = this.dashboardGeometryOwner.get(id);
    if (owner === undefined) return false;
    if (this.tokens.verifyDashboardToken(this.dashboardCredentialOwner.get(id)) &&
        (this.dashboardTransferable.has(id) || this.tokens.acceptsDashboardProof(dashboardProofFromProtocol(owner)))) return true;
    this.dashboardGeometryOwner.delete(id);
    this.dashboardCredentialOwner.delete(id);
    this.dashboardTransferable.delete(id);
    this.recordGeometryChoice(id);
    return false;
  }

  // ---------------------------------------------------- prompt-stall alerts
  /**
   * Wait, for a session just created, until its program exists (the start
   * contract; bounded by node-pty's five-second connection bound plus a
   * margin). Until then the session is starting: it holds a capacity slot but
   * is not listed and not in the dashboard feed, so nobody sees a session
   * that may never exist. A session that ends before any program did fails
   * the start with the status and shape 1.1.0's thrown spawn had (500,
   * "Failed to start session: Error: ..."), is ended and discarded, and null
   * is returned with the response already sent. Only the proven ConPTY worker
   * timeout gets one replacement attempt under the same id.
   */
  private async programStarted(session: Session, options: SessionOptions, res: http.ServerResponse, logMessage: string,
    mailboxName: MailboxName, onTerminalFailure?: () => void, beforePublish?: (session: Session, mayMatch: boolean) => void): Promise<Session | null> {
    const layoutGeneration = this.layoutPersonGeneration;
    const parentLive = () => {
      if (!options.parent) return true;
      this.lapseIdleClaims();
      const parent = this.liveParent(options.parent);
      if (parent?.kind === 'claim' && this.mailbox.claimExpired(parent.id)) {
        this.lapseClaim(parent.id);
        return false;
      }
      return parent !== undefined;
    };
    this.startingIds.add(session.id);
    let finalAttempt: Session | undefined;
    try {
      const managed = this.manager.get(session.id) === session;
      if (managed) session = await this.manager.finishStart(session, options, onTerminalFailure, parentLive);
      else if (await session.startedProgramPid() === null) throw new SessionStartError(session.startFailure());
      finalAttempt = session;
      // Flush the final attempt's renderer while it is still provisional.
      if (!session.exited && session.snapshot) await session.snapshot();
      if ((managed && this.manager.get(session.id) !== session) || session.isKilled) throw new SessionStartError('Session start was cancelled.');
      let input = session.reportInputRevision, resize = session.reportResizeRevision;
      let prompt = !session.exited && session.answerablePrompt ? session.answerablePrompt(session.getScreen()) : null;
      this.audit.record('daemon', 'parent-recorded', session.id, {
        instance: this.instanceId, origin: options.launchOrigin, starter: options.starter ?? null, source: session.startedBy,
        actorId: options.starter ?? null, former: null, formerKind: null, parentKind: options.parentKind ?? null,
        parent: options.parent ?? null, beforeRevision: 0, afterRevision: 1, reason: 'start', outcome: 'recorded',
      });
      if (session.parent && !parentLive()) this.unlinkParent(session, session.parent);
      if (options.launchProfile && options.env?.['SHELLPUPPET_MAILBOX_CHANNEL'] === '1') this.mailboxFeeds.expectChannel(session.id);
      this.registerMailboxSession(session, mailboxName);
      if (!session.exited) {
        this.promptObservedCols.set(session, session.cols);
        this.watchStalls(session);
        if (resize !== session.reportResizeRevision) {
          resize = session.reportResizeRevision;
          input = session.reportInputRevision;
          prompt = session.answerablePrompt(session.getScreen());
        }
        this.updatePromptState(session, prompt, false, input, resize);
      }
      const mayMatch = layoutGeneration === this.layoutPersonGeneration;
      if (beforePublish) beforePublish(session, mayMatch);
      else this.assignDashboardSession(session, undefined, undefined, mayMatch);
      let summary = this.summaryWithPrompt(session.summary());
      // Prepare the row before the last live-parent sample. Publication follows synchronously.
      if (session.parent && !parentLive()) {
        this.unlinkParent(session, session.parent);
        summary = this.summaryWithPrompt(session.summary());
      }
      this.startingIds.delete(session.id);
      this.sessionFeed.add(summary);
      this.publishDashboardWindows();
      return session;
    } catch (error) {
      if (finalAttempt) {
        this.dashboardLayout.forgetExit(session.id);
        if (this.manager.get(session.id) === finalAttempt) await this.manager.kill(session.id);
        else await finalAttempt.kill();
      }
      if (error instanceof ParentEndedDuringStart) { json(res, 409, { error: START_PARENT_REFUSAL }); return null; }
      if (error instanceof RetryableConptyStartError) {
        this.audit.record('daemon', 'conpty-start-retryable', session.id, { reason: error.reason });
      }
      const failure = `Failed to start session: Error: ${error instanceof Error ? error.message : String(error)}`;
      this.logger.error(logMessage, { id: session.id, error: failure });
      json(res, 500, { error: failure });
      return null;
    } finally {
      this.startingIds.delete(session.id);
    }
  }

  /** The sessions a client or the dashboard may see: every one but those still starting. */
  private listedSummaries(): SessionSummary[] {
    this.lapseIdleClaims();
    return this.manager.list().filter((summary) => !this.startingIds.has(summary.id))
      .map((summary) => ({ ...summary, name: this.mailbox.participant(summary.id)?.name ?? summary.id }));
  }

  /**
   * Session list decorated with whatever prompt each session is holding. The
   * stall alert also goes to `daemon.log` and the `/events` socket, but an
   * agent reaches the daemon through request-and-answer tool calls or one-shot
   * CLI runs, so it can never hold that socket: `terminal_list` is how a
   * manager agent learns that its delegate is blocked, which is the whole
   * point of detecting it.
   *
   * Read from the scanner's own state rather than re-detecting here: one
   * source of truth means what the list reports and what the log announces
   * cannot disagree, and a list call stays cheap (no render per session).
   * The cost is staleness bounded by the scan interval: 5 s, immaterial
   * against prompts that sit for minutes.
   */
  private listWithPrompts(hideReasoning = false): (SessionSummary & {
    waitingOnPrompt?: { question?: string; options?: string[]; selectedOption?: number; waitingMs: number; alerted: boolean };
  })[] {
    const now = this.now();
    return this.listedSummaries().map((summary) => {
      const full = this.summaryWithPrompt(summary, now);
      const unsent = full.unsent && this.unsentReports.get(summary.id);
      if (unsent) full.unsentMs = Math.max(0, Math.floor(this.monotonic() - unsent.since));
      const waiting = full.waitingOnPrompt;
      if (!hideReasoning || waiting === undefined) return full;
      return { ...full, waitingOnPrompt: { waitingMs: waiting.waitingMs, alerted: waiting.alerted } };
    });
  }

  private summaryWithPrompt(summary: SessionSummary, now = this.now()): FeedSummary {
    summary = { ...summary, name: this.mailbox.participant(summary.id)?.name ?? summary.id };
    if (summary.stalled?.reason === 'server-lost') return summary;
    const state = this.promptStates.get(summary.id);
    if (state === undefined) {
      if (!summary.exited && !summary.stalled && this.unsentReports.has(summary.id)) summary.unsent = true;
      return summary;
    }
    return {
      ...summary,
      waitingOnPrompt: {
        question: state.prompt.question,
        options: state.prompt.options,
        ...(state.prompt.selectedOption === undefined ? {} : { selectedOption: state.prompt.selectedOption }),
        waitingMs: Math.max(0, Math.floor(this.monotonic() - state.report.since)),
        detectorMs: (state.missingSince === null ? now : state.observedAt) - state.since,
        alerted: state.alerted,
      },
    };
  }

  private updateFeedSession(id: string, promptRestarted = false): void {
    if (this.startingIds.has(id)) return;
    const session = this.manager.get(id);
    if (session === undefined) return;
    if (session.parent && this.mailbox.claimExpired(session.parent)) this.lapseClaim(session.parent);
    this.sessionFeed.update(this.summaryWithPrompt(session.summary()), promptRestarted);
  }

  private clearUnsentReport(session: Session): void {
    const report = this.unsentReports.get(session.id);
    if (!report) return;
    this.unsentReports.delete(session.id);
    this.notices.close(report.serial, session.exited || session.isKilled ? 'child-ended' : 'pause-ended');
    if (!session.exited) this.updateFeedSession(session.id);
  }

  private observeUnsent(session: Session): void {
    const since = session.checkTypedDraft();
    if (since === undefined || this.unsentReports.has(session.id) || this.promptStates.has(session.id)) return;
    const serial = ++this.serial;
    this.unsentReports.set(session.id, { serial, since });
    this.openNotice(session, serial, 'unsent', since, this.now() - (this.monotonic() - since));
    this.updateFeedSession(session.id);
  }

  /** One transition drives the feed, audit, log and both notification channels. */
  private watchStalls(session: Session): void {
    const observe = (stalled: ReturnType<Session['getStalled']>) => {
      if (stalled && (session.exited || session.isKilled)) return;
      const coversPrompt = stalled?.reason === 'server-lost' && !this.promptObservationDeferred(session);
      if (coversPrompt) this.clearWaitingReport(session.id);
      const old = this.stallReports.get(session.id);
      if (old?.since !== stalled?.since) {
        if (old) this.notices.close(old.serial);
        this.stallReports.delete(session.id);
        if (stalled) {
          const originalTime = Date.parse(stalled.since);
          const serial = ++this.serial;
          this.stallReports.set(session.id, { serial, since: stalled.since });
          this.openNotice(session, serial, 'stalled', this.monotonic() - (session.stallAgeMs?.() ?? Math.max(0, this.now() - originalTime)), originalTime);
        }
      }
      if (coversPrompt) {
        // The covered dialog cannot be answered. End its old alert now so the
        // next scan cannot leave a waiting badge beside the stall notice.
        const held = this.promptStates.get(session.id);
        this.clearPromptGraceCheck(session.id);
        this.promptStates.delete(session.id);
        if (held?.alerted === true) {
          this.emitEvent({ type: 'prompt-clear', session: session.id, label: session.label ?? null });
          this.broadcastControl(session.id, { type: 'prompt-clear' });
        }
      }
      this.updateFeedSession(session.id);
      const type = stalled === undefined ? 'session-stall-clear' : 'session-stalled';
      const details = stalled === undefined ? {} : { stalled };
      this.audit.record('daemon', type, session.id, stalled ? { reason: stalled.reason, since: stalled.since } : {});
      if (stalled !== undefined) this.logger.warn('session stalled', { id: session.id, ...details });
      this.emitEvent({ type, session: session.id, ...details });
      this.broadcastControl(session.id, { type, ...details });
    };
    session.onStall(observe);
    const held = session.getStalled?.();
    if (held) observe(held);
  }

  private clearPromptGraceCheck(id: string): void {
    const timer = this.promptGraceTimers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    this.promptGraceTimers.delete(id);
  }

  private schedulePromptGraceCheck(id: string, delayMs: number): void {
    if (this.promptGraceTimers.has(id)) return;
    const timer = setTimeout(() => {
      this.promptGraceTimers.delete(id);
      if (this.stopPromise !== null || !this.manager.get(id)) return;
      if (this.promptScanRunning) {
        this.schedulePromptGraceCheck(id, 25);
        return;
      }
      this.promptScanRunning = true;
      this.scanForPromptStalls()
        .catch((error: unknown) => {
          this.logger.warn('prompt grace check failed', { id, error: String(error) });
        })
        .finally(() => {
          this.promptScanRunning = false;
        });
    }, delayMs);
    timer.unref();
    this.promptGraceTimers.set(id, timer);
  }

  /** Several resizes can land before the first scan or reminder. Only the
   * first one in a repaint window starts the clock for the open question. */
  private recordReportResize(session: Session): void {
    const report = this.waitingReports.get(session.id);
    if (!report || report.input !== session.reportInputRevision || this.widerReads.has(session.id)) return;
    const now = this.monotonic();
    if (report.resizedAt === undefined || now >= report.resizedAt + REPORT_REPAINT_GRACE_MS) report.resizedAt = now;
  }

  private deferPromptGeometry(session: Session, change: 'read' | 'restore' | 'external', cols = session.cols): void {
    const now = this.monotonic();
    const waiting = this.waitingReports.get(session.id);
    const start = change === 'external' && waiting && waiting.input === session.reportInputRevision
      ? waiting.resizedAt ?? now : now;
    if (now >= start + REPORT_REPAINT_GRACE_MS) return;
    const grace = this.promptGeometryGrace.get(session.id) ?? {
      cols, deadline: start + MAX_PROMPT_GEOMETRY_DEFERRAL_MS, until: start,
    };
    this.promptGeometryGrace.set(session.id, grace);
    if (change === 'read') return;

    grace.cols = cols;
    if (change === 'restore' || now < grace.deadline) {
      // Further resizes of an unanswered question share the first window.
      // A lasting replacement must surface even while the grid keeps moving.
      const pending = change === 'external' && grace.restoredOutput === undefined && now < grace.until &&
        waiting && waiting.input === session.reportInputRevision;
      if (!pending) grace.until = start + REPORT_REPAINT_GRACE_MS;
      if (change === 'restore') grace.restoredOutput = session.reportOutputRevision;
      else delete grace.restoredOutput;
    }
    this.schedulePromptGraceCheck(session.id, Math.max(0, Math.min(grace.deadline, grace.until) - now));
  }

  private promptGeometryDeadlineReached(id: string): boolean {
    const grace = this.promptGeometryGrace.get(id);
    return grace !== undefined && this.monotonic() >= grace.deadline;
  }

  private promptObservationDeferred(session: Session): boolean {
    // A reminder can run at the deadline before the scheduled scan. Only
    // temporary grids and their restoration need the scanner's extra checks.
    const grace = this.promptGeometryGrace.get(session.id);
    return grace !== undefined && (this.monotonic() < grace.until || this.widerReads.has(session.id) ||
      grace.restoredOutput !== undefined);
  }

  /** A renderer resize need not come through announceGeometry. The first
   * scan or reminder can still see the old rows on the new grid. Even a
   * match would cache those rows as the exact drawing for the new width. */
  private observeReportResize(session: Session): void {
    const report = this.waitingReports.get(session.id);
    if (report?.resizedAt === undefined || report.resize === session.reportResizeRevision ||
      report.input !== session.reportInputRevision) return;
    const grace = this.promptGeometryGrace.get(session.id);
    // A previous timer may still be queued when another resize starts.
    if (!grace || report.resizedAt >= grace.until) this.deferPromptGeometry(session, 'external');
  }

  private promptScanDeferred(session: Session): boolean {
    if (this.widerReads.get(session.id)?.isTemporary()) return true;
    this.observeReportResize(session);
    const grace = this.promptGeometryGrace.get(session.id);
    if (grace === undefined) return false;
    const remaining = Math.min(grace.until, grace.deadline) - this.monotonic();
    if (remaining <= 0) return false;
    this.schedulePromptGraceCheck(session.id, remaining);
    return true;
  }

  /**
   * Scan every live session's screen for a permission prompt and alert when
   * the SAME prompt has been waiting longer than the stall threshold, so an
   * unserviced prompt does not cost the delegate tens of idle minutes until
   * someone happens to snapshot the session.
   */
  private async scanForPromptStalls(): Promise<void> {
    // Reap the rows already present before yielding to a snapshot. A child can
    // publish its first prompt while an earlier session's renderer drains.
    for (const id of this.promptStates.keys()) {
      const current = this.manager.get(id);
      if (current && !current.exited) continue;
      this.clearWaitingReport(id);
      this.clearPromptGraceCheck(id);
      this.promptStates.delete(id);
      this.updateFeedSession(id);
    }
    const scheduled = new Set(this.schedules.read().filter(s => s.enabled).map(s => this.mailbox.sessionIdByName(s.session)));
    for (const summary of this.manager.list()) {
      const session = this.manager.get(summary.id);
      if (session !== undefined) await this.scanPromptSession(session, scheduled.has(session.id));
    }

    await this.nudges.tick();
    if (this.reminderSessions) this.remindUnread();
  }

  private scanPromptSession(session: Session, scheduled = false, settled?: PromptGeometryGrace): Promise<void> {
    if (session.exited || session.isKilled || this.startingIds.has(session.id) || this.promptScanDeferred(session)) {
      return Promise.resolve();
    }
    const pending = this.promptScans.get(session.id);
    if (pending !== undefined) return pending;
    const scan = this.observePromptSession(session, scheduled, settled).finally(() => this.promptScans.delete(session.id));
    this.promptScans.set(session.id, scan);
    return scan;
  }

  private async observePromptSession(session: Session, scheduled: boolean, settled?: PromptGeometryGrace): Promise<void> {
    let detected: DetectedPrompt | null;
    const report = this.waitingReports.get(session.id);
    let input = session.reportInputRevision;
    let resize = session.reportResizeRevision;
    let cols: number;
    try {
      let snapshot = await session.snapshot(true);
      if (session.exited || session.isKilled || this.manager.get(session.id) !== session || this.promptScanDeferred(session)) return;
      if (scheduled) session.nudgeState(this.now());
      this.refreshUnreadable(session);
      if (this.waitingReports.get(session.id) !== report ||
          (snapshot.promptFrame?.resizeRevision ?? resize) !== session.reportResizeRevision) {
        // A resize or a reminder's newer observation can overtake the capture.
        snapshot = session.currentSnapshot(true);
      }
      input = snapshot.promptFrame?.inputRevision ?? input;
      resize = snapshot.promptFrame?.resizeRevision ?? resize;
      cols = snapshot.cols;
      detected = session.answerablePrompt(snapshot.screen, undefined, undefined, true, snapshot.promptFrame);

      const grace = this.promptGeometryGrace.get(session.id);
      if (grace?.restoredOutput !== undefined && grace !== settled && this.monotonic() < grace.until) {
        const exact = detected && visibleDecision(detected.options)?.exact;
        const restoredRows = report?.decisionsByWidth.get(cols);
        // On the deadline, accept the known rows at the restored width. A
        // new prompt can be reported once the program has painted there.
        // A different or incomplete frame may still be the wide drawing.
        const restored = exact != null && (report ? exact === restoredRows : session.reportOutputRevision !== grace.restoredOutput);
        if (!restored) {
          this.schedulePromptGraceCheck(session.id, grace.until - this.monotonic());
          return;
        }
      }
      this.screenAge.observe(session, snapshot.screen, this.monotonic());
    } catch (error) {
      // One session's render fault must not blind the scan for every
      // session after it in list order. Its state waits for a healthier beat.
      this.logger.warn('prompt scan skipped a session', { id: session.id, error: String(error) });
      return;
    }
    this.promptGeometryGrace.delete(session.id);
    this.promptObservedCols.set(session, cols);
    this.updatePromptState(session, detected, false, input, resize, cols);
    if (!detected && session.watchingTypedDraft) this.observeUnsent(session);
    if (session.hasRestoredMail) this.nudges.queue(session.id);
  }

  private openNotice(session: Session, serial: number, kind: PauseKind, since: number,
    originalTime: number, notice?: DetectedPrompt['notice']): void {
    if (session.parent && this.mailbox.claimExpired(session.parent)) this.lapseClaim(session.parent);
    if (session.parent && this.startingIds.has(session.id) && !this.liveParent(session.parent)) this.unlinkParent(session, session.parent);
    if (session.parent === undefined) {
      this.notices.auditDisposition(session.id, { instance: this.instanceId, episode: serial, kind,
        phase: 'first', recipient: null, parentRevision: session.parentRevision, originalTime,
        ageMs: Math.max(0, this.monotonic() - since), reason: 'no-live-parent' });
    }
    this.notices.open({ child: session.id, recipient: session.parent ?? null, parentRevision: session.parentRevision,
      kind, serial, since, originalTime, options: notice?.options, survey: notice?.survey });
  }

  private refreshWaitingReport(child: Session): void {
    if (this.widerReads.get(child.id)?.isTemporary()) return;
    this.observeReportResize(child);
    if (this.promptObservationDeferred(child)) return;
    const reconcile = () => {
      const input = child.reportInputRevision;
      const prompt = child.answerablePrompt(child.getScreen(false), undefined, undefined, false);
      if (prompt) this.reportWaiting(child, prompt, input);
      else this.missingWaitingReport(child);
    };
    if (this.reload) readingContext.run(this.readings, reconcile);
    else reconcile();
  }

  private clearWaitingReport(id: string, reason: 'pause-ended' | 'episode-replaced' = 'pause-ended'): void {
    const held = this.waitingReports.get(id);
    if (held) {
      this.notices.close(held.serial, reason);
    }
    this.waitingReports.delete(id);
  }

  private reportWaiting(session: Session, prompt: DetectedPrompt, input: number, resize = session.reportResizeRevision,
    cols = session.cols): { readonly since: number } {
    if (session.watchingTypedDraft) session.clearTypedDraftReport();
    const old = this.waitingReports.get(session.id);
    const kind = prompt.notice?.kind ?? 'prompt';
    const decision = visibleDecision(prompt.options);
    const preview = previewForReport(prompt.options);
    const now = this.monotonic();
    const viewInput = old?.preview?.canToggle && preview?.canToggle && old.input !== input &&
      session.onlyReportViewInput?.(old.input, input);
    // A disclosure key can reveal a drawing already cached at another
    // width. Never bridge shortened commands across a resize with input.
    const shortened = old?.decision?.command?.tail !== undefined || decision?.command?.tail !== undefined;
    const sameInput = old && (old.input === input || ((!shortened || old.cols === cols) &&
      (viewInput || (old.multipleOptions && session.onlyReportNavigation?.(old.input, input)))));
    const previousAtWidth = old?.decisionsByWidth.get(cols);
    // A viewer gaining a row can reveal more of a folded command even
    // at a width we have seen. Compare it with all the evidence retained
    // from wider views. A repaint alone cannot authorise a new preview.
    const exact = old?.decision && decision && previousAtWidth !== undefined &&
      decisionAtKnownWidth(old.decision, decision, previousAtWidth);
    const reflow = old && (previousAtWidth === undefined || (old.resize !== resize && old.input === input));
    // Claude can fold a titled command in place. A newly clipped start
    // needs a resize since the last sighting, including a temporary wider read.
    const claude = old?.decision && decision && (old.input === input || exact) &&
      sameClaudeCommand(old.decision, decision, old.decisionResize !== resize);
    const matched = claude || exact || (reflow && old.decision && decision && old.cols > 0 && cols > 0 &&
      old.signature === prompt.signature && decisionAtNewWidth(old.decision, decision));
    const sameDecision = matched ||
      (kind === 'permission' && prompt.signature === 'claude-plan-panel' &&
        old?.signature === prompt.signature && old?.decision === undefined && decision === undefined);
    if (old && sameInput && old.kind === kind && (!old.missing || now < old.carryUntil) && sameDecision) {
      old.cols = cols;
      old.resize = resize;
      old.decisionResize = resize;
      delete old.resizedAt;
      old.input = input;
      // Comparisons at new widths use the evidence from the most recent repaint.
      old.decision = matched || decision;
      if (decision) old.decisionsByWidth.set(cols, decision.exact);
      old.signature = prompt.signature;
      old.preview = preview;
      old.missing = false;
      old.carryUntil = 0;
      this.notices.suspend(old.serial, false);
      return old;
    }
    this.clearWaitingReport(session.id, 'episode-replaced');
    const decisionsByWidth = new Map<number, string>();
    if (decision) decisionsByWidth.set(cols, decision.exact);
    const report = { serial: ++this.serial, since: now, originalTime: this.now(), signature: prompt.signature, decision, cols, preview, kind,
      input, resize, decisionResize: resize, multipleOptions: prompt.options.length > 1,
      missing: false, carryUntil: 0, decisionsByWidth } as const;
    this.waitingReports.set(session.id, report);
    this.openNotice(session, report.serial, kind, now, report.originalTime, prompt.notice);
    return report;
  }

  private missingWaitingReport(session: Session): void {
    const report = this.waitingReports.get(session.id);
    if (report) {
      // The resize window has already elapsed. A missing prompt has
      // its own deadline and must not start another resize window.
      report.resize = session.reportResizeRevision;
      delete report.resizedAt;
      if (!report.missing) {
        report.carryUntil = this.monotonic() + REPORT_REPAINT_GRACE_MS;
      }
      report.missing = true;
      const edited = report.input !== session.reportInputRevision && !(report.preview?.canToggle &&
        session.onlyReportViewInput?.(report.input, session.reportInputRevision)) &&
        !(report.multipleOptions && session.onlyReportNavigation?.(report.input, session.reportInputRevision));
      if (edited || this.monotonic() >= report.carryUntil) {
        this.clearWaitingReport(session.id);
      } else {
        this.notices.suspend(report.serial, true);
      }
    }
  }

  private updatePromptState(session: Session, detected: DetectedPrompt | null, ruleRemoved = false, input = session.reportInputRevision,
    resize = session.reportResizeRevision, cols = session.cols): void {
    if (this.promptObservationDeferred(session)) return;
    const stallMs = this.options.promptStallMs ?? PROMPT_STALL_MS;
    const previous = this.promptStates.get(session.id);
    // The panel hold already covers partial repaints. A settled closure is final.
    const plan = (detected ?? previous?.prompt)?.signature === 'claude-plan-panel';
    if (plan && session.planPanelOpen() && detected === null && previous) detected = previous.prompt;
    const cleared = ruleRemoved || (plan && detected === null);
    if (cleared) this.clearWaitingReport(session.id);

    if (detected === null) {
      this.missingWaitingReport(session);
      // A snapshot may land midway through a repaint. Keep the prompt and
      // its clock for a short wall-clock grace period, independent of the
      // scan interval; a lasting disappearance still clears it.
      if (previous !== undefined && !cleared) {
        if (previous.missingSince === null) previous.missingSince = this.now();
        const remaining = previous.missingSince + PROMPT_REPAINT_GRACE_MS - this.now();
        if (remaining > 0) {
          this.schedulePromptGraceCheck(session.id, remaining);
          return;
        }
      }
      this.clearPromptGraceCheck(session.id);
      if (previous?.alerted === true) {
        this.emitEvent({
          type: 'prompt-clear',
          session: session.id,
          label: session.label ?? null,
        });
        // Viewers were told the prompt was waiting; they must be told it is
        // over, or a badge raised by the stall alert never comes down.
        this.broadcastControl(session.id, { type: 'prompt-clear' });
      }
      if (previous !== undefined) {
        this.promptStates.delete(session.id);
        this.updateFeedSession(session.id);
      }
      return;
    }
    // A real sighting cancels a pending repaint gap: the prompt is still there.
    // Refresh the stored prompt with it, too: the signature deliberately
    // normalises Grok's radio markers so that MOVING the selection does not
    // restart the stall clock, which means the same signature can describe a
    // visibly different set of options. Storing only on signature change
    // would serve a stale selection to `terminal_list` and to a viewer
    // joining late.
    const promptChanged = previous === undefined ||
      previous.prompt.question !== detected.question ||
      previous.prompt.selectedOption !== detected.selectedOption ||
      previous.prompt.options.length !== detected.options.length ||
      previous.prompt.options.some((option, index) => option !== detected.options[index]);
    const inputVersion = session.promptInputVersion();
    // Input alone does not mean this prompt was answered: a key may start
    // a repaint while the same decision remains on screen. A missed prompt
    // after input is evidence of a transition only when a prompt appears
    // again; the normal grace check still handles a lasting disappearance.
    const answered = previous !== undefined && previous.inputVersion !== inputVersion &&
      previous.missingSince !== null;
    if (previous !== undefined) this.clearPromptGraceCheck(session.id);
    const observedAt = this.now();
    const report = this.reportWaiting(session, detected, input, resize, cols);
    const reportRestarted = previous?.report !== report;

    // A dialog can redraw at another width, or alongside changing sidebar
    // text, without changing its question or choices. Its rendered signature
    // then changes although the person still faces the same decision.
    // A stable signature also covers focus markers moving among options.
    if (previous === undefined || answered || (reportRestarted && previous.signature !== detected.signature && promptChanged)) {
      // A new (or changed) prompt starts its stall clock; it has not
      // alerted yet, so a prompt answered promptly stays silent.
      if (previous?.alerted === true) {
        // The previous prompt was announced and has now been replaced
        // rather than cleared. Retract it, otherwise a viewer badges the
        // old question while a different one is on screen.
        //
        // BOTH channels, symmetrically with the null path above. Retracting
        // to viewers only would leave `/events` emitting stall(Q1) then
        // stall(Q2) with no clear between them, which reads as two concurrent
        // holds or an unresolved first one. Nothing in this repository
        // subscribes to it, but the socket is a real API and an asymmetric
        // one is a trap for the first thing that consumes it.
        this.emitEvent({
          type: 'prompt-clear',
          session: session.id,
          label: session.label ?? null,
        });
        this.broadcastControl(session.id, { type: 'prompt-clear' });
      }
      const current = {
        signature: detected.signature,
        inputVersion,
        since: observedAt,
        report,
        observedAt,
        alerted: false,
        prompt: detected,
        missingSince: null,
      };
      this.promptStates.set(session.id, current);
      this.updateFeedSession(session.id, previous !== undefined);
      return;
    }

    previous.prompt = detected;
    previous.report = report;
    previous.observedAt = observedAt;
    previous.missingSince = null;
    previous.signature = detected.signature;

    if (promptChanged || reportRestarted) this.updateFeedSession(session.id, reportRestarted);

    if (!previous.alerted && this.now() - previous.since >= stallMs) {
      previous.alerted = true;
      this.updateFeedSession(session.id);
      const waitingMs = this.now() - previous.since;
      this.audit.record('daemon', 'prompt-stall', session.id);
      this.logger.warn('session waiting on a prompt', {
        id: session.id,
        waitingMs,
        options: detected.options.length,
      });
      this.emitEvent({
        type: 'prompt-stall',
        session: session.id,
        label: session.label ?? null,
        waitingMs,
        question: detected.question,
        options: detected.options,
        ...(detected.selectedOption === undefined ? {} : { selectedOption: detected.selectedOption }),
      });
      // The session's own viewers get the same signal, so an open viewer
      // tab can badge itself without subscribing to the daemon stream.
      this.broadcastControl(session.id, {
        type: 'prompt-stall',
        since: previous.since,
        waitingMs,
        question: detected.question,
        // The options travel to viewers as well as to /events, so the badge
        // can say what the choices are, not only THAT something is being
        // asked.
        options: detected.options,
        ...(detected.selectedOption === undefined ? {} : { selectedOption: detected.selectedOption }),
      });
    }
  }

  /** Fan an event out to every `/events` subscriber (TEXT JSON frames). */
  private emitEvent(event: Record<string, unknown>): void {
    const message = JSON.stringify({ ...event, at: new Date().toISOString() });
    for (const ws of this.eventSockets.keys()) {
      if (ws.readyState === ws.OPEN) ws.send(message);
    }
  }

  private emitMessageEvent(event: Record<string, unknown>, entry: MailboxEntry | undefined): void {
    if (entry === undefined) return;
    const message = JSON.stringify({ ...event, at: new Date().toISOString() });
    for (const [ws, participant] of this.eventSockets) {
      if (ws.readyState === ws.OPEN && participant !== undefined &&
          (participant === entry.from.id || participant === entry.to.id)) ws.send(message);
    }
  }

  /** Dashboard notifications carry metadata only; the page fetches text separately. */
  private emitDashboardEvent(event: Record<string, unknown>): void {
    const frame = JSON.stringify({ ...event, at: new Date().toISOString() });
    for (const ws of this.dashboardEventSockets) {
      if (ws.readyState === ws.OPEN) ws.send(frame);
    }
  }

  // ------------------------------------------------------------- websockets
  private handleUpgrade(
    req: http.IncomingMessage,
    socket: import('node:net').Socket,
    head: Buffer,
  ): void {
    // Node takes its own 'error' listener off the socket before it emits
    // 'upgrade', and ws adds one only inside its handleUpgrade, which a
    // refusal never reaches. An error with no listener would be an uncaught
    // exception, on which the daemon shuts down with every session.
    socket.on('error', () => socket.destroy());
    const reject = (code: number, reason: string, hint?: string): void => {
      const headers = hint ? `X-ShellPuppet-Hint: ${hint}\r\n` : '';
      socket.write(`HTTP/1.1 ${String(code)} ${reason}\r\n${headers}Referrer-Policy: no-referrer\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };

    if (!this.hostAllowed(req.headers.host)) {
      if (pathOnly(req.url).startsWith('/dashboard')) this.auditDashboardRefusal(req, 'host');
      reject(403, 'Forbidden');
      return;
    }
    // A foreign Origin is refused before the target is parsed and before any
    // credential is read, on every upgrade (design §4.2). A missing Origin
    // stays allowed here: non-browser clients send none on `/events` and on a
    // session stream. `/dashboard/events` still requires a present Origin
    // whose host matches `Host`, with its other cookie rules, below.
    if (!this.originAllowed(req.headers.origin)) {
      if (pathOnly(req.url).startsWith('/dashboard')) this.auditDashboardRefusal(req, 'origin');
      reject(403, 'Forbidden');
      return;
    }

    // Parsed inside a guard, before anything is authenticated: Node's HTTP
    // parser accepts an unparsable request target (`GET http://[ HTTP/1.1`)
    // and hands it over verbatim, and no exception may escape the upgrade
    // event. Such a request is refused with a 400.
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://127.0.0.1:${String(this.portValue ?? 0)}`);
    } catch {
      reject(400, 'Bad Request');
      return;
    }
    const segments = url.pathname.split('/').filter((s) => s !== '');

    // The dashboard feed is cookie-only. Its Origin rule is stricter than the
    // client-token sockets below, which still allow a missing Origin.
    if (url.pathname === '/dashboard/events') {
      const credential = this.dashboardUpgradeCredential(req);
      if ('code' in credential) {
        this.auditDashboardRefusal(req, credential.audit);
        reject(credential.code, credential.reason);
        return;
      }
      this.dashboardUpgradeProtocols.set(req, credential.protocol);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.attachDashboardSocket(ws, credential.dashboardToken);
      });
      return;
    }

    // Daemon-wide event stream: prompt-stall alerts and their clears, as TEXT
    // JSON frames. CLIENT token only: viewer credentials are session-scoped
    // and must not see other sessions' prompts. A foreign Origin was refused
    // above. A missing Origin stays allowed: non-browser clients send none.
    if (segments.length === 1 && segments[0] === 'events') {
      const auth = this.tokens.verify(url.searchParams.get('token'));
      if (auth === null || auth.kind !== 'client') {
        reject(401, 'Unauthorized');
        return;
      }
      const caller = this.resolveCallerIdentity(req);
      if (caller.presented && caller.session === undefined) {
        this.audit.record('client', 'refuse', undefined, { reason: 'session identity not recognised' });
        reject(403, 'Forbidden');
        return;
      }
      const mailbox = url.searchParams.get('mailbox');
      if (mailbox !== null) {
        // A bearer proof can read ordinary events. It cannot attach an existing claim to a connection.
        if ((mailbox !== 'channel' && mailbox !== 'hold') ||
            req.headers['x-shellpuppet-claim'] !== undefined || req.headers['x-shellpuppet-claim-secret'] !== undefined ||
            (caller.session === undefined && req.headers['x-shellpuppet-inside-session'] !== undefined) ||
            (caller.session !== undefined && (mailbox !== 'channel' || this.manager.get(caller.session)?.agent !== 'claude'))) {
          reject(403, 'Forbidden'); return;
        }
        this.wss.handleUpgrade(req, socket, head, ws => {
          this.sockets.add(ws);
          ws.once('close', () => { this.sockets.delete(ws); this.lastActivity = Date.now(); });
          ws.on('error', () => ws.close());
          const attach = () => {
            if (ws.readyState !== ws.OPEN) return;
            if (caller.session && !this.resolveCallerIdentity(req).session) { ws.close(); return; }
            this.mailboxFeeds.open(ws, mailbox === 'channel', caller.session);
          };
          // Finish an already selected terminal write before advertising a live channel.
          if (this.typedNudge && this.typedNudge.id === caller.session) void this.typedNudge.done.then(attach, attach);
          else attach();
        });
        return;
      }
      if (req.headers['x-shellpuppet-claim'] !== undefined || req.headers['x-shellpuppet-claim-secret'] !== undefined) {
        this.lapseIdleClaims();
      }
      const claim = this.presentedClaim(req);
      if (claim.refused) {
        reject(403, 'Forbidden', CLAIM_RECOVERY_HINT);
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.callerContext.run(caller.session, () =>
          this.attachEventSocket(ws, caller.session ?? claim.id));
      });
      return;
    }

    if (segments.length !== 3 || segments[0] !== 'sessions' || segments[2] !== 'stream') {
      reject(404, 'Not Found');
      return;
    }
    const sessionId = segments[1] ?? '';

    // Auth BEFORE existence: session ids are sequential, and answering 404
    // to an unauthenticated prober would let it enumerate which ones exist,
    // the same leak the unauthenticated viewer route deliberately avoids.
    // A foreign Origin was already refused above, so that probe is a 403
    // and never a 401.
    // A viewer grant is not a way in (§4.1). A client token may ride the
    // query, because it is the same-user secret from `daemon.json` and never
    // travels in a URL a human sees. A browser presents the HttpOnly cookie
    // it was given when its grant was redeemed. The dashboard cookie is the
    // third way in, with the proof as the subprotocol and the events
    // upgrade's Origin rules, which are stricter than a viewer cookie's.
    const decision = this.sessionStreamDecision(req, url, sessionId);
    if (!decision.ok) {
      if (decision.audit !== null) this.auditDashboardRefusal(req, decision.audit);
      reject(decision.code, decision.reason);
      return;
    }
    const caller = decision.credential.kind === 'client' ? this.resolveCallerIdentity(req)
      : { presented: false, session: undefined };
    if (caller.presented && caller.session === undefined) {
      this.audit.record('client', 'refuse', undefined, { reason: 'session identity not recognised' });
      reject(403, 'Forbidden');
      return;
    }

    const session = this.manager.get(sessionId);
    if (session === undefined) {
      reject(404, this.sessionIds?.earlierRunError(sessionId) ?? 'Not Found');
      return;
    }

    // `drive=0` opts a viewer or client socket out of taking the grid. A
    // dashboard credential is made passive in attachSocket, whatever the
    // query says, so this flag cannot turn that socket into a driver.
    const passive = passiveDrive(url);
    if (decision.credential.kind === 'dashboard') {
      this.dashboardUpgradeProtocols.set(req, decision.credential.protocol);
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      // Which credential opened the socket travels with it, so the audit log
      // names that credential rather than assuming a browser: `client` for
      // the client token on the query, `viewer` for a viewer cookie,
      // `dashboard` for the dashboard cookie.
      this.callerContext.run(caller.session, () =>
        this.attachSocket(ws, session, decision.credential,
          { passive, frozen: decision.frozen, callerSession: caller.session }));
    });
  }

  /** Attach a subscriber to the daemon-wide event stream. */
  private attachEventSocket(ws: WebSocket, participant?: string): void {
    this.sockets.add(ws);
    this.eventSockets.set(ws, participant);
    this.lastActivity = Date.now();
    this.audit.record('client', 'events-connect', '-');
    ws.send(JSON.stringify({ type: 'hello', version: this.version }));
    ws.on('close', () => {
      this.sockets.delete(ws);
      this.eventSockets.delete(ws);
      this.lastActivity = Date.now();
    });
    ws.on('error', () => {
      ws.close();
    });
    // The stream is outbound-only; inbound frames are ignored by design.
  }

  /**
   * Attach a subscriber to the dashboard session feed. After hello and a
   * snapshot, registered windows receive roster and assignment state. A
   * registered socket may focus, designate or move a pane through the daemon.
   * The socket counts as connected so idle shutdown waits while the dashboard
   * is open.
   */
  private dashboardPair(window: { id: string; instance: string }): string {
    return JSON.stringify([window.id, window.instance]);
  }

  private dashboardWindows(): { socket: WebSocket; pair: string; id: string; focused: number }[] {
    return [...this.dashboardWindowIds.entries()]
      .filter(([socket]) => socket.readyState === socket.OPEN)
      .map(([socket, window]) => ({ socket, id: window.id, pair: this.dashboardPair(window), focused: window.focused }));
  }

  private auditPreparation(action: string, actor?: string, session?: string): void {
    this.audit.record(actor ?? 'daemon', 'dashboard-prepare-restart', session,
      { instance: this.instanceId, action, ...this.dashboardLayout.preparation },
      this.callerContext.getStore(), actor ? 'client' : 'daemon');
  }

  private expireRestartPreparation(now = this.now()): void {
    const previous = this.dashboardLayout.preparation;
    if (!this.dashboardLayout.expirePreparation(now)) return;
    clearTimeout(this.preparationTimer);
    this.audit.record('daemon', 'dashboard-prepare-restart', undefined,
      { instance: this.instanceId, action: 'expiry', ...previous }, undefined, 'daemon');
  }

  private dashboardPredecessor(id: string): DashboardPredecessor | undefined {
    const session = this.manager.get(id);
    if (!session) return undefined;
    const name = this.mailbox.participant(id)?.name;
    const generated = this.autoSuffixedSessionNames.has(session);
    return { previousSessionId: id, fromInstanceId: this.instanceId,
      name: name && name !== id && !generated ? name : null,
      labelGenerated: generated,
      label: session.label.slice(0, 4096), labelExplicit: session.labelExplicit,
      profile: session.launchProfile?.profile ?? null, agent: session.agent,
      folder: session.cwd, resumeId: session.resumeId, wasLive: !session.exited };
  }

  private readDashboardLayout(includeKeys = false) {
    return this.dashboardLayout.read(id => this.dashboardPredecessor(id), includeKeys);
  }

  private assignDashboardSession(session: Session, window?: string, explicit?: { id: string; instance: string }, mayMatch = true): boolean {
    const identity = this.dashboardPredecessor(session.id);
    const match = mayMatch && identity && this.dashboardLayout.match(session.id, identity, explicit);
    if (match) {
      this.audit.record('daemon', 'dashboard-layout-match', session.id, { previousSessionId: match.previousSessionId,
        fromInstanceId: match.fromInstanceId }, undefined, 'daemon');
      return true;
    }
    this.dashboardLayout.add(session.id, window);
    this.audit.record('daemon', 'dashboard-assigned', session.id, { window: window ?? this.dashboardLayout.designated,
      revision: this.dashboardLayout.revision }, undefined, 'daemon');
    return false;
  }

  private syncDashboardSessions(): void {
    this.dashboardLayout.syncSessions(this.manager.list().filter(session => !this.startingIds.has(session.id)).map(session => session.id));
  }

  private prepareDashboardLayout(): void {
    try {
      const home = this.configPermissions!;
      const saved = readSavedDashboardLayout(home);
      if (saved.restorePending) {
        this.savedLayoutRestore = saved;
        this.dashboardLayout.restore(saved);
        this.restoringLayout = true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.layoutWarning('Could not read dashboard-layout.json.');
        this.audit.record('daemon', 'refuse', undefined, { path: DASHBOARD_LAYOUT_FILE, reason: 'layout-record' }, undefined, 'daemon');
      }
    }
  }

  private activateDashboardLayout(): void {
    this.layoutReady = true;
    const saved = this.savedLayoutRestore;
    if (!saved) return;
    this.savedLayoutRestore = undefined;
    try {
      this.requireHomeOwner();
      writePrivateRecord(path.join(this.configPermissions!.homePath, DASHBOARD_LAYOUT_FILE), { ...saved, restorePending: false },
        () => this.requireHomeOwner(), true);
      const generation = this.layoutPersonGeneration;
      setImmediate(() => { void this.reopenDashboardLayout(generation); });
    } catch {
      for (const window of [...this.dashboardLayout.windows.values()]) if (window.state === 'opening') this.dashboardLayout.close(window.id);
      this.restoringLayout = false;
      this.layoutWarning('Could not consume dashboard-layout.json. Saved dashboards were not reopened.');
      this.audit.record('daemon', 'refuse', undefined, { path: DASHBOARD_LAYOUT_FILE, reason: 'layout-consume' }, undefined, 'daemon');
    }
  }

  private layoutWarning(message: string): void {
    this.dashboardLayout.warnings.push(message);
    this.logger.warn(message);
  }

  private async handleDashboardLayout(req: http.IncomingMessage, res: http.ServerResponse, url: URL, actor: string): Promise<void> {
    const credential = actor === 'dashboard' ? 'dashboard' : 'client';
    this.lapseIdleClaims();
    const claim = this.presentedClaim(req);
    const caller = this.callerContext.getStore() ?? claim.id;
    const refuse = (status: number, reason: string, error: string): void => {
      this.audit.record(actor, 'refuse', undefined, { path: '/dashboard/layout', reason }, caller, credential);
      json(res, status, { error, layout: status === 409 ? this.readDashboardLayout() : undefined });
    };
    if (claim.refused) { refuse(403, 'invalid-claim', 'Session claim was not recognised.'); return; }
    if (!this.layoutReady || this.stopping) { refuse(503, 'unavailable', 'Dashboard layout is unavailable.'); return; }
    res.setHeader('Cache-Control', 'no-store');
    this.syncDashboardSessions();
    if (req.method === 'GET') {
      const id = url.searchParams.get('operation');
      const operation = id === null ? undefined : this.layoutOperations.get(id);
      if (id !== null && !operation) { refuse(404, 'operation-missing', 'No such dashboard operation.'); return; }
      this.audit.record(actor, 'dashboard-layout-read', undefined, { revision: this.dashboardLayout.revision }, caller, credential);
      json(res, 200, operation ? { operationId: id, outcome: operation.outcome, reason: operation.reason, window: operation.window,
        layout: this.readDashboardLayout() } : this.readDashboardLayout());
      return;
    }
    let raw: unknown;
    try { raw = await readBody(req, true); }
    catch (error) { refuse(error instanceof RequestBodyTooLargeError ? 413 : 400, 'body', 'Invalid layout change body.'); return; }
    const parsed = dashboardChangeSchema.safeParse(raw);
    if (!parsed.success) { refuse(400, 'body', 'Invalid layout change. Supply an operation, daemonInstanceId, expectedRevision and operationId.'); return; }
    const change = parsed.data;
    if (this.stopping) { refuse(503, 'stopping', 'The daemon is stopping.'); return; }
    const prior = this.layoutOperations.get(change.operationId);
    if (prior) {
      if (!isDeepStrictEqual(prior.change, change)) { refuse(409, 'operation-reused', 'Operation id was already used.'); return; }
      json(res, prior.outcome === 'pending' ? 202 : 200, { operationId: change.operationId, outcome: prior.outcome,
        window: prior.window, reason: prior.reason, layout: this.readDashboardLayout() });
      return;
    }
    if (change.daemonInstanceId !== this.instanceId || change.expectedRevision !== this.dashboardLayout.revision) {
      refuse(409, 'stale-layout', 'Dashboard layout changed. Read it again before making a change.'); return;
    }
    const windows = this.dashboardWindows();
    const target = 'window' in change ? windows.find(window => window.id === change.window) : undefined;
    if ('window' in change && !target) { refuse(404, 'window-missing', 'Dashboard window is not connected.'); return; }
    if ('session' in change && !this.manager.get(change.session)) { refuse(404, 'session-missing', 'No such session.'); return; }
    if (change.op === 'open' && (this.dashboardLayout.windows.size >= 256 || this.restoringLayout ||
        [...this.layoutOperations.values()].some(operation => operation.outcome === 'pending' && operation.change.op === 'open'))) {
      refuse(409, 'window-opening', 'A dashboard window is already opening or the window limit was reached.'); return;
    }
    if (change.op === 'close' && [...this.layoutOperations.values()].some(operation => operation.outcome === 'pending' && operation.window === change.window)) {
      refuse(409, 'window-closing', 'A dashboard operation is already pending for this window.'); return;
    }
    if (change.op === 'remove' || change.op === 'reorder') {
      if (!this.dashboardLayout.entries(change.window).includes(change.session)) { refuse(409, 'source-missing', 'Session is no longer in that window.'); return; }
    }
    if (change.op === 'remove' && !windows.some(window => window.id === this.dashboardLayout.designated)) {
      refuse(409, 'designation-unavailable', 'The new-sessions window is not connected.'); return;
    }
    if (change.op === 'add' && change.fromWindow && !this.dashboardLayout.entries(change.fromWindow).includes(change.session)) {
      refuse(409, 'source-missing', 'Session is no longer in the source window.'); return;
    }
    if ('before' in change && change.before !== undefined && !this.dashboardLayout.entries(change.window).includes(change.before)) {
      refuse(409, 'anchor-missing', 'The insertion anchor is no longer in the destination window.'); return;
    }
    const auditMeta = { ...change, outcome: 'accepted', revision: this.dashboardLayout.revision };
    try { (this.audit.recordRequired ?? this.audit.record)(actor, `dashboard-${change.op}`, 'session' in change ? change.session : undefined,
      auditMeta, caller, credential); }
    catch { refuse(503, 'audit-failed', 'Could not audit the layout change.'); return; }
    if (this.layoutOperations.size >= 256) {
      for (const [id, operation] of this.layoutOperations) {
        if (operation.outcome !== 'pending') this.layoutOperations.delete(id);
        if (this.layoutOperations.size < 256) break;
      }
    }
    if (change.op === 'open') {
      void this.beginLayoutOpen(change, actor, caller);
    } else if (change.op === 'close') {
      const registration = this.dashboardWindowIds.get(target!.socket)!;
      const timer = setTimeout(() => this.finishLayoutOperation(change.operationId, 'failed', 'close-timeout'), 30_000).unref();
      this.layoutOperations.set(change.operationId, { change, actor, caller, window: change.window, outcome: 'pending', timer,
        expectedGesture: registration.gesture, registration: registration.instance });
      target!.socket.send(JSON.stringify({ type: 'window-command', op: 'prepare-close', operationId: change.operationId,
        windowId: change.window, registration: registration.instance, gestureSequence: registration.gesture }));
    } else {
      let applied: boolean;
      if (change.op === 'designate') applied = this.dashboardLayout.designate(change.window);
      else if (change.op === 'remove') {
        const designated = this.dashboardLayout.designated;
        applied = designated === change.window || (designated !== null && this.dashboardLayout.move(change.session, designated, undefined, change.window));
      } else if (change.op === 'add' && change.replacePreviousSessionId !== undefined) {
        applied = change.previousInstanceId !== undefined && this.dashboardLayout.replaceSlot(change.session, change.window, change.replacePreviousSessionId, change.previousInstanceId);
      } else applied = this.dashboardLayout.move(change.session, change.window, change.before,
        change.op === 'reorder' ? change.window : change.fromWindow);
      if (!applied) { refuse(409, 'placement-conflict', 'The session or predecessor placement changed.'); return; }
      this.layoutOperations.set(change.operationId, { change, actor, caller, window: change.window, outcome: 'pending' });
      this.finishLayoutOperation(change.operationId, 'applied', undefined, false);
      const destination = 'session' in change ? windows.find(window => window.id === (change.op === 'remove' ? this.dashboardLayout.designated : change.window)) : undefined;
      this.publishDashboardWindows(destination && 'session' in change ? { session: change.session, target: destination.pair,
        ...('before' in change && change.before !== undefined ? { before: change.before } : {}) } : undefined);
    }
    const result = this.layoutOperations.get(change.operationId)!;
    json(res, result.outcome === 'pending' ? 202 : 200, { operationId: change.operationId, outcome: result.outcome,
      window: result.window, reason: result.reason, layout: this.readDashboardLayout() });
  }

  private async reopenDashboardLayout(generation: number): Promise<void> {
    const ids = [...this.dashboardLayout.windows.keys()];
    if (ids.some(id => this.dashboardLayout.windows.get(id)?.placement)) {
      this.placementBatch = new DashboardPlacementBatch(this.browserChildren);
      this.placementBatch.warm();
    }
    try {
      for (const id of ids) {
        if (this.stopping || generation !== this.layoutPersonGeneration) break;
        const change: DashboardChange = { op: 'open', daemonInstanceId: this.instanceId,
          expectedRevision: this.dashboardLayout.revision, operationId: randomUUID() };
        await this.beginLayoutOpen(change, 'daemon', undefined, id);
        if (this.placing) {
          const warning = await this.placing;
          this.placing = undefined;
          const window = this.dashboardLayout.windows.get(id);
          if (window && !this.stopping) {
            window.placementResult = warning ?? 'Restored';
            this.audit.record('daemon', 'dashboard-placement', undefined,
              { window: id, outcome: window.placementResult }, undefined, 'daemon');
            this.publishDashboardWindows();
          }
        }
      }
    } finally {
      this.placementBatch?.stop();
      this.placementBatch = undefined;
      for (const id of ids) if (this.dashboardLayout.windows.get(id)?.state === 'opening') {
        this.dashboardLayout.close(id);
        this.layoutWarning(`Dashboard ${id} was not reopened.`);
      }
      this.restoringLayout = false;
      if (!this.stopping) {
        this.publishDashboardWindows();
        this.audit.record('daemon', 'dashboard-layout-restore', undefined, { windows: this.dashboardLayout.windows.size,
          warnings: this.dashboardLayout.warnings.length }, undefined, 'daemon');
      }
    }
  }

  private finishLayoutOperation(id: string, outcome: 'applied' | 'cancelled' | 'failed', reason?: string, publish = true): void {
    const operation = this.layoutOperations.get(id);
    if (!operation || operation.outcome !== 'pending') return;
    clearTimeout(operation.timer);
    operation.outcome = outcome;
    operation.reason = reason;
    if (outcome === 'cancelled') operation.cancelledGeneration = this.layoutPersonGeneration;
    if (operation.change.op === 'open' && outcome !== 'applied') {
      for (const [grant, window] of this.layoutGrants) if (window === operation.window) {
        this.layoutGrants.delete(grant);
        this.tokens.revokeDashboardGrant(grant);
      }
      this.layoutRedeemed.delete(operation.window);
      this.dashboardLayout.close(operation.window);
      if (operation.actor === 'daemon') this.layoutWarning(`Dashboard ${operation.window} was not reopened (${reason ?? outcome}).`);
    }
    if (operation.change.op === 'close' && outcome !== 'applied') {
      const target = this.dashboardWindows().find(window => window.id === operation.window);
      if (target) target.socket.send(JSON.stringify({ type: 'window-command', op: 'cancel-close', operationId: id,
        windowId: target.id, registration: this.dashboardWindowIds.get(target.socket)?.instance }));
    }
    this.audit.record(operation.actor, `dashboard-${operation.change.op}`, undefined,
      { operationId: id, window: operation.window, outcome, reason, revision: this.dashboardLayout.revision }, operation.caller,
      operation.actor === 'daemon' ? 'daemon' : operation.actor === 'dashboard' ? 'dashboard' : 'client');
    operation.done?.();
    if (publish) this.publishDashboardWindows();
  }

  private cancelLayoutOperations(reason: string): void {
    this.layoutPersonGeneration++;
    this.placementBatch?.stop();
    for (const [id, operation] of this.layoutOperations) if (operation.outcome === 'pending') this.finishLayoutOperation(id, 'cancelled', reason, false);
  }

  private beginLayoutOpen(change: DashboardChange, actor: string, caller?: string, id = `w-${randomUUID().replaceAll('-', '')}`): Promise<void> {
    this.dashboardLayout.reserve(id);
    return new Promise(resolve => {
      const operation = { change, actor, caller, window: id, outcome: 'pending' as const, done: resolve,
        timer: setTimeout(() => this.finishLayoutOperation(change.operationId, 'failed', 'registration-timeout'), 30_000).unref() };
      this.layoutOperations.set(change.operationId, operation);
      this.publishDashboardWindows();
      void this.openDashboardWindow(undefined, actor, id, () => this.layoutOperations.get(change.operationId)?.outcome === 'pending')
        .then(opened => { if (!opened) this.finishLayoutOperation(change.operationId, 'failed', 'launch-failed'); });
    });
  }

  private dashboardFocusTime(value: unknown): number {
    // Documents on this host report the focus event in epoch milliseconds.
    // A late registration can report the past, but cannot reserve a future turn.
    const now = performance.timeOrigin + performance.now();
    return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(now, value)) : 0;
  }

  private updateDashboardOffers(windows: { socket: WebSocket; pair: string }[]): void {
    for (const [id, previous] of this.dashboardTransferable) {
      const owner = windows.find(w => this.dashboardAssignments.get(w.pair)?.includes(id));
      const recipient = owner?.socket.protocol;
      const unchanged = recipient === undefined ? previous === undefined
        : typeof previous === 'string' && tokensEqual(previous, recipient);
      if (unchanged || (previous === null && windows.length === 0)) continue;
      this.dashboardTransferable.set(id, recipient);
      const session = this.manager.get(id);
      if (session) this.announceGeometry(id, session, { resync: false });
    }
  }

  private publishDashboardWindows(move?: { session: string; target: string; before?: string }): void {
    const windows = this.dashboardWindows();
    const roster = [...new Set(windows.map((window) => window.pair))];
    this.syncDashboardSessions();
    this.dashboardAssignments.clear();
    for (const window of windows) this.dashboardAssignments.set(window.pair, this.dashboardLayout.entries(window.id));
    this.dashboardDesignated = windows.find(window => window.id === this.dashboardLayout.designated)?.pair ?? null;
    const frame = JSON.stringify({ type: 'window-state', designated: this.dashboardDesignated,
      windows: roster, assignments: Object.fromEntries(this.dashboardAssignments),
      revision: this.dashboardLayout.revision, layout: this.readDashboardLayout(true), preparation: this.dashboardLayout.preparation,
      gestures: Object.fromEntries(windows.map(window => [window.pair, this.dashboardWindowIds.get(window.socket)!.gesture])),
      ...(move === undefined ? {} : { move }) });
    for (const window of windows) window.socket.send(frame);
    this.updateDashboardOffers(windows);
  }

  private dashboardFeedCurrent(ws: WebSocket): boolean {
    return this.tokens.verifyDashboardToken(this.dashboardSocketCredential.get(ws)) &&
      this.tokens.acceptsDashboardProof(dashboardProofFromProtocol(ws.protocol));
  }

  private retireDashboardSockets(): void {
    let changed = false;
    for (const [id, disconnected] of this.layoutDisconnects) {
      if (this.tokens.verifyDashboardToken(disconnected.credential)) continue;
      clearTimeout(disconnected.timer);
      this.layoutDisconnects.delete(id);
      this.dashboardLayout.close(id);
      this.audit.record('daemon', 'dashboard-close', undefined, { window: id, reason: 'credential-replaced' }, undefined, 'daemon');
      changed = true;
    }
    for (const ws of this.sockets) {
      const credential = this.dashboardSocketCredential.get(ws);
      if (credential !== undefined && !this.tokens.verifyDashboardToken(credential)) {
        const window = this.dashboardWindowIds.get(ws);
        if (window) {
          this.dashboardWindowIds.delete(ws);
          this.dashboardLayout.close(window.id);
          this.audit.record('daemon', 'dashboard-close', undefined, { window: window.id, reason: 'credential-replaced' }, undefined, 'daemon');
          changed = true;
        }
        this.liveDashboardEventSockets.delete(ws);
        if (ws.readyState === ws.OPEN) ws.close(1008, 'Dashboard access expired');
      }
    }
    if (changed) {
      this.cancelLayoutOperations('dashboard-credential-replaced');
      this.publishDashboardWindows();
    }
  }

  private retainSocketProof(ws: WebSocket, credential: string): DashboardProof | undefined {
    const proof = this.tokens.retainDashboardProof(dashboardProofFromProtocol(ws.protocol));
    if (proof === undefined) {
      ws.close(1008, 'Dashboard access expired');
      return undefined;
    }
    this.dashboardSocketCredential.set(ws, credential);
    ws.once('close', () => this.tokens.releaseDashboardProof(proof));
    return proof;
  }

  private trackSocketHeartbeat(ws: WebSocket, onMissedPong?: () => void): void {
    if (this.stopping) return;
    const intervalMs = this.options.dashboardHeartbeatIntervalMs ?? SOCKET_HEARTBEAT_INTERVAL_MS;
    const timeoutMs = this.options.dashboardHeartbeatTimeoutMs ?? SOCKET_HEARTBEAT_TIMEOUT_MS;
    this.socketHeartbeats.set(ws, startSocketHeartbeat(ws, intervalMs, timeoutMs, () => this.monotonic(), onMissedPong));
  }

  private attachDashboardSocket(ws: WebSocket, credential: string): void {
    const proof = this.retainSocketProof(ws, credential);
    if (proof === undefined) return;
    this.sockets.add(ws);
    this.dashboardEventSockets.add(ws);
    this.liveDashboardEventSockets.add(ws);
    this.dashboardWindowStartedAt = 0;
    this.lastActivity = Date.now();
    this.trackSocketHeartbeat(ws, () => {
      this.liveDashboardEventSockets.delete(ws);
      ws.terminate();
    });
    const unsubscribe = this.subscribeDashboardFeed((frame) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
    });
    ws.on('message', (raw) => {
      if (!this.dashboardFeedCurrent(ws) || this.stopping) return;
      let frame: unknown;
      try {
        const bytes = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer);
        // Window control frames are small: never parse anything larger.
        if (bytes.length > 4096) return;
        frame = JSON.parse(bytes.toString('utf8'));
      } catch { return; }
      if (typeof frame !== 'object' || frame === null) return;
      const claim = frame as { type?: unknown; id?: unknown; instance?: unknown; focusedAt?: unknown;
        target?: unknown; source?: unknown; session?: unknown; before?: unknown; continuity?: unknown;
        gesture?: unknown; canPlace?: unknown; placement?: unknown; operationId?: unknown; outcome?: unknown; slots?: unknown };
      const current = this.dashboardWindowIds.get(ws);
      if (current !== undefined) {
        const pair = this.dashboardPair(current);
        const gesture = typeof claim.gesture === 'number' && Number.isSafeInteger(claim.gesture) && claim.gesture > current.gesture;
        const humanChange = (): void => {
          if (gesture) current.gesture = claim.gesture as number;
          this.dashboardLayout.personChanged();
          this.cancelLayoutOperations('person-changed-layout');
        };
        if (claim.type === 'window-focus') {
          const at = claim.focusedAt === undefined ? performance.timeOrigin + performance.now() : claim.focusedAt;
          current.focused = Math.max(current.focused, this.dashboardFocusTime(at));
          this.dashboardDocumentFocus.set(proof, { id: current.id, focused: current.focused });
          this.dashboardLayout.focus(current.id, current.focused);
          this.publishDashboardWindows();
        } else if (claim.type === 'window-designate') {
          humanChange();
          this.dashboardLayout.designate(current.id);
          this.audit.record('dashboard', 'dashboard-designate', undefined, { window: current.id, revision: this.dashboardLayout.revision }, undefined, 'dashboard');
          this.publishDashboardWindows();
        } else if (claim.type === 'window-person' && gesture) {
          humanChange();
          this.publishDashboardWindows();
        } else if (claim.type === 'window-dismiss' && typeof claim.session === 'string') {
          const ended = this.manager.get(claim.session);
          if (ended?.exited && this.dashboardLayout.entries(current.id).includes(claim.session)) {
            humanChange();
            this.dashboardLayout.dismissEnded(claim.session);
            this.audit.record('dashboard', 'dashboard-dismiss', claim.session, { window: current.id, revision: this.dashboardLayout.revision }, undefined, 'dashboard');
            this.publishDashboardWindows();
          } else {
            this.audit.record('dashboard', 'refuse', undefined, { reason: 'invalid-dismiss', window: current.id }, undefined, 'dashboard');
          }
        } else if (claim.type === 'window-dismiss-recovery') {
          const dismissed = Array.isArray(claim.slots) && claim.slots.every(key => typeof key === 'string')
            ? this.dashboardLayout.dismissRecovery(current.id, claim.slots, id => this.dashboardPredecessor(id)) : 0;
          if (dismissed > 0) {
            this.audit.record('dashboard', 'dashboard-dismiss-recovery', undefined,
              { window: current.id, count: dismissed, revision: this.dashboardLayout.revision }, undefined, 'dashboard');
          } else {
            this.audit.record('dashboard', 'refuse', undefined, { reason: 'invalid-recovery-dismiss', window: current.id }, undefined, 'dashboard');
          }
          this.publishDashboardWindows();
        } else if (claim.type === 'window-place-result') {
          this.placementBatch?.receive(ws, claim);
        } else if (claim.type === 'window-placement') {
          if (this.placementBatch?.busy(ws)) return;
          const placement = placementSchema.safeParse(claim.placement);
          if (placement.success) {
            if (this.dashboardLayout.observe(current.id, placement.data, this.now())) this.audit.record('dashboard', 'dashboard-placement-observed', undefined,
              { window: current.id, positionKnown: placement.data.position !== null, displayKnown: placement.data.display !== null }, undefined, 'dashboard');
          }
          else this.audit.record('dashboard', 'refuse', undefined, { reason: 'invalid-placement', window: current.id }, undefined, 'dashboard');
        } else if (claim.type === 'window-command-result' && typeof claim.operationId === 'string') {
          const operation = this.layoutOperations.get(claim.operationId);
          if (operation?.outcome === 'cancelled' && operation.window === current.id && operation.registration === current.instance &&
              operation.change.op === 'close' && operation.closeDispatched && claim.outcome === 'closing') {
            operation.acknowledged = true;
            operation.acknowledgedAt = Date.now();
          }
          if (operation?.outcome === 'pending' && operation.window === current.id && operation.registration === current.instance && operation.change.op === 'close') {
            if (claim.outcome === 'ready' && current.gesture === operation.expectedGesture) {
              if (!operation.closeDispatched) {
                operation.closeDispatched = true;
                ws.send(JSON.stringify({ type: 'window-command', op: 'close', operationId: claim.operationId,
                  windowId: current.id, registration: current.instance, gestureSequence: current.gesture }));
              }
            } else if (claim.outcome === 'closing' && operation.closeDispatched) {
              operation.acknowledged = true;
              operation.acknowledgedAt = Date.now();
            }
            else this.finishLayoutOperation(claim.operationId, claim.outcome === 'cancelled' ? 'cancelled' : 'failed', 'browser-close-refused');
          }
        } else if (claim.type === 'window-move' && typeof claim.session === 'string' &&
            typeof claim.source === 'string' && typeof claim.target === 'string' &&
            (claim.source === pair || claim.target === pair) &&
            claim.session.length <= 100) {
          const open = this.dashboardWindows();
          const source = open.find(window => window.pair === claim.source);
          const target = open.find(window => window.pair === claim.target);
          if (!target || (!gesture && (!source || !this.dashboardLayout.entries(source.id).includes(claim.session)))) {
            if (gesture) { humanChange(); this.publishDashboardWindows(); }
            this.audit.record('dashboard', 'refuse', undefined, { reason: 'stale-window-move', window: current.id }, undefined, 'dashboard');
            ws.send(JSON.stringify({ type: 'window-person-refused' }));
            return;
          }
          humanChange();
          const anchor = typeof claim.before === 'string' && this.dashboardLayout.entries(target.id).includes(claim.before) ? claim.before : undefined;
          const applied = this.dashboardLayout.move(claim.session, target.id, anchor, gesture ? undefined : source!.id, false);
          this.audit.record('dashboard', applied ? 'dashboard-reorder' : 'refuse', claim.session,
            { source: source?.id, target: target.id, before: anchor, revision: this.dashboardLayout.revision }, undefined, 'dashboard');
          if (!applied) ws.send(JSON.stringify({ type: 'window-person-refused' }));
          this.publishDashboardWindows({ session: claim.session, target: claim.target,
            ...(anchor === undefined ? {} : { before: anchor }) });
        } else {
          this.audit.record('dashboard', 'refuse', undefined, { reason: 'invalid-window-control', window: current.id }, undefined, 'dashboard');
        }
        return;
      }
      if (claim.type !== 'window-register' || typeof claim.id !== 'string' || !windowIdSchema.safeParse(claim.id).success ||
          typeof claim.instance !== 'string' ||
          !/^[a-z0-9]+-[a-z0-9]+(?:-[1-9][0-9]*)?$/.test(claim.instance) ||
          claim.instance.length > 100) return;
      const reserved = this.layoutProofs.get(proof.token);
      const opening = [...this.layoutOperations.entries()].find(([, operation]) => operation.outcome === 'pending' &&
        operation.change.op === 'open' && operation.window === claim.id);
      if ((reserved !== undefined && (reserved !== claim.id || !opening)) ||
          (this.dashboardLayout.windows.get(claim.id)?.state === 'opening' && (!opening || reserved !== claim.id)) ||
          this.dashboardWindows().some(window => window.id === claim.id) || this.dashboardLayout.windows.size >= 256 && !this.dashboardLayout.windows.has(claim.id)) {
        this.audit.record('dashboard', 'refuse', undefined, { reason: 'window-registration', window: claim.id }, undefined, 'dashboard');
        ws.send(JSON.stringify({ type: 'window-registration-refused' }));
        ws.close(1008, 'Window registration refused');
        return;
      }
      this.layoutProofs.delete(proof.token);
      const reconnect = this.layoutDisconnects.get(claim.id);
      if (reconnect) { clearTimeout(reconnect.timer); this.layoutDisconnects.delete(claim.id); }
      if (!opening && !reconnect) this.cancelLayoutOperations('person-opened-window');
      const previous = this.dashboardDocumentFocus.get(proof);
      const focused = Math.max(previous?.id === claim.id ? previous.focused : 0, this.dashboardFocusTime(claim.focusedAt));
      this.dashboardWindowIds.set(ws, { id: claim.id, instance: claim.instance, focused, continuity: claim.continuity === true, gesture: 0 });
      this.dashboardDocumentFocus.set(proof, { id: claim.id, focused });
      this.dashboardLayout.register(claim.id, focused);
      const saved = this.dashboardLayout.windows.get(claim.id)?.placement;
      if (opening && reserved === claim.id && this.placementBatch && opening[1].actor === 'daemon' && saved &&
          claim.canPlace === true && (saved.position || saved.normalBounds)) {
        // Send before the first window-state. Early default bounds must not overwrite the saved target.
        const id = claim.id;
        this.placing = this.placementBatch.place(ws, saved, (observed, check) => {
          if (!this.stopping && this.dashboardWindowIds.get(ws)?.id === id) {
            this.dashboardLayout.observe(id, observed, this.now(), check);
          }
        });
      }
      if (opening) this.finishLayoutOperation(opening[0], 'applied');
      else this.audit.record('dashboard', 'dashboard-open', undefined, { window: claim.id, reconnect: reconnect !== undefined }, undefined, 'dashboard');
      this.publishDashboardWindows();
    });
    ws.on('close', () => {
      const windowClaim = this.dashboardWindowIds.get(ws);
      this.dashboardWindowIds.delete(ws);
      if (windowClaim !== undefined && !this.stopping) {
        const cancelledClose = [...this.layoutOperations.values()].find(operation => operation.change.op === 'close' &&
          operation.window === windowClaim.id && operation.registration === windowClaim.instance && operation.outcome === 'cancelled' && operation.acknowledged &&
          operation.acknowledgedAt !== undefined && Date.now() - operation.acknowledgedAt < 3_000 &&
          operation.reason === 'person-changed-layout' && operation.cancelledGeneration === this.layoutPersonGeneration);
        const closing = [...this.layoutOperations.entries()].find(([, operation]) => operation.outcome === 'pending' &&
          operation.change.op === 'close' && operation.window === windowClaim.id);
        const finish = (): void => {
          this.layoutDisconnects.delete(windowClaim.id);
          this.dashboardLayout.close(windowClaim.id);
          if (closing?.[1].acknowledged) this.finishLayoutOperation(closing[0], 'applied');
          else {
            this.cancelLayoutOperations('person-closed-window');
            this.audit.record('dashboard', 'dashboard-close', undefined, { window: windowClaim.id }, undefined, 'dashboard');
          }
          this.publishDashboardWindows();
        };
        if (cancelledClose) {
          // A close already accepted by a browser can race a person gesture in
          // another document. Recover the person's winning logical window once.
          cancelledClose.acknowledged = false;
          this.dashboardLayout.reopen(windowClaim.id);
          void this.beginLayoutOpen({ op: 'open', daemonInstanceId: this.instanceId, expectedRevision: this.dashboardLayout.revision,
            operationId: randomUUID() }, 'daemon', undefined, windowClaim.id);
        } else if (windowClaim.continuity && !closing?.[1].acknowledged && this.tokens.verifyDashboardToken(this.dashboardSocketCredential.get(ws))) {
          this.cancelLayoutOperations('dashboard-disconnected');
          this.dashboardLayout.disconnect(windowClaim.id);
          this.layoutDisconnects.set(windowClaim.id, { timer: setTimeout(finish, this.options.dashboardReconnectMs ?? 3_000).unref(),
            credential: this.dashboardSocketCredential.get(ws)! });
        } else finish();
        this.publishDashboardWindows();
      }
      unsubscribe();
      this.sockets.delete(ws);
      this.dashboardEventSockets.delete(ws);
      if (windowClaim !== undefined && ![...this.dashboardWindowIds.values()].some((other) =>
        other.id === windowClaim.id && other.instance === windowClaim.instance)) {
        const notice = JSON.stringify({ type: 'window-gone', ...windowClaim });
        for (const peer of this.dashboardEventSockets) {
          if (peer.readyState === peer.OPEN) peer.send(notice);
        }
      }
      this.liveDashboardEventSockets.delete(ws);
      if (this.dashboardEventSockets.size === 0) this.dashboardWindowStartedAt = 0;
      this.lastActivity = Date.now();
    });
    ws.on('error', () => {
      ws.close();
    });
  }

  private hasLiveDashboardSocket(): boolean {
    for (const ws of this.liveDashboardEventSockets) {
      if (ws.readyState === ws.OPEN) return true;
    }
    return false;
  }

  /** Send a JSON control message (TEXT frame) to every watcher of a session. */
  private broadcastControl(sessionId: string, control: Record<string, unknown>): void {
    const watchers = this.sessionSockets.get(sessionId);
    if (watchers === undefined) return;
    const message = JSON.stringify(control);
    for (const ws of watchers.keys()) {
      if (ws.readyState === ws.OPEN) ws.send(message);
    }
  }

  /**
   * Tell every watcher the current grid and who drives it, then hand each one
   * a snapshot at that size. Both halves matter: the frame moves their grid,
   * and the snapshot repaints it from the daemon's renderer rather than from
   * xterm's in-place reflow of what they had (§5).
   */
  private announceGeometry(
    sessionId: string,
    session: Session,
    options: { resync?: boolean; clientResize?: boolean; acceptedTakeId?: number } = {},
  ): void {
    // Leave time for a viewer resize to bounce back to the open episode's
    // grid before treating a different drawing as a new decision.
    const previousCols = this.promptGeometryGrace.get(sessionId)?.cols ?? this.promptObservedCols.get(session);
    if (options.resync !== false && previousCols !== undefined && previousCols !== session.cols &&
        !this.widerReads.get(sessionId)?.isTemporary()) {
      this.deferPromptGeometry(session, 'external');
    }
    for (const [ws, sync] of this.sessionSockets.get(sessionId) ?? []) {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ ...this.geometryFrame(session, ws),
          ...(options.clientResize ? { clientResize: true,
            layoutFence: this.dashboardLayouts.get(ws)?.realId ?? 0 } : {}),
          ...(ws === this.geometryController.get(sessionId) && options.acceptedTakeId !== undefined
            ? { acceptedTakeId: options.acceptedTakeId } : {}) }));
      }
      if (options.resync !== false) sync.resync();
    }
    this.updateFeedSession(sessionId);
  }

  private gridOfferedTo(id: string, ws: WebSocket): boolean {
    const recipient = this.dashboardTransferable.get(id);
    return (recipient === null || (recipient !== undefined && tokensEqual(recipient, ws.protocol))) &&
      this.dashboardCredentialOwner.has(id) && this.dashboardSocketCredential.has(ws) &&
      tokensEqual(this.dashboardCredentialOwner.get(id)!, this.dashboardSocketCredential.get(ws)!);
  }

  /** What one watcher is told about the grid, from its own point of view. */
  private geometryFrame(session: Session, ws: WebSocket): Record<string, unknown> {
    const reserved = this.dashboardSocketCredential.has(ws) && this.hasDashboardGeometryOwner(session.id);
    const controlled = this.hasGeometryController(session.id);
    return {
      type: 'geometry',
      choiceRevision: this.choiceRevision.get(session.id) ?? 0,
      controllerChoiceRevision: this.controllerChoiceRevision.get(session.id) ?? 0,
      explicitResizeRevision: this.explicitResizeRevision.get(session.id) ?? 0,
      ...(this.widerReads.get(session.id)?.isTemporary() ? { temporary: true } : {}),
      cols: session.cols,
      rows: session.rows,
      // The most a viewport may ask for (§5), with every frame: a page whose
      // window wants more can then size its text for the grid it will be
      // given, rather than proposing one it never will be.
      max: { cols: MAX_VIEWPORT_COLS, rows: MAX_VIEWPORT_ROWS },
      // An adopting dashboard must distinguish a fresh session from one
      // already taken in another window before scheduling its initial fit.
      owned: controlled || reserved,
      // Only a controller's explicit assignment handover offers its grid to
      // another dashboard pane while the old socket is closing.
      dashboardTransferable: this.gridOfferedTo(session.id, ws),
      control: session.geometryHeld
        ? 'held'
        : this.geometryController.get(session.id) === ws
          ? 'yours'
          : 'adopt',
    };
  }

  /** The viewer URL for a session, carrying a one-use grant. */
  private viewerUrlFor(sessionId: string, grant: string): string {
    return (
      `http://127.0.0.1:${String(this.port)}/view` +
      `?s=${encodeURIComponent(sessionId)}&vt=${grant}`
    );
  }

  /** The daemon's rendered state as viewer bytes: a wipe, then the rebuild. */
  private async snapshotForViewer(session: Session): Promise<string> {
    try {
      const state = await session.viewerState({
        scrollback: VIEWER_SNAPSHOT_SCROLLBACK_LINES,
      });
      return VIEWER_WIPE + state;
    } catch (error) {
      // The gate releases live bytes anyway; the viewer just misses this repaint.
      this.logger.warn('viewer snapshot failed', { id: session.id, error: String(error) });
      throw error;
    }
  }

  /**
   * Wire protocol: BINARY frames carry terminal bytes (snapshots, live mirror,
   * exit notice); TEXT frames are JSON control messages. Incoming text frames
   * are either JSON controls (resize) or bytes for the program: a person's
   * keystrokes, or the viewer's terminal answering the program
   * (terminalReports.ts). Incoming binary frames carry raw onBinary input.
   */
  private attachSocket(
    ws: WebSocket,
    session: Session,
    credential: SessionStreamCredential,
    options: { passive?: boolean; frozen?: { bytes: string; cols: number; rows: number };
      callerSession?: string } = {},
  ): void {
    const { readOnly } = credential;
    // A dashboard credential is always passive, whatever the query says.
    // Connecting does not make it the controller, and a resize is ignored
    // unless the frame says `take`. `drive=0` is that same opt-out for a
    // viewer or client socket. The query cannot turn a dashboard socket
    // into a driver.
    const passive = credential.kind === 'dashboard' || options.passive === true;
    // The audit actor is the credential that opened this socket, not the
    // route: `viewer` means the socket presented a viewer cookie (what a
    // viewer link's grant becomes when it is opened), `client` means the
    // same-user client token rode the query, and `dashboard` means the
    // dashboard cookie did. The actor names the credential, not the person
    // or program behind it.
    const actor = credential.kind;
    if (credential.kind === 'dashboard' &&
        this.retainSocketProof(ws, credential.dashboardToken) === undefined) return;
    this.sockets.add(ws);
    this.trackSocketHeartbeat(ws);
    let watchers = this.sessionSockets.get(session.id);
    if (watchers === undefined) {
      watchers = new Map();
      this.sessionSockets.set(session.id, watchers);
    }
    const sync = new ViewerSync(
      (bytes) => {
        if (ws.readyState === ws.OPEN) ws.send(Buffer.from(bytes, 'utf8'));
      },
      () => this.snapshotForViewer(session),
    );
    if (options.frozen === undefined) watchers.set(ws, sync);
    this.lastActivity = Date.now();
    this.audit.record(actor, 'ws-connect', session.id);

    // Who this session belongs to and what it is for. Sent before anything
    // else so the window is identifiable the instant it paints: with several
    // viewer windows open, an unlabelled one is indistinguishable from the
    // rest until you read its terminal content and infer.
    ws.send(
      JSON.stringify({
        type: 'identity',
        session: session.id,
        ...(session.answersTerminalQueries && { daemonAnswersQueries: true }),
        label: session.label,
        purpose: session.purpose,
        startedBy: session.startedBy,
        command: commandLine(session.command, session.args),
        // The page reflects this rather than deciding it: its own toggle is a
        // convenience, this is the daemon's answer (§4.1).
        readOnly,
        // A session stays reachable for fifteen minutes after its process
        // exits, and a viewer joining in that window is told so at once,
        // rather than shown a terminal that looks alive.
        exited: session.exited,
        exitCode: session.exitCode,
        // Likewise a session whose input has failed, before the viewer types.
        inputFailed: session.inputFailed,
      }),
    );

    // Settle geometry from the SERVER on connect, before the viewer decides
    // anything for itself. A viewer that fitted on open would resize the PTY
    // before it could learn whether it was entitled to. The frame below says
    // which of the three positions this viewer is in, so the choice is made
    // knowing the answer rather than raced against it.
    //
    // This MUST precede the snapshot below: the viewer writes snapshot bytes
    // into whatever grid it currently has, so sizing it afterwards reflows
    // content that was already laid out at the wrong width.
    //
    // Nobody driving, and free to be driven: this viewport picks it up, and
    // will propose a grid that fills its window. A read-only credential never
    // drives, because choosing the grid is a write. A dashboard credential
    // never picks it up by connecting, whatever the query says, and neither
    // does a `drive=0` socket. Neither inherits a controller that has left:
    // this is the only place a socket becomes the controller without sending
    // `take`. While a dashboard's grid is remembered for its absent socket,
    // a viewer or client socket follows it too, until a deliberate resize.
    if (
      credential.kind === 'dashboard' &&
      // The returning document can restore its grid while a release to a
      // different assignment belongs to that recipient alone.
      this.hasDashboardGeometryOwner(session.id) &&
      (!this.dashboardTransferable.has(session.id) || this.gridOfferedTo(session.id, ws)) &&
      tokensEqual(this.dashboardGeometryOwner.get(session.id)!, ws.protocol) &&
      !session.exited &&
      !this.hasGeometryController(session.id)
    ) {
      this.geometryController.set(session.id, ws);
      this.recordGeometryChoice(session.id, true);
      this.dashboardTransferable.delete(session.id);
      this.announceGeometry(session.id, session, { resync: false });
    } else if (
      !session.geometryHeld &&
      !readOnly &&
      !passive &&
      !this.hasGeometryController(session.id) &&
      !this.hasDashboardGeometryOwner(session.id)
    ) {
      this.geometryController.set(session.id, ws);
      this.recordGeometryChoice(session.id, true);
      this.dashboardGeometryOwner.delete(session.id);
      this.dashboardCredentialOwner.delete(session.id);
      this.dashboardTransferable.delete(session.id);
    }
    ws.send(JSON.stringify(options.frozen === undefined
      ? this.geometryFrame(session, ws)
      : { ...this.geometryFrame(session, ws), cols: options.frozen.cols, rows: options.frozen.rows }));

    // What the daemon renders, as the bytes that rebuild it (design §5). Not
    // a slice of the raw stream: a slice starts mid-frame, and a program that
    // only repaints what changed never puts the rest of its frame back. Every
    // agent CLI repaints that way once its chrome is up, and on Windows every
    // program does as ConPTY relays it. Live bytes queue behind the
    // snapshot in the gate.
    if (options.frozen !== undefined) {
      ws.send(Buffer.from(options.frozen.bytes, 'utf8'));
      ws.on('message', () => { this.lastActivity = Date.now(); });
      ws.on('close', () => {
        this.sockets.delete(ws);
        this.lastActivity = Date.now();
        this.audit.record(actor, 'ws-disconnect', session.id);
      });
      ws.on('error', (error) => {
        this.logger.warn('viewer socket error', { id: session.id, error: String(error) });
        ws.close();
      });
      return;
    }
    sync.resync();

    // Whoever was watching when the process exited got this notice on the
    // wire, and someone who arrives inside the fifteen-minute grace is owed
    // the same thing: without it the screen is just the program's last frame,
    // which looks exactly like a program that is still there. Delivered
    // AFTER the resync, so the gate holds it behind the snapshot instead of
    // letting the snapshot's wipe erase it.
    if (session.exited) {
      sync.deliver(session.fault === null ? exitNotice(session.exitCode) : `session ended: ${session.fault}`);
    }

    // A stall is announced once, at the moment it trips. Someone who opens the
    // viewer BECAUSE they were told a session is stuck arrives after
    // the only announcement, and is the exact person the badge is for. Replay the
    // current state to them.
    const held = this.promptStates.get(session.id);
    const stalled = session.getStalled();
    if (stalled !== undefined) ws.send(JSON.stringify({ type: 'session-stalled', stalled }));
    if (held?.alerted === true) {
      ws.send(
        JSON.stringify({
          type: 'prompt-stall',
          since: held.since,
          waitingMs: Date.now() - held.since,
          question: held.prompt.question,
          options: held.prompt.options,
          ...(held.prompt.selectedOption === undefined ? {} : { selectedOption: held.prompt.selectedOption }),
        }),
      );
    }

    const unsubscribeData = session.onData((data) => sync.deliver(data));
    this.updateFeedSession(session.id);
    const unsubscribeExit = session.onExit((exitCode) => {
      sync.deliver(session.fault === null ? exitNotice(exitCode) : `session ended: ${session.fault}`);
      // The notice is bytes on the terminal; the page needs a frame to change
      // its own state.
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'exited', exitCode,
          ...(session.fault === null ? {} : { fault: session.fault }) }));
      }
    });

    // A protocol error, such as a malformed frame or a reset mid-handshake,
    // is logged and closes the socket rather than escaping as an uncaught
    // exception. The close handler below does the bookkeeping either way.
    ws.on('error', (error) => {
      this.logger.warn('viewer socket error', { id: session.id, error: String(error) });
      ws.close();
    });

    /** Whether this socket has been told that the session's input has failed. */
    let toldInputFailed = false;
    const onViewerMessage = async (message: Buffer | string, isBinary: boolean): Promise<void> => {
      this.lastActivity = Date.now();
      const bytes = isBinary ? Buffer.from(message as Buffer) : null;
      const text = bytes === null ? (typeof message === 'string' ? message : message.toString('utf8')) : '';
      if (!isBinary) try {
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed === 'object' && parsed !== null &&
            (parsed as { type?: string }).type === 'release-grid') {
          // Only the current controller can give up a dashboard grid. Another
          // document with the same cookie cannot make a live controller yield.
          if (credential.kind === 'dashboard' && !session.exited && !session.geometryHeld &&
              this.geometryController.get(session.id) === ws) {
            const windows = this.dashboardWindows();
            const target = windows.find(({ pair }) => this.dashboardAssignments.get(pair)?.includes(session.id));
            if (target) this.dashboardTransferable.set(session.id, target.socket.protocol);
            else if (windows.length === 0) this.dashboardTransferable.set(session.id, null);
            this.announceGeometry(session.id, session, { resync: false });
          }
          return;
        }
        if (typeof parsed === 'object' && parsed !== null &&
            (parsed as { type?: string }).type === 'layout') {
          const notice = parsed as { layoutId?: unknown; eligible?: unknown; real?: unknown };
          if (credential.kind === 'dashboard' && this.dashboardFeedCurrent(ws) &&
              Number.isSafeInteger(notice.layoutId) && Number(notice.layoutId) > 0 &&
              typeof notice.eligible === 'boolean') {
            const id = Number(notice.layoutId);
            if (id > (this.dashboardLayouts.get(ws)?.id ?? 0)) {
              const prior = this.dashboardLayouts.get(ws);
              const real = notice.real === true;
              this.dashboardLayouts.set(ws, { id, realId: real ? id : (prior?.realId ?? 0),
                order: real ? this.nextGeometryOrder(session.id) : (prior?.order ?? 0),
                eligible: notice.eligible });
            }
          }
          return;
        }
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          (parsed as { type?: string }).type === 'resize'
        ) {
          const { cols, rows, take, acceptOffer, automatic, takeId, choiceRevision, layoutId } = parsed as {
            cols?: number; rows?: number; take?: unknown; acceptOffer?: unknown; automatic?: unknown;
            takeId?: unknown; choiceRevision?: unknown; layoutId?: unknown };
          const autoTake = automatic === true && take === true && acceptOffer !== true &&
            credential.kind === 'dashboard';
          const requestId = Number.isSafeInteger(takeId) && Number(takeId) > 0 ? Number(takeId) : undefined;
          const refuseAuto = (staleLayoutId = false): void => {
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ ...this.geometryFrame(session, ws),
              refusedTakeId: requestId, ...(staleLayoutId ? { staleLayoutId: true } : {}) }));
          };
          if (automatic === true && (!autoTake || requestId === undefined ||
              !Number.isSafeInteger(choiceRevision) || !Number.isSafeInteger(layoutId))) {
            refuseAuto();
            return;
          }
          // Fit, Enlarge, Focus and Restore are a resize that says `take`.
          // A passive socket's other resizes, including one a dashboard pane
          // sends because the window moved, are not that act: the grid stays,
          // nobody is handed it, and nothing is audited. Passivity is the
          // dashboard credential, or `drive=0` on a viewer or client socket.
          if (passive && take !== true) return;
          if (
            !readOnly &&
            typeof cols === 'number' &&
            typeof rows === 'number' &&
            Number.isInteger(cols) &&
            Number.isInteger(rows) &&
            cols >= 2 &&
            cols <= 1_000 &&
            rows >= 2 &&
            rows <= 500 &&
            !session.exited
          ) {
            if (session.geometryHeld) {
              // Held against viewports. Answer with the real grid so the page
              // stops proposing one it will never be given.
              if (autoTake) refuseAuto();
              else ws.send(JSON.stringify(this.geometryFrame(session, ws)));
              return;
            }
            const wanted = {
              cols: Math.min(cols, MAX_VIEWPORT_COLS),
              rows: Math.min(rows, MAX_VIEWPORT_ROWS),
            };
            if (autoTake) {
              try {
                let applied = false;
                let changedAtApply = false;
                let staleLayoutId = false;
                const shouldApply = (): boolean => {
                  if (session.geometryHeld || session.exited || ws.readyState !== ws.OPEN ||
                      !this.sessionSockets.get(session.id)?.has(ws) || !this.dashboardFeedCurrent(ws)) return false;
                  const layout = this.dashboardLayouts.get(ws);
                  if (Number(layoutId) !== (layout?.id ?? 0)) {
                    staleLayoutId = true;
                    return false;
                  }
                  if (layout?.eligible === false) return false;
                  const ownerPresent = this.hasGeometryController(session.id);
                  if (ownerPresent && this.geometryController.get(session.id) !== ws) return false;
                  const reserved = this.hasDashboardGeometryOwner(session.id);
                  if (reserved && this.geometryController.get(session.id) !== ws) return false;
                  const explicit = this.explicitResizeRevision.get(session.id) ?? 0;
                  if (explicit > (this.controllerChoiceRevision.get(session.id) ?? 0) &&
                      (layout?.order ?? 0) <= explicit) return false;
                  const current = this.choiceRevision.get(session.id) ?? 0;
                  if (Number(choiceRevision) !== current &&
                      !(layout !== undefined && layout.id === Number(layoutId) && layout.order > current)) return false;
                  changedAtApply = wanted.cols !== session.cols || wanted.rows !== session.rows;
                  return true;
                };
                const onApplied = (): void => {
                  applied = true;
                  const handedOver = this.geometryController.get(session.id) !== ws;
                  this.geometryController.set(session.id, ws);
                  this.dashboardGeometryOwner.set(session.id, ws.protocol);
                  this.dashboardCredentialOwner.set(session.id, credential.dashboardToken);
                  this.dashboardTransferable.delete(session.id);
                  this.recordGeometryChoice(session.id, true);
                  this.geometryEpoch.set(session.id, (this.geometryEpoch.get(session.id) ?? 0) + 1);
                  if (changedAtApply) this.audit.record(actor, 'resize', session.id, {
                    cols: wanted.cols, rows: wanted.rows, hold: false,
                  }, undefined, credential.kind);
                  if (changedAtApply || handedOver) this.announceGeometry(session.id, session,
                    { resync: changedAtApply, acceptedTakeId: requestId });
                  else ws.send(JSON.stringify({ ...this.geometryFrame(session, ws), acceptedTakeId: requestId }));
                };
                await session.resize(wanted.cols, wanted.rows,
                  { shouldApply, skipIfSame: true, onApplied });
                if (!applied) refuseAuto(staleLayoutId);
              } catch (error) {
                refuseAuto();
                if (!(error instanceof SessionProgramEndedError)) this.logger.warn('viewer resize failed', {
                  id: session.id, error: String(error),
                });
              }
              return;
            }
            if (!this.widerReads.has(session.id) && acceptOffer !== true) {
              let applied = false;
              let changedAtApply = false;
              const shouldApply = (): boolean => {
                if (session.geometryHeld || session.exited || ws.readyState !== ws.OPEN ||
                    !this.sessionSockets.get(session.id)?.has(ws)) return false;
                changedAtApply = wanted.cols !== session.cols || wanted.rows !== session.rows;
                return true;
              };
              const onApplied = (): void => {
                applied = true;
                const handedOver = this.geometryController.get(session.id) !== ws;
                this.geometryController.set(session.id, ws);
                this.recordGeometryChoice(session.id, true);
                this.dashboardTransferable.delete(session.id);
                this.geometryEpoch.set(session.id, (this.geometryEpoch.get(session.id) ?? 0) + 1);
                if (credential.kind === 'dashboard') {
                  this.dashboardGeometryOwner.set(session.id, ws.protocol);
                  this.dashboardCredentialOwner.set(session.id, credential.dashboardToken);
                } else {
                  this.dashboardGeometryOwner.delete(session.id);
                  this.dashboardCredentialOwner.delete(session.id);
                }
                if (changedAtApply) {
                  this.audit.record(actor, 'resize', session.id, {
                    cols: wanted.cols, rows: wanted.rows, hold: false,
                  }, undefined, credential.kind);
                  this.announceGeometry(session.id, session);
                } else if (handedOver) this.announceGeometry(session.id, session, { resync: false });
                else if (take === true) ws.send(JSON.stringify(this.geometryFrame(session, ws)));
              };
              try {
                if (wanted.cols !== session.cols || wanted.rows !== session.rows) {
                  await session.resize(wanted.cols, wanted.rows,
                    { shouldApply, skipIfSame: true, onApplied });
                } else {
                  await session.resizeIfCurrent(wanted.cols, wanted.rows, shouldApply,
                    () => onApplied(), true);
                }
                if (!applied && ws.readyState === ws.OPEN)
                  ws.send(JSON.stringify(this.geometryFrame(session, ws)));
              } catch (error) {
                if (error instanceof SessionProgramEndedError) return;
                this.logger.warn('viewer resize failed', { id: session.id, error: String(error) });
              }
              return;
            }
            try {
              const applied = await session.resizeIfCurrent(wanted.cols, wanted.rows,
                // A viewport that left while its take waited in the queue made
                // no lasting choice: skip it so the pending wider restore runs.
                () => !session.geometryHeld && !session.exited && ws.readyState === ws.OPEN &&
                  (acceptOffer !== true || this.gridOfferedTo(session.id, ws)) &&
                  (this.sessionSockets.get(session.id)?.has(ws) ?? false),
                (changed) => {
                  const handedOver = this.geometryController.get(session.id) !== ws;
                  // The controller change and epoch belong to the same queued
                  // act as the resize, before a queued wider restore can run.
                  this.geometryController.set(session.id, ws);
                  this.recordGeometryChoice(session.id, true);
                  this.dashboardTransferable.delete(session.id);
                  this.geometryEpoch.set(session.id, (this.geometryEpoch.get(session.id) ?? 0) + 1);
                  if (credential.kind === 'dashboard') {
                    this.dashboardGeometryOwner.set(session.id, ws.protocol);
                    this.dashboardCredentialOwner.set(session.id, credential.dashboardToken);
                  } else {
                    this.dashboardGeometryOwner.delete(session.id);
                    this.dashboardCredentialOwner.delete(session.id);
                  }
                  if (changed) {
                    this.audit.record(actor, 'resize', session.id, {
                      cols: wanted.cols, rows: wanted.rows, hold: false,
                    }, undefined, credential.kind);
                    this.announceGeometry(session.id, session);
                  } else if (handedOver) this.announceGeometry(session.id, session, { resync: false });
                  else if (take === true) ws.send(JSON.stringify(this.geometryFrame(session, ws)));
                }, true);
              if (!applied && ws.readyState === ws.OPEN) ws.send(JSON.stringify(this.geometryFrame(session, ws)));
            } catch (error) {
              // The program has ended (a viewer fitting its window while
              // looking at a dying session), and the session's exit follows
              // within about a second, with an `exited` frame to every
              // watcher. Nothing moved and nobody takes the grid, so nothing
              // is said: an answer would have a driving page whose window
              // does not fit the grid propose again at once, over and over
              // until the exit arrives.
              if (error instanceof SessionProgramEndedError) return;
              // Any other failure is logged rather than left to escape: an
              // exception from a WS handler would take the whole daemon down
              // via the uncaughtException path.
              this.logger.warn('viewer resize failed', {
                id: session.id,
                error: String(error),
              });
            }
          }
          return;
        }
      } catch {
        // Not JSON: bytes for the program, a person's keystrokes or the
        // viewer's terminal answering the program. Straight into the PTY
        // either way: shared typing is the point of the tool.
      }
      if (readOnly) {
        // A watch-only credential. Dropped silently and on the daemon's side:
        // the page has already been told it is read-only and disables its own
        // input, so anything arriving here is not a human mistyping.
        return;
      }
      if (session.exited) {
        // A session stays reachable for fifteen minutes after its process
        // exits, and input typed into that window is refused out loud, as the
        // HTTP path refuses it with a 409.
        // Told to this socket alone: the other watchers did not type it.
        if (ws.readyState === ws.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'input-refused',
              reason: 'exited',
              exitCode: session.exitCode,
            }),
          );
        }
        return;
      }
      if (session.inputFailed) {
        // The input pipe has failed (Windows): nothing typed reaches the
        // program, so nothing is written, audited or logged. This socket is
        // told once, and the page says so; the 409 on the HTTP path is the
        // same refusal.
        if (!toldInputFailed && ws.readyState === ws.OPEN) {
          toldInputFailed = true;
          ws.send(JSON.stringify({ type: 'input-refused', reason: 'input-failed' }));
        }
        return;
      }
      // write() is async, so a failure arrives as a rejection and never as a
      // synchronous throw: a try/catch here would be dead code. Not awaited:
      // this is the viewer's data handler and must stay responsive, and
      // the session interrupts a pending daemon submit and writes viewer
      // frames in the order they arrived.
      // (xterm hands us multi-character strings for pastes and escape
      // sequences, so this is not always one keystroke.) .catch keeps the exit
      // race, the session dying mid-write, from escaping as an unhandled
      // rejection.
      const mouseReport = bytes !== null && bytes.length === 6 && bytes[0] === 0x1b &&
        bytes[1] === 0x5b && bytes[2] === 0x4d;
      const report = bytes === null ? terminalReportBatchKind(text) : mouseReport ? 'mouse' : null;
      void (bytes === null
        ? session.write(text, { terminalReport: report !== null, humanInput: report === null })
        : session.writeBinary(bytes, { terminalReport: mouseReport })).catch((error: unknown) => {
        this.logger.warn('viewer input failed', {
          id: session.id,
          error: String(error),
        });
      });
      // The viewer's terminal answering the program, such as where the cursor
      // is or that the window gained focus, is written above like a keystroke
      // because the program asked for it. Nobody typed it, so it is audited
      // as a report and leaves the "last input" indicator alone (§4.5, §5).
      // Only reports allow opt-in content capture.
      if (report !== null) {
        this.audit.record(actor, 'report', session.id, {
          kind: report,
          chars: bytes?.length ?? text.length,
          ...(this.reload?.state.config.audit?.captureContent ? { data: bytes === null ? text : bytes.toString('latin1') } : {}),
        }, undefined, credential.kind);
        return;
      }
      this.audit.record(actor, 'input', session.id, {
        chars: bytes?.length ?? text.length,
      }, undefined, credential.kind);
      this.broadcastControl(session.id, { type: 'input-source', source: 'human' });
    };
    ws.on('message', (message: Buffer | string, isBinary: boolean) => {
      if (actor === 'dashboard' && ws.readyState !== ws.OPEN) return;
      this.callerContext.run(options.callerSession, () => {
        void onViewerMessage(message, isBinary).catch((error: unknown) => {
          this.logger.warn('viewer message failed', { id: session.id, error: String(error) });
        });
      });
    });

    ws.on('close', () => {
      this.callerContext.run(options.callerSession, () => {
        unsubscribeData();
        unsubscribeExit();
        sync.close();
        this.sockets.delete(ws);
        this.sessionSockets.get(session.id)?.delete(ws);
        this.updateFeedSession(session.id);
        // The grid stays where it is. A dashboard's grid stays remembered for
        // that dashboard document, which takes it back when it reconnects; any
        // other socket follows it until a deliberate resize. Otherwise the next
        // single-session viewport to arrive, or a `take`, picks it up. A
        // dashboard socket, and a `drive=0` socket, that is already connected
        // does not inherit it.
        if (this.geometryController.get(session.id) === ws) {
          this.geometryController.delete(session.id);
          this.recordGeometryChoice(session.id);
          this.announceGeometry(session.id, session, { resync: false });
        }
        this.lastActivity = Date.now();
        this.audit.record(actor, 'ws-close', session.id);
      });
    });
  }
}
