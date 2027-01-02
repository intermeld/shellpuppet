/**
 * One PTY session: process + renderer + lifecycle (design §2.4).
 *
 * The session owns the real PTY (ConPTY on Windows), keeps the headless
 * renderer current, serialises that renderer for viewers, tracks readiness
 * and kills the whole process tree on demand (design §3.1), not just the PTY
 * child.
 *
 * Shell wrapping happens HERE, after the caller has already made its policy
 * decision against the pre-wrap command (design §4.3). Callers pass
 * `goose session`; this module turns it into `cmd.exe /c goose session` on
 * Windows because direct ConPTY spawns of single-file binaries hang (§7).
 *
 * No stdout/stderr: logging via the injected Logger only (lint-enforced).
 */

import { agentResumeIds, hasAgentShellNoColor, moduleFor, programName } from '../agents/index.js';
import { framedComposerVisible, isSlashDraft } from '../agents/input.js';
import { clearedCommand, commandPanelOpened, slashCommand, slashSelection } from '../agents/slashCommand.js';
import { barCommandList, barCommandPresent } from '../agents/barCommand.js';
import { barSubmitPane, beforeBarSubmit } from '../agents/barNudge.js';
import { quotedBarPermission } from '../agents/opencode/prompts.js';
import { paneKey as mimoPaneKey, suggestionBeforeEdit as mimoSuggestionBeforeEdit, welcomePane } from '../agents/mimo/nudge.js';
import { mayShowProseTail } from '../agents/nudgeReading.js';
import { agyMailDraft } from '../agents/agy/nudge.js';
import { composerVisible as codexComposerVisible } from '../agents/codex/nudge.js';
import { musePasteWait } from '../agents/muse/nudge.js';
import { closedGrokRequest } from '../agents/grok/nudge.js';
import { keysOnly as hermesKeysOnly } from '../agents/hermes/panel.js';
import { HermesPanel } from '../agents/hermes/nudge.js';
import { grokView } from '../agents/grok/panel.js';
import { claudePanel, claudePanelPart } from '../agents/claude/panel.js';
import { completeClaudeQuestion } from '../agents/claude/prompts.js';
import { dimSuggestion, menuAnswerClosed, pasteNumbersBefore } from '../agents/claude/nudge.js';
import { reportingChunks } from './terminalReports.js';
import { MailReminder } from './mailReminder.js';
import { readLinuxProcessIdentity, readLinuxThreadCount } from './linuxProcess.js';
import { powerShellInputOwner } from './powerShellInputOwner.js';
import { acquireProcessNameReader } from './windowsProcessName.js';
import { INPUT_OCCUPIED, nudgeVerdict, NUDGE_QUIET_MS, OCCUPIED_OWN_LINE, UNCONFIRMED_OWN_LINE, unreadableInput } from './nudge.js';
import type { NudgeBlock } from './nudge.js';
import type { AgentModule, AgentSource, ProseWrap, QueueTranscript, RetainedDraftEdit } from '../agents/types.js';
import { validateStall, possibleStall, resolveSessionAgent, signatureForSession, stallTranscriptContent, stallTurnVisible, StallScreenCache, StallTracker } from './reasoning.js';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { childEnv, setEnvValue } from './environment.js';
import type { IPty } from 'node-pty';
import type { QueuedConsoleHost, SlowConsoleHostQuery, SpawnWindow } from './windowsConsoleHost.js';
import { ensureSpawnHelperExecutable, explainSpawnFailure, loadNodePty } from './nativePty.js';
import { POWERSHELL_PROMPT, ScreenRenderer } from './renderer.js';
import type { SerializeOptions, StyledLine } from './renderer.js';
import { commandLine } from './policy.js';
import type { PromptCellRow } from './promptText.js';
import { detectPrompt, createPromptReader, hasNudgePrompt, StalePromptGuard, supersededClaudeMenu } from './promptDetector.js';
import { canTypeQuestionAnswer } from './questionAnswer.js';
import { keyToBytes } from './keys.js';
import { waitFor } from './waiter.js';
import { readinessFor, trackReadiness, waitUntilReady } from './readiness.js';
import type { Readiness } from './readiness.js';
import type { WaiterInternals } from './waiter.js';
import type { WaitTarget } from './waiter.js';

import {
  canReadExitCode,
  ConptyReplies,
  conptyConnectionCancelled,
  conptyStartupOutput,
  listenForTerminalErrors,
  observeConptyStartError,
  recordedExitCode,
  releaseFailedStarts,
  releaseWindowsPtyPipes,
  temporaryResizeReady,
} from './windowsPtyStart.js';
import { observeSlowConsoleHostQuery, queueConsoleHostEnd, registerConsoleHostWindow } from './windowsConsoleHost.js';
import {
  DEFAULT_COLS,
  DEFAULT_ROWS,
  DEFAULT_SCROLLBACK,
  MAX_WAIT_TIMEOUT_MS,
  NULL_LOGGER,
  RESERVED_FEATURE_CREDENTIALS,
  SESSION_IDENTITY_ENV_NAMES,
  validResumeId,
} from './types.js';

type SubmitPaneKind = 'welcome' | 'draft' | 'command';

interface PromptFrame {
  inputRevision: number;
  resizeRevision: number;
  cells: readonly PromptCellRow[];
  styles?: readonly StyledLine[];
  width: number;
  height: number;
}

// Only the serialised daemon writer observes this cancellation. The viewer's
// bytes still use the same FIFO as every other PTY write.
export class PersonInputQueued extends Error {
  constructor(message?: string, readonly acceptedChars = 0) { super(message); }
}

class InputRequestCancelled extends Error {}

export class AutomaticInputHeld extends Error {
  constructor(readonly reason: 'plan-panel-open' | 'side-panel-open' | 'prompt-showing' | 'line-not-seen' | 'draft',
    readonly acceptedChars = 0) { super(reason); }
}

type MailEvent = 'nudge-typed' | 'nudge-submitted' | 'nudge-retried' | 'nudge-pending' | 'nudge-unconfirmed' |
  'nudge-expired' | 'nudge-pending-stale' | 'nudge-clear-sent' | 'nudge-released' | 'nudge-retired';
type MailConfirmed = (ids: string[], queued: boolean, readDuringPaste?: ReadonlySet<string>) => void;

/** A boolean keeps the original key. A proved Codex draft can select the key at submit time. */
type NudgeCheck = (screen: string, phase: 'before' | 'submit') => boolean | 'idle' | 'queue';

interface MailNudge {
  /** Recheck the selected parent notices before typing or submitting this line. */
  current?: (() => boolean) & { ids?: readonly string[] };
  finished?: (scope?: 'any' | 'all') => boolean;
  /** Every selected message left the inbox, and none of them was read. */
  leftWithoutRead?: () => boolean;
  report?: (event: MailEvent, queued: boolean, reason?: string) => void;
  line: string;
  ids: string[];
}
function collectBatchIds(batch: MailNudge | null | undefined, held: Set<string>): void {
  if (!batch) return;
  for (const id of batch.ids) held.add(id);
  for (const id of batch.current?.ids ?? []) held.add(id);
}

interface MailAttempt extends MailNudge {
  expiresAt: number;
  typedAtOutput: number;
  startedQueued: boolean;
  queued: boolean;
  editRevision: number;
  ptyWriteRevision: number;
  queuedInputVersion: number;
  placeholdersBefore?: ReadonlySet<string>;
  suggestionBeforePaste?: string;
  needsDraft: boolean;
  /** The retained editor has been cleared after Tab. Only its queue receipt still matters. */
  receiptOnly?: boolean;
  /** The bounded wait for a readable editor expired before a submit key was sent. */
  cleanupTimedOut?: boolean;
  /** The recipient saw these IDs while the first submit was still pending. */
  readDuringPaste?: Set<string>;
  /** A held attempt can observe a receipt without writing any more input. */
  observeOnly?: true;
  /** An approval covered the receipt after the busy submit key was written. */
  receiptMaskedByPrompt?: true;
  /** The viewer answered an Antigravity approval before the first submit key. */
  interruptedPaste?: true;
  /** A release also invalidates any writer that still holds this attempt. */
  released?: true;
  lastKey?: { output: number; draftSeen: boolean; exact?: boolean; retried: boolean; repaintUntil?: number; receiptBefore?: boolean;
    idleTurn?: { prompt?: string; receiptUntil: number; interrupted?: true; running?: boolean };
    busyEnter?: { settleUntil: number; transcript: QueueTranscript } };
  /** One checked Enter after expiry, with a bounded interval for its repaint. */
  expiredRetry?: { output: number; until: number };
  cancelled?: { clearOutput?: number; restored?: true };
  pendingReason?: string;
  onPaint?: () => void;
  audited: boolean;
}
// An expired line may carry an invisible character that Claude Code received
// from terminal input. Only its recovery comparison ignores these characters;
// normal typing and submission still require the unmodified renderer view.
/* eslint-disable no-control-regex -- recovery must recognise control bytes retained in a rendered row. */
const EXPIRED_INVISIBLE = /[\p{Default_Ignorable_Code_Point}\x00-\x08\x0b-\x1f\x7f-\x9f]/u;
const EXPIRED_INVISIBLE_ALL = /[\p{Default_Ignorable_Code_Point}\x00-\x08\x0b-\x1f\x7f-\x9f]/gu;
/* eslint-enable no-control-regex */

function withoutExpiredInvisible(line: StyledLine): StyledLine {
  if (!EXPIRED_INVISIBLE.test(line.text)) return line;
  const visibleTo = (end: number) => line.text.slice(0, end).replace(EXPIRED_INVISIBLE_ALL, '').length;
  return { ...line, text: line.text.replace(EXPIRED_INVISIBLE_ALL, ''),
    spans: line.spans.map(span => ({ ...span, from: visibleTo(span.from), to: visibleTo(span.to) }))
      .filter(span => span.to > span.from) };
}

/** A first idle Enter waits only for the recipient. An expired busy Enter follows its queue path. */
function firstIdleTurn(attempt?: MailAttempt) {
  return attempt?.expiredRetry ? undefined : attempt?.lastKey?.idleTurn;
}

function submittedBusyMail(attempt: MailAttempt): boolean {
  return attempt.queued && (attempt.lastKey?.busyEnter !== undefined || attempt.receiptMaskedByPrompt === true) &&
    !attempt.cancelled?.restored;
}

function mailReceiptDeadline(attempt: MailAttempt): number {
  const turn = attempt.lastKey?.idleTurn;
  return turn && (turn.running || attempt.expiredRetry) ? turn.receiptUntil : attempt.expiresAt;
}

type MailNudgeResult = { outcome: 'wait' | 'unknown'; reason?: string; acceptedChars?: number } | { outcome: 'done' } |
  { outcome: 'sent'; ids: string[]; queued: boolean; readDuringPaste?: ReadonlySet<string> } |
  { outcome: 'unconfirmed'; ids: string[]; queued: boolean };

function blockedMail(reason: NudgeBlock | undefined): MailNudgeResult {
  const unknown = reason === 'input-box-not-found' || reason === 'input-box-cursor-outside';
  return { outcome: unknown ? 'unknown' : 'wait', reason };
}

export class MailNudgeWriteError extends Error {
  constructor(readonly typedChars: number, cause: unknown) {
    super('Writing the mailbox nudge failed.', { cause });
  }
}

export type NudgeAbortReason = 'line-not-seen' | 'other-input-arrived' | 'screen-changed' |
  'prompt-showing' | 'plan-panel-open' | 'side-panel-open' | 'stalled' | 'schedule-changed' | 'session-ended' | 'route-changed';
type NudgeAbort = { reason: NudgeAbortReason; acceptedChars?: number };
import type {
  Logger,
  ScreenSnapshot,
  SessionEnvMode,
  SessionExit,
  SessionOptions,
  SessionSummary,
  StartReadyResult,
  StallState,
  WaitCondition,
  WaitOptions,
  WaitResult,
} from './types.js';

/**
 * Hard cap on `taskkill`. Without it a wedged kill never calls back, so
 * `kill()` never resolves, `killAll()` never resolves and daemon shutdown
 * never completes. The daemon then becomes an immortal, undiscoverable
 * process the user can only end via Task Manager.
 *
 * **Why 30 s.** On a real Qoder CLI tree (78 descendants, because it spawns
 * an MCP-server fleet) `taskkill /T /F` took **5,433 ms**. A cap tighter than
 * a normal kill cuts the walk short and leaves the tree to the `pty.kill()`
 * fallback below, the path that cannot reach console-detached descendants.
 * The cap exists to bound the wedged case, not to be tighter than the normal
 * case.
 */
export const TREE_KILL_TIMEOUT_MS = 30_000;

/** Quote one literal argument for the Windows C runtime's argv parser. */
export function windowsArgument(arg: string): string {
  let result = '"';
  let backslashes = 0;
  for (const character of arg) {
    if (character === '\\') {
      backslashes++;
    } else if (character === '"') {
      result += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      result += '\\'.repeat(backslashes) + character;
      backslashes = 0;
    }
  }
  return result + '\\'.repeat(backslashes * 2) + '"';
}

/**
 * How long a kill waits for node-pty's deferred program creation (Windows):
 * the pid is 0 from the spawn until the output worker has connected and the
 * program exists. node-pty gives the connection up after five seconds of its
 * own and reports an exit instead, so this bound is never what ends the wait:
 * either the pid arrives, or the session does.
 */
const PROGRAM_PID_WAIT_MS = 8_000;
/** Only a Windows socket close without a code needs the other exit notification. */
const CONPTY_EXIT_GRACE_MS = 50;
const CONPTY_WORKER_TIMEOUT = 'Timed out waiting for ConPTY output worker';

/** What a `taskkill` run reported when it did not simply succeed. */
export interface TreeKillFailure {
  /** Our timeout fired and `taskkill` was terminated mid-walk. */
  timedOut: boolean;
  exitCode: number | string | null;
  elapsedMs: number;
}

/**
 * Tree-kill processes with one `taskkill /T /F` run (Windows). Resolves with
 * null on success and with what went wrong otherwise; never rejects.
 */
export type TreeKiller = (pids: readonly number[]) => Promise<TreeKillFailure | null>;

/**
 * One `taskkill` run for any number of trees. Every run enumerates every
 * process on the machine before it kills anything, and that is most of its
 * cost. Measured on a Windows machine running about 2,700 processes: 9 to
 * 13 s for one lone process; thirty concurrent runs, one per session, each
 * overran the 30 s cap; one run given all thirty pids took 10 s. So daemon
 * shutdown kills every tree in one run (`SessionManager.killAll`).
 */
export const taskkillTrees = (pids: readonly number[], timeoutMs = TREE_KILL_TIMEOUT_MS): Promise<TreeKillFailure | null> =>
  new Promise((resolve) => {
    const startedAt = Date.now();
    execFile(
      'taskkill',
      ['/T', '/F', ...pids.flatMap((pid) => ['/PID', String(pid)])],
      // A line of output per process killed, descendants included.
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (error) => {
        resolve(
          error
            ? {
                // Node also kills a child whose output overruns maxBuffer. Only
                // our timeout counts here, so that case is excluded explicitly:
                // Node 22 leaves `killed` off it, but that is its detail, not a
                // promise.
                timedOut: error.killed === true && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
                exitCode: error.code ?? null,
                elapsedMs: Date.now() - startedAt,
              }
            : null,
        );
      },
    );
  });

/**
 * Very large input is written to the PTY in chunks of this size, with
 * WRITE_CHUNK_DELAY_MS between them (see Session.write), but ONLY when the app
 * has not enabled bracketed paste (see PASTE_START below).
 *
 * The threshold is deliberately well above a normal prompt. Chunking exists for
 * the OS limit underneath: a terminal's input buffer is finite (4 KB in
 * canonical mode on Linux), so one multi-kilobyte write to a line-buffered
 * program genuinely can be truncated. Below the threshold nothing changes, so
 * ordinary typing and single keys are untouched.
 */
const WRITE_CHUNK_CHARS = 1024;
const WRITE_CHUNK_DELAY_MS = 8;
export { MUSE_SUBMIT_DELAY_MS } from '../agents/index.js';
/** Time between a nudge's body and submit key when the module needs no longer pause. */
export const NUDGE_SUBMIT_DELAY_MS = 150;
/** How long a nudge may wait after that pause for the program to paint its line. */
export const NUDGE_SUBMIT_WAIT_MS = 2000;
const NUDGE_SUBMIT_POLL_MS = 50;
const MAIL_CLEANUP_MS = 2000;
/** Maximum time to wait for an ambiguous paste or queue receipt across scans. */
const MAIL_PENDING_MS = 30_000;
/** The slowest observed Enter-to-inbox interval was 88 s. Bound even a stuck running turn. */
const MAIL_RUNNING_RECEIPT_MS = 180_000;
export { UNCONFIRMED_OWN_LINE };
const MAIL_RECOVERY_MS = 10 * 60_000;
/** A signal can be pending until Linux next schedules its target. Observe exit, with a bound. */
const ROOT_EXIT_VERIFY_MS = 1000;
/** How long ordinary input may still be buffered behind an empty composer. */
const RECENT_INPUT_MS = 10_000;
/** Leave time for a separate Enter and the editor's reply. */
const UNSENT_DELAY_MS = 30_000;
const MAX_UNSENT_CHARS = 16_384;

interface TypedDraft {
  body: string;
  placeholders: ReadonlySet<string> | null;
  written: number;
  since?: number;
}
/** A 500 ms agent redraw still has time to reach the renderer. Silent keys cannot hold a caller indefinitely. */
const VIEWER_REDRAW_WAIT_MS = 750;
/** Rows at the foot of the screen that hold a composer, its frame and its footer. */
const COMPOSER_BLOCK_ROWS = 5;
/** A horizontal rule or frame edge drawn around a composer. */
const COMPOSER_RULE = /^\s*[─━┌╭└╰][^\n]*[─━]{10,}/u;

/**
 * The composer block: from the rule or frame edge above the composer to the
 * foot of the screen. Agents draw a rule (or frame edge) above and below their
 * composer, so the block starts at the second rule from the bottom. A running
 * turn repaints its spinner and timer above that rule, not in the block.
 * Without two rules, the last few non-blank rows stand in.
 */
function composerBlockKey(rows: readonly string[]): string {
  const rules: number[] = [];
  for (let i = rows.length - 1; i >= 0 && rules.length < 2; i--) {
    if (COMPOSER_RULE.test(rows[i] ?? '')) rules.push(i);
  }
  if (rules.length === 2) return rows.slice(rules[1]).join('\n').trimEnd();
  return rows.filter((row) => row.trim() !== '').slice(-COMPOSER_BLOCK_ROWS).join('\n');
}

/** Let the program repaint its composer before deciding whether Enter landed. */
const TYPED_SUBMIT_SETTLE_MS = 300;
const TYPED_SUBMIT_WAIT_MS = 2_000;
// Checking the Windows console starts helper processes. Give each phase its
// own allowance so process startup cannot consume the prompt or echo wait.
const POWERSHELL_OWNER_WAIT_MS = 10_000;
const POWERSHELL_PROGRAMS = new Set(['pwsh', 'powershell']);
const SHELL_PROGRAMS = new Set([...POWERSHELL_PROGRAMS, 'cmd', 'sh', 'bash', 'zsh', 'fish', 'dash', 'ash', 'ksh', 'csh', 'tcsh', 'nu']);
/** Shell prompts a launch command is typed at before an agent starts. */
const SHELL_PROMPTS: readonly RegExp[] = [
  POWERSHELL_PROMPT,
  /^[A-Za-z]:\\[^>]*>$/u, // cmd.exe: D:\work>
  /^\S*[@:~/]\S*[$#%]$/u, // POSIX: user@host:~/work$
];
/**
 * A paste placeholder proves this body only when no input was written and nothing
 * was painted for this long before it: an earlier paste cannot still be pending.
 */
const TYPED_PLACEHOLDER_SETTLE_MS = 1_000;
const MENU_ANSWER_WAIT_MS = 1_000;

/** One typed request, including any existing composer retry. */
interface SubmitReceipt {
  before: string;
  queueVersion?: number;
  acceptedKeys: number;
}

export interface TypedWriteResult {
  before: string;
  submitted?: boolean;
  submitRetried: boolean;
  message?: string;
  /** Internal accounting for a marked request. */
  submitApplied?: boolean;
  submitReason?: 'agent-input-not-focused' | 'agent-submit-unsupported';
  plainSubmitSent?: boolean;
  commandSubmitted?: boolean;
  /** A menu digit closed the question, so no Enter was sent. */
  answerAccepted?: boolean;
  /** Accepted input in UTF-16 code units, including any submit keys actually written. */
  inputBytes?: number;
  /** A viewer edit or a screen check stopped the write before it reached the PTY in full. */
  writeWithheld?: 'other-input-arrived' | AutomaticInputHeld['reason'];
  warning?: string;
}

/** Raw and key callers have no structured result in which to report a withheld write. */
function requireCompleteWrite(result: TypedWriteResult): TypedWriteResult {
  if (result.writeWithheld === 'other-input-arrived') throw new PersonInputQueued(result.message, result.inputBytes);
  if (result.writeWithheld) throw new AutomaticInputHeld(result.writeWithheld, result.inputBytes);
  return result;
}

const lineNotSeen = 'The typed text was not seen in the composer; Enter was not sent.';
const shellEchoTimeout = 'Timed out waiting for the complete shell echo. Enter was withheld.';
const shellOwnerTimeout = 'The program reading the input could not be checked in time. Enter was not sent.';
const requestCancelled = 'The input request was cancelled. Enter was not sent.';
const submitUnconfirmed = 'Submit key sent; the composer did not confirm submission.';
const interruptedBeforeBody = 'Other input arrived before the typed text was written. The write was withheld.';
const otherInputArrived = 'Other input arrived after the typed text; Enter was not sent.';

function questionOpenMessage(text: string): string {
  const key = text.trim().toLowerCase();
  if (key !== '' && keyToBytes(key) !== null) return `A question is open. Use terminal_key with ${key}.`;
  return 'A question is open. Type a displayed answer, use terminal_key, or answer in the viewer.';
}

/** Retain the legacy screen inference, while marked input makes no unproved acceptance claim. */
export function submitOutcome(written: TypedWriteResult, honest = false) {
  if (written.writeWithheld) return { outcome: 'withheld', reason: written.writeWithheld } as const;
  if (written.plainSubmitSent || written.commandSubmitted || written.answerAccepted) return { outcome: 'submitted' } as const;
  // The legacy positive field is a screen inference, not a correlated acceptance event.
  if (!honest && written.submitted === true) return { outcome: 'submitted' } as const;
  if (written.submitted === false && !written.submitRetried) {
    if (written.message === lineNotSeen) return { outcome: 'withheld', reason: 'line-not-seen' } as const;
    if (written.message === shellEchoTimeout) return { outcome: 'withheld', reason: 'shell-echo-timeout' } as const;
    if (written.message === shellOwnerTimeout) return { outcome: 'withheld', reason: 'shell-owner-timeout' } as const;
    if (written.message === requestCancelled) return { outcome: 'withheld', reason: 'request-cancelled' } as const;
    if (written.message === interruptedBeforeBody || written.message === otherInputArrived) {
      return { outcome: 'withheld', reason: 'other-input-arrived' } as const;
    }
  }
  return { outcome: 'unconfirmed' } as const;
}

/**
 * Bracketed paste (DEC private mode 2004). A TUI that enables it is telling us
 * it wants multi-character input delivered as ONE paste event rather than as a
 * stream of keystrokes, and every real terminal obliges.
 *
 * This matters because chunking and TUIs are actively incompatible. Sent in
 * chunks, a 1,079-character prompt reached Qoder's input box with only its
 * TAIL, while a raw-mode PTY sink received all 1,315 bytes of a
 * marker-bracketed probe across two chunks, front marker and tail marker both
 * present. So the bytes always arrive, and it is the receiving widget that
 * discards everything before the last burst. Chunking a TUI's input is
 * how the loss happens.
 *
 * So: track what the app asks for (it emits `ESC[?2004h` / `ESC[?2004l` on its
 * output stream) and match it. Bracketed paste on → wrap and write once, no
 * chunking, no delay. Off → the OS-limit chunking above still applies, because
 * a line-buffered program has no paste concept and a 4 KB write really can be
 * cut.
 */
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const PASTE_MODE_ON = '\x1b[?2004h';
const PASTE_MODE_OFF = '\x1b[?2004l';
/** DECTCEM: tracked because xterm's serialisation omits it. See viewerState(). */
const CURSOR_HIDE = '\x1b[?25l';
const CURSOR_SHOW = '\x1b[?25h';
/** A full terminal reset (RIS) and a soft one (DECSTR): both show the cursor. */
const TERMINAL_RESET = '\x1bc';
const SOFT_RESET = '\x1b[!p';

/**
 * Whether the cursor is hidden after this chunk of program output, given
 * whether it was before. The LAST transition in the chunk wins (a TUI
 * re-asserts its modes on every redraw). A reset counts as showing, because
 * both kinds show the cursor (see TERMINAL_RESET).
 */
export function cursorHiddenAfter(scan: string, current: boolean): boolean {
  const hide = scan.lastIndexOf(CURSOR_HIDE);
  const show = Math.max(
    scan.lastIndexOf(CURSOR_SHOW),
    scan.lastIndexOf(TERMINAL_RESET),
    scan.lastIndexOf(SOFT_RESET),
  );
  if (hide === -1 && show === -1) return current;
  return hide > show;
}

/**
 * Whether bracketed paste (DEC 2004) is on after this chunk of program
 * output, given whether it was before. The twin of `cursorHiddenAfter`, and
 * for the same reason: the emulator the daemon mirrors turns the mode OFF on
 * a reset, so this scan does too. In @xterm/headless both RIS (`ESC c`) and
 * DECSTR (`ESC [ ! p`) reach `CoreService.reset()`, which puts the DEC
 * private modes back to their defaults, where bracketed paste is false.
 *
 * After a reset the program does not expect paste markers, and would read
 * `ESC[200~` and `ESC[201~` around a long write as literal input. The last
 * transition in the chunk wins, as above: a TUI re-asserts its modes on
 * every redraw.
 */
export function bracketedPasteAfter(scan: string, current: boolean): boolean {
  const on = scan.lastIndexOf(PASTE_MODE_ON);
  const off = Math.max(
    scan.lastIndexOf(PASTE_MODE_OFF),
    scan.lastIndexOf(TERMINAL_RESET),
    scan.lastIndexOf(SOFT_RESET),
  );
  if (on === -1 && off === -1) return current;
  return on > off;
}
/** One short of the longest mode sequence: enough to rejoin any split of one. */
const MODE_SCAN_TAIL_CHARS = PASTE_MODE_ON.length - 1;

// Bundled ConPTY reads LF as Ctrl+Enter. Give it the Win32 Ctrl+J down
// and up events so it can apply the program's current keyboard mode,
// including any request for key releases.
const CTRL_J = '\x1b[74;36;10;1;8;1_\x1b[74;36;10;0;8;1_';
const LITERAL_LF = '\x1b[0;0;10;1;0;1_';

class ConptyInput {
  private pasting = false;
  private matched = 0;

  constructor(private readonly pty: IPty) {}

  write(data: string): void {
    let { pasting, matched } = this;
    let output = '';
    let start = 0;
    for (let i = 0; i < data.length; i++) {
      const ch = data[i]!;
      // Write each piece immediately. Only the match position crosses
      // writes, so a lone Escape never waits for the next key.
      const marker = pasting ? PASTE_END : PASTE_START;
      if (ch === marker[matched]) {
        if (++matched === marker.length) {
          pasting = !pasting;
          matched = 0;
        }
        continue;
      }
      matched = ch === '\x1b' ? 1 : 0;
      // Even if the paste never ends, CR must still reach the host as Enter.
      if (ch !== '\n') continue;

      // A character with no virtual key stays literal. A release would
      // repeat it in modes that report both events. Keep CRLF together
      // as text, but never merge separate Enter and Ctrl+J presses.
      const literal = pasting || data[i - 1] === '\r';
      output += data.slice(start, i) + (literal ? LITERAL_LF : CTRL_J);
      start = i + 1;
    }
    this.pty.write(output + data.slice(start));
    this.pasting = pasting;
    this.matched = matched;
  }
}

/**
 * A command that cannot be started as given: a bare name not on PATH, a path
 * that is not an executable file, or on Windows a script started without the
 * shell. A caller error, mapped to 400.
 */
export class CommandNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandNotFoundError';
  }
}

/**
 * The Windows build number of an `os.release()` string (`10.0.19045` → 19045),
 * or 0 when the string names none.
 */
export function windowsBuildNumber(release: string): number {
  const parts = /(\d+)\.(\d+)\.(\d+)/.exec(release);
  return parts === null ? 0 : Number(parts[3]);
}

/**
 * The first Windows build node-pty 1.2.0 supports, as its own README states.
 * The first Windows release above it is Windows 10 version 1903. node-pty
 * 1.2.0 removed its winpty fallback, so a session cannot start below this.
 */
export const CONPTY_MINIMUM_BUILD = 18309;

/**
 * A start on a Windows build below the ConPTY floor of node-pty 1.2.0, which
 * has no winpty fallback for older builds. A caller error, mapped to
 * 400: nothing about the daemon is wrong, and the message names the floor.
 */
export class WindowsWithoutConPTYError extends Error {
  constructor(build: number) {
    super(
      `This Windows build (${String(build)}) is older than the ConPTY support in node-pty 1.2.0 needs: ` +
        `Windows 10 version 1903 or later (build ${String(CONPTY_MINIMUM_BUILD)} at least) is required to start a session.`,
    );
    this.name = 'WindowsWithoutConPTYError';
  }
}

/**
 * Input for a session whose input pipe has failed (Windows): refused, because
 * written it would be lost. The daemon answers it with a 409.
 */
export class SessionInputFailedError extends Error {
  constructor(id: string, cause: Error) {
    super(
      `Session ${id}'s input pipe has failed (${String(cause)}), so input cannot reach its program. ` +
        'Kill the session and start it again.',
      { cause },
    );
    this.name = 'SessionInputFailedError';
  }
}

/**
 * Input or a resize can be refused before the final exit announcement.
 * The daemon answers with the same 409 as for an ended session.
 */
export class SessionProgramEndedError extends Error {
  constructor(
    readonly sessionId: string,
    readonly exitCode: number | null,
    operation: 'input' | 'resize' = 'resize',
  ) {
    super(operation === 'input' ? `Session ${sessionId} exited while input was being written.`
      : exitCode === null
        ? `Cannot resize session ${sessionId}: it has ended or is being killed.`
        : `Cannot resize session ${sessionId}: its program has exited (code ${String(exitCode)}).`);
    this.name = 'SessionProgramEndedError';
  }
}

export class TemporaryResizeNotReadyError extends Error {
  constructor() {
    super('A wider read cannot resize this Windows terminal before its first output. Try again after it prints.');
    this.name = 'TemporaryResizeNotReadyError';
  }
}

/**
 * Resolve a command to a concrete executable path before spawning directly
 * (`shell: false`). Necessary on **every** platform, for different reasons:
 *
 * - **Windows:** node-pty does not search PATH at all, and fails with a bare
 *   `File not found:` naming nothing.
 * - **POSIX:** this is worse, because `pty.spawn` of a nonexistent command
 *   *succeeds*. execvp fails inside the forked child, the parent never learns
 *   and the caller gets a healthy-looking session that is silently dead. An
 *   agent would then wait out its full timeout for output that can never
 *   arrive.
 *
 * Resolving up front turns both into an immediate, actionable error.
 *
 * On Windows the file found must be a program Windows starts as one: an
 * `.exe` or a `.com`. A batch file (`.bat`, `.cmd`) is refused, because
 * Windows would hand it to cmd.exe with the arguments quoted for a program's
 * parser, which cmd reads by different rules. A `.ps1` or an extensionless
 * script is refused too. A path whose file name contains `:` names an
 * alternate data stream and is refused before anything is opened. A command
 * that contains a path separator and is not absolute is resolved from the
 * session's working directory, and that absolute path is what is checked and
 * what is started.
 */

/**
 * Whether a Windows path's file name names an alternate data stream.
 * The last path component holds the stream (`run.cmd:payload.exe`). A drive
 * prefix (`C:`) is never in that component, so `C:\dir\app.exe` and the
 * drive-relative `C:app.exe` are false. Strings only: nothing is opened.
 */
export function windowsCandidateNamesStream(candidate: string): boolean {
  return path.win32.basename(candidate).includes(':');
}

function resolveExecutable(command: string, platform: NodeJS.Platform, cwd: string): string {
  const isWindows = platform === 'win32';

  const usable = (candidate: string): boolean => {
    try {
      if (!fs.statSync(candidate).isFile()) return false;
      if (!isWindows) fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  // On Windows a bare name usually needs a PATHEXT suffix; try suffixed forms
  // first unless the caller already supplied one.
  const extensions = isWindows
    ? (process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((e) => e !== '')
    : [];
  const candidatesFor = (base: string): string[] => {
    if (!isWindows) return [base];
    const alreadyExtended = extensions.some((e) =>
      base.toLowerCase().endsWith(e.toLowerCase()),
    );
    return alreadyExtended
      ? [base, ...extensions.map((e) => base + e)]
      : [...extensions.map((e) => base + e), base];
  };

  const explicitPath = /[\\/]/.test(command) || (isWindows && /^[a-z]:/i.test(command));
  // A relative command that names a path is taken from the session's cwd, so
  // the file checked is the file started. A drive-relative command (`D:app.exe`,
  // `D:dir\app.exe`) keeps its drive and is not rewritten. A bare name is found
  // on PATH.
  const rooted =
    /[\\/]/.test(command) && !path.isAbsolute(command) && !(isWindows && /^[a-z]:/i.test(command))
      ? path.resolve(cwd, command)
      : command;
  const searchBases = explicitPath
    ? [rooted]
    : (process.env['PATH'] ?? '')
        .split(path.delimiter)
        .filter((d) => d !== '')
        .map((dir) => path.join(dir, command));

  const described = (candidate: string): string =>
    candidate === command ? command : `${command} (${candidate})`;

  for (const base of searchBases) {
    for (const candidate of candidatesFor(base)) {
      // Before the file is opened: a stream's stat would succeed and report
      // a file, and a name ending in `.exe` would then pass the suffix check.
      if (isWindows && windowsCandidateNamesStream(candidate)) {
        throw new CommandNotFoundError(
          `Not a program Windows can start directly: ${described(candidate)}. ` +
            `With shell:false (--no-shell) a path whose file name contains ':' names an ` +
            `alternate data stream, and that is refused. The command must be an .exe or .com file.`,
        );
      }
      if (!usable(candidate)) continue;
      if (isWindows && !/\.(exe|com)$/i.test(candidate)) {
        throw new CommandNotFoundError(
          `Not a program Windows can start directly: ${described(candidate)}. With shell:false (--no-shell) ` +
            `the command must be an .exe or .com file. Drop shell:false to run it through the ` +
            `shell, or give its interpreter as the command and the file as an argument.`,
        );
      }
      return candidate;
    }
  }

  const shown = rooted === command ? command : `${command} (${rooted})`;
  throw new CommandNotFoundError(
    explicitPath
      ? `Not an executable file: ${shown}.`
      : `Command not found on PATH: ${command}. Give an absolute path, or drop ` +
        `shell:false (--no-shell) and let the shell wrapper resolve it.`,
  );
}

export interface SessionDeps {
  monotonicNow?: () => number;
  onUnsentCleared?: (session: Session) => void;
  /** Actual grid changes, including those parsed from terminal output. */
  onReportResize?: (session: Session) => void;
  /** Windows console ownership probe override for isolated PTY tests. */
  powerShellInputOwner?: typeof powerShellInputOwner;
  /** Shared with the manager until each queued mail operation settles, even after session removal. */
  activeMailIds?: Set<ReadonlySet<string>>;
  /** Pending-body quiet period override for tests. */
  pendingNudgeSettleMs?: number;
  /** Identity allocated by the daemon for this session. */
  identity?: { token: string; instanceId: string; cliPath: string; home?: string | (() => string) };
  /** A retry retains the identity resolved by its first start attempt. */
  resolvedAgent?: { agent: string; agentSource: AgentSource };
  logger?: Logger;
  /** Platform override, for tests only. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /**
   * Windows release override (`os.release()`), for tests only. Defaults to
   * the real one, whose build number decides the ConPTY floor.
   */
  osRelease?: string;
  /**
   * How long a kill waits for the deferred program's pid, for tests only.
   * Defaults to `PROGRAM_PID_WAIT_MS`.
   */
  pidWaitMs?: number;
  /** Environment hygiene mode (design §4.6). Defaults to `DEFAULT_SESSION_ENV`. */
  sessionEnv?: SessionEnvMode;
  /** Start-time decision to omit inherited NO_COLOR from passthrough. */
  omitInheritedNoColor?: boolean;
  /** Windows tree killer override, for tests only. Defaults to `taskkillTrees`. */
  treeKiller?: TreeKiller;
  /**
   * Console-host queue, for tests only. Defaults to the real queue.
   * A session calls it only when `platform` is Windows.
   */
  queueConsoleHostEnd?: (item: QueuedConsoleHost) => void;
  /** Window registration override, for tests only. */
  registerConsoleHostWindow?: (id: string, window: SpawnWindow, platform: NodeJS.Platform) => void;
  /** Internal second attempt: the retry log already names this session. */
  retryAttempt?: boolean;
  /** PTY spawn, for tests only. Defaults to node-pty. No process is started. */
  spawn?: (
    file: string,
    args: string[] | string,
    options: {
      name: string;
      cols: number;
      rows: number;
      cwd: string;
      env: Record<string, string | undefined>;
    },
  ) => IPty;
}

/**
 * A session gets the clean baseline unless the configuration says otherwise
 * (ADR-008): the daemon's environment is whatever the client that auto-started
 * it had, so passing it on would hand that client's secrets to every session.
 */
export const DEFAULT_SESSION_ENV: SessionEnvMode = 'clean';

export { setEnvValue as setSessionEnvValue } from './environment.js';

/**
 * The minimal functional variable set for `sessionEnv: "clean"`: enough for
 * shells and ordinary programs to work, without the daemon's secrets. Windows
 * needs rather more scaffolding than POSIX to be usable at all: the standard
 * variables below carry no secrets, and toolchains such as MSBuild, the .NET
 * SDK, PowerShell modules and Git for Windows look for them. POSIX keeps the
 * locale, without which terminal programs lose UTF-8.
 */
const CLEAN_ENV_KEYS: Record<'win32' | 'posix', string[]> = {
  win32: [
    'PATH',
    'PATHEXT',
    'SYSTEMROOT',
    'SYSTEMDRIVE',
    'COMSPEC',
    'WINDIR',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'USERNAME',
    'HOMEDRIVE',
    'HOMEPATH',
    'APPDATA',
    'LOCALAPPDATA',
    'PROGRAMFILES',
    'PROGRAMDATA',
    'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE',
    'PROCESSOR_IDENTIFIER',
    'PROCESSOR_LEVEL',
    'PROCESSOR_REVISION',
    'OS',
    'ProgramFiles(x86)',
    'ProgramW6432',
    'CommonProgramFiles',
    'CommonProgramFiles(x86)',
    'CommonProgramW6432',
    'ALLUSERSPROFILE',
    'PUBLIC',
    'COMPUTERNAME',
    'USERDOMAIN',
    'USERDOMAIN_ROAMINGPROFILE',
    'LOGONSERVER',
    'PSModulePath',
    'NoDefaultCurrentDirectoryInExePath',
  ],
  posix: ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR'],
};

// Words that mark a variable name as holding a credential. A name is split into
// words at underscores, at lower-to-upper case changes and before the last
// capital of a run of capitals, so `PAYMENT_API_KEY`, `GithubToken`, `GHToken`,
// `S3Key` and `SSH_AUTH_SOCK` match while `MAX_TOKENS`, `PWD` and
// `GIT_AUTHOR_NAME` do not. A word ending in one of CREDENTIAL_SUFFIXES matches
// too, for names written as one word (`GITHUBTOKEN`, `PGPASSWORD`). The list is
// advisory: a name need say nothing of what it holds (`DATABASE_URL`), which is
// why sessions start clean rather than relying on it.
const CREDENTIAL_WORDS = new Set([
  'KEY',
  'KEYS',
  'APIKEY',
  'TOKEN',
  'SECRET',
  'SECRETS',
  'PASSWORD',
  'PASSWORDS',
  'PASSWD',
  'PASS',
  'PW',
  'PASSPHRASE',
  'CREDENTIAL',
  'CREDENTIALS',
  'CREDS',
  'COOKIE',
  'AUTH',
  'AUTHORIZATION',
  'BEARER',
  'JWT',
  'PAT',
  'SAS',
  'DSN',
  'WEBHOOK',
]);
const CREDENTIAL_SUFFIXES = [
  'TOKEN',
  'SECRET',
  'PASSWORD',
  'PASSWD',
  'PASSPHRASE',
  'APIKEY',
  'ACCESSKEY',
  'SECRETKEY',
  'PRIVATEKEY',
];

function looksLikeCredential(name: string): boolean {
  return name
    // A lookahead, not `([A-Z]+)([A-Z][a-z])`: that backtracks quadratically on
    // a long run of capitals, and a name can be as long as the environment.
    .replace(/([A-Z])(?=[A-Z][a-z])/g, '$1_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase()
    .split(/_+/)
    .some((word) => CREDENTIAL_WORDS.has(word) || CREDENTIAL_SUFFIXES.some((suffix) => word.endsWith(suffix)));
}

/**
 * The names (never the values) of variables in `source` whose names look like
 * credentials, sorted: part of what `passthrough` would hand every session.
 */
export function credentialShapedNames(source: NodeJS.ProcessEnv = process.env): string[] {
  return Object.keys(source)
    .filter((name) => source[name] !== undefined && source[name] !== '')
    .filter(looksLikeCredential)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Build the PTY environment for a session. Variable-name matching is
 * case-insensitive on every platform: Windows environment names are, and a
 * list in the configuration means the same wherever the daemon runs.
 *
 * An explicit allowlist is the CLEAN baseline plus the listed names: a bare
 * list would strip system scaffolding that processes need to start at all
 * (verified: node.exe aborts in CSPRNG initialisation without `SystemRoot` on
 * Windows), and "functional minimum plus exactly what you name" is the intent
 * of the mode: naming secrets in, not naming plumbing.
 *
 * `passed` is the session's own variables from the client that started it
 * (`SessionOptions.env`), set on top of whatever the mode gave. On Windows a
 * passed name replaces the inherited variable of the same name in any case,
 * rather than sitting beside it as a second copy.
 *
 * A name reserved for a connected feature's credential (ADR-007) is never
 * carried, whichever mode is in force: `passthrough` copies the daemon's
 * environment and a list mode can name anything, so the filter has to sit
 * here rather than in one caller. The session identity names and home are also
 * removed from `passed`; the daemon assigns fresh values to each session.
 */
export function buildSessionEnv(
  mode: SessionEnvMode,
  platform: NodeJS.Platform,
  source: NodeJS.ProcessEnv = process.env,
  passed: Record<string, string> = {},
  reserved: ReadonlySet<string> = RESERVED_FEATURE_CREDENTIALS,
  omitInheritedNoColor = hasAgentShellNoColor(source, platform),
): Record<string, string> {
  const env: Record<string, string> = {};
  // Session-owned names are reserved in every casing. Windows also reads
  // other reserved names without case; elsewhere those names are exact.
  const isReserved = (name: string): boolean =>
    [...SESSION_IDENTITY_ENV_NAMES].some((entry) => entry.toUpperCase() === name.toUpperCase()) ||
    (platform === 'win32'
      ? [...reserved].some((entry) => entry.toUpperCase() === name.toUpperCase())
      : reserved.has(name));
  if (mode === 'passthrough') {
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined && !isReserved(key)
        && !(omitInheritedNoColor && (platform === 'win32' ? key.toUpperCase() : key) === 'NO_COLOR')) env[key] = value;
    }
  } else {
    const baseline = CLEAN_ENV_KEYS[platform === 'win32' ? 'win32' : 'posix'];
    const wanted = new Set(
      (mode === 'clean' ? baseline : [...baseline, ...mode]).map((k) => k.toUpperCase()),
    );
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined && wanted.has(key.toUpperCase()) && !isReserved(key)) {
        env[key] = value;
      }
    }
  }
  const overrides = Object.fromEntries(Object.entries(passed).filter(([name]) => !isReserved(name)));
  // The channel switch belongs to the launch which supplied it. A daemon started
  // by an outside chair must not opt later passthrough sessions in by inheritance.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'SHELLPUPPET_MAILBOX_CHANNEL') delete env[key];
  }
  return childEnv(platform, env, overrides, { TERM: 'xterm-256color', COLORTERM: 'truecolor' });
}

/** A deferred release can outlive the session and its terminal buffers. */
function consoleHostLogger(logger: Logger, window: SpawnWindow): QueuedConsoleHost['log'] {
  return (level, message, meta) => logger[level](message, { ...meta, window });
}

export class Session implements WaitTarget {
  readonly id: string;
  label: string;
  /** False while the label is only the command or profile default. */
  labelExplicit: boolean;
  readonly role: 'chair' | 'delegate';
  /** What this session is for, for the human watching it. */
  readonly purpose: string;
  /** The audit actor that started it: set by the daemon, not by the body. */
  readonly startedBy: string;
  parent: string | undefined;
  parentKind: 'session' | 'claim' | undefined;
  parentRevision = 1;
  readonly starter: string | undefined;
  readonly launchOrigin: SessionOptions['launchOrigin'];
  /** The pre-wrap command as given by the caller. */
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  /** The agent it was started as, which chooses how its screen is read. */
  readonly launchProfile: SessionOptions['launchProfile'];
  private inheritedResumeIds: readonly string[] = [];
  private observedResumeId?: string;
  private observedFileResumeId?: string;
  readonly agent: string;
  readonly agentSource: AgentSource;
  private readonly agentModule: AgentModule | undefined;
  private readonly promptReader: ReturnType<typeof createPromptReader>;
  readonly createdAt: Date;

  private readonly pty: IPty;
  private readonly renderer: ScreenRenderer;
  private readonly logger: Logger;
  private readonly platform: NodeJS.Platform;
  private readonly powerShellOwner?: (deadline: number, knownShell?: number, beforeSnapshot?: () => void) => Promise<number | undefined>;
  private processNames?: ReturnType<typeof acquireProcessNameReader>;
  private readonly endConsoleHost: (item: QueuedConsoleHost) => void;
  private readonly registerConsoleHost: (id: string, window: SpawnWindow, platform: NodeJS.Platform) => void;
  private readonly spawnPty: SessionDeps['spawn'];
  private readonly treeKiller: TreeKiller;
  /** How long a kill waits for the deferred program's pid (a test seam). */
  private readonly pidWaitMs: number;
  /** Set once a wait for the program's pid has run out (`programPid`). */
  private programWaitExpired = false;
  /** Whether the program has bracketed paste (DEC 2004) enabled. See PASTE_START. */
  private bracketedPaste = false;
  /**
   * Whether the most recent `write` took the bracketed-paste branch.
   * A program that enabled bracketed paste can still report
   * no markers, and from outside the two causes cannot be told apart: we
   * wrapped and the transport stripped the markers off the input (ConPTY
   * can), or the write raced ahead of the flag. This says which.
   */
  lastWriteWrapped: boolean | null = null;
  /** Trailing output kept so a mode sequence split across PTY reads is still seen. */
  private modeScanTail = '';
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(exitCode: number | null) => void>();
  private readonly readyListeners = new Set<() => void>();
  private readonly stallListeners = new Set<(state: StallState | undefined) => void>();
  private readonly stallTracker = new StallTracker();
  private stallState: StallState | undefined;
  private stallTimer: NodeJS.Timeout | null = null;
  private stallScheduled: Promise<void> | null = null;
  private stallNextCheck = 0;
  private stallContent: string | undefined;
  private stallValidatedContent: string | undefined;
  private stallTranscript: string | undefined;
  private stallValidatedTranscript: string | undefined;
  private stallValidationPending = false;
  // One second covers the measured delayed ConPTY growth redraws under load.
  // Only a new geometry change can renew it; output and duplicate requests cannot.
  private stallResizeUntil = 0;
  // The PTY size last accounted for, so a size we requested is not counted
  // again when the PTY reports it with the program's first later output.
  private stallPtyCols = 0;
  private stallPtyRows = 0;
  readonly sessionEnvMode: SessionEnvMode;
  private readonly stallScreen = new StallScreenCache();
  private readonly stallInk: ReturnType<ScreenRenderer['watchForeground']> | undefined;

  /** Whether the program has hidden the cursor (DECTCEM off), carried to viewers. */
  private cursorHidden = false;
  /** Serialises write() so chunked writes cannot interleave. See write(). */
  private writeChain: Promise<void> = Promise.resolve();
  private inputVersion = 0;
  private ptyWriteRevision = 0;
  private outputVersion = 0;
  private outputAtViewerInput?: number;
  private viewerEchoPending = false;
  /** The last viewer edit, retained while its draft remains visible. */
  private viewerEdit?: { at: number; realAt: bigint; output: number; composer: string | undefined; submitted: boolean };
  private composerUnknown = false;
  private readonly composerWarnings = new Set<string>();
  private readonly viewerRedrawWaiters = new Set<AbortController>();
  private lastPanelHold?: 'plan-panel-open' | 'side-panel-open';
  private outputBeforeClear?: number;
  private unconfirmedNudge?: MailAttempt;
  /** A timed-out attempt may still own the untouched editor until it is cleared. */
  private expiredMail?: MailAttempt & { releaseAt: number; clearOutput?: number;
    lastEdit?: RetainedDraftEdit & { ptyWriteRevision: number } };
  /** An idle Enter owns a receipt deadline and a hold, never a right to edit the terminal. */
  private idleMailHold?: { attempt: MailAttempt; since: number };
  /** A busy Enter with no receipt can have queued the body out of sight. */
  private busyMailHold?: { attempt: MailAttempt; since: number };
  /** An abandoned input slot cannot write when the preceding operation eventually finishes. */
  private mailSlotTimedOut = false;
  /** A TUI can restore a submitted line when its turn ends. Only the last untouched body is ours. */
  private lastMail?: MailAttempt;
  private lastMailBody?: { attempt: MailAttempt; heldSince?: number };
  /** The released paste can explain an obstruction without retaining its attempt. */
  private releasedMailBody?: Pick<MailAttempt, 'line' | 'editRevision' | 'ptyWriteRevision'>;
  /** An observed inbox read survives editor cleanup until the serial delivery callback runs. */
  private inboxReceipt?: { attempt: MailAttempt; ids: Set<string>; readDuringPaste?: ReadonlySet<string> };
  private readonly activeMailIds?: SessionDeps['activeMailIds'];
  private confirmedMailVersion = 0;
  /** Non-empty input from a person or nudge, excluding terminal reports. */
  private promptInputRevision = 0;
  reportInputRevision = 0;
  reportResizeRevision = 0;
  private viewInput?: { from: number; to: number };
  private navigationInput?: { from: number; to: number };
  /** Every queued PTY write, including terminal reports, preserves submit ordering. */
  private writeQueueVersion = 0;
  private inputQueueVersion = 0;
  /** A scheduled prompt whose guarded write has yet to clear. */
  private scheduleDraft: string | null = null;
  /** A late Codex echo can still belong to the aborted write when the viewer takes over. */
  private schedulePaste?: { outputBeforeBody: number; bodyInputVersion: number; ptyWriteRevision: number };
  private scheduleName?: string;
  private deliveryAbort?: { source: 'schedule' | 'nudge'; name?: string } & NudgeAbort;
  private writingSchedule = false;
  private pendingTurnSubmitted = false;
  private pendingTurnBusy = false;
  private codexRunningTurn = false;
  private pendingQuietSince = 0;
  private readonly pendingClock = () => performance.now();
  private readonly pendingNudgeSettleMs: number;
  private screenRevision = 0;
  private nudgeComposerKey = '';
  private nudgeComposerSince = 0;
  private submissionsQueued = 0;
  private submitGuard?: AbortController & { hermesPanel?: HermesPanel };
  private ownerCheck?: AbortController;
  /** Queue position of a typed write that has sent Enter and is only checking its repaint. */
  private confirmingTypedWrite?: Promise<void>;
  /** Queued human input; terminal reports keep FIFO order but never cancel Enter. */
  private queuedHumanInputFrames = 0;
  /** Why the input pipe failed (Windows), once it has: input is refused from then on. */
  private inputFailure: Error | null = null;
  private readonly conptyReplies?: ConptyReplies;
  private readonly conptyInput?: ConptyInput;
  private lastChange = Date.now();
  private barBefore?: ReturnType<typeof beforeBarSubmit>;
  private hermesDrawnAt = 0;
  /** One direct write owns this reading until its submit guard releases the queue. */
  private submitPane?: {
    kind: SubmitPaneKind;
    key: string | undefined;
    since: number;
    /** Last output compared, and the output that last changed the pane. */
    observed: number;
    revision: number;
    settled?: number;
    folded?: boolean;
    label?: { row: number; from: number; to: number };
  };
  private proseWrap?: ProseWrap;
  /** When typing or a nudge was last accepted, excluding terminal reports. */
  private lastInputAt = 0;
  private pasteWindowEnd = 0;
  private recentInputUntil = 0;
  /** Sticky: the rendered screen has shown something at least once. */
  private painted = false;
  /**
   * The last input written, for the waiter's echo guard. Memory only, never
   * logged: §4.5 keeps keystroke content out of the audit trail, and this
   * is one string overwritten by the next write.
   */
  private lastInputData: string | null = null;
  /** Only an uninterrupted sequence of text writes can extend the same draft. */
  private unsentText?: { text: string; ends: number[]; revision: number; placeholders: ReadonlySet<string> | null };
  /** Separate from the edit guard above. A failed Enter can leave this draft in place. */
  private typedDraft?: TypedDraft;
  private readonly draftClock: () => number;
  private readonly onUnsentCleared?: SessionDeps['onUnsentCleared'];
  /** Which prompt the last input answered, and whether it has since gone. */
  private readonly stalePrompts = new StalePromptGuard();
  private exitedFlag = false;
  private exitedAtValue: number | null = null;
  private exitCodeValue: number | null = null;
  private unknownCode = false;
  private closingOutput?: Promise<void>;
  private rendererFault: string | null = null;
  private conptyStartError: Error | null = null;
  private conptyStartCancelled?: boolean;
  /** The tree kill under way for a program whose session ended with no exit code. */
  private endingProgram: Promise<void> | null = null;
  private readyFlag: boolean;
  private readyReasonValue: SessionSummary['readyReason'] = 'not-tracked';
  private readonly startupReadiness: Readiness | undefined;
  private readyPromptRevision = '';
  private readyPromptShowing = false;
  /** A prompt can settle on an unchanged grid; observing that transition invalidates readiness. */
  private observedPromptSignature: string | null = null;
  private promptObservationRevision = 0;
  private geometryHeldFlag: boolean;
  private killPromise: Promise<void> | null = null;
  private consoleHostSettlement: Promise<boolean | SlowConsoleHostQuery> | null = null;
  /**
   * Times taken immediately before and after the spawn, on Windows. ConPTY
   * creates the console host during that call. Null on any other platform.
   */
  private consoleHostWindow: SpawnWindow | null = null;
  /** The end has been queued once. A kill and an exit must not queue it twice. */
  private consoleHostQueued = false;

  constructor(id: string, options: SessionOptions, deps: SessionDeps = {}) {
    this.id = id;
    this.draftClock = deps.monotonicNow ?? (() => performance.now());
    this.onUnsentCleared = deps.onUnsentCleared;
    this.command = options.command;
    this.args = options.args ?? [];
    this.cwd = path.resolve(options.cwd ?? '.');
    this.label = options.label ?? options.command;
    this.labelExplicit = options.labelExplicit ?? options.label !== undefined;
    this.launchProfile = options.launchProfile;
    this.role = (options.parent === undefined || options.launchProfile !== undefined) && options.role === 'chair' ? 'chair' : 'delegate';
    this.purpose = options.purpose ?? '';
    this.startedBy = options.startedBy ?? 'unknown';
    this.parent = options.parent;
    this.parentKind = options.parentKind;
    this.starter = options.starter;
    this.launchOrigin = options.launchOrigin;
    const resolved = deps.resolvedAgent ?? resolveSessionAgent(options.agent, options.command);
    this.agent = resolved.agent;
    this.agentSource = resolved.agentSource;
    this.agentModule = moduleFor(this.agent);
    // Refuse an unsupported wait before allocating a renderer or a terminal.
    const readiness = readinessFor(options, this.agentModule);
    this.startupReadiness = readiness;
    this.promptReader = createPromptReader(this.agent);
    this.createdAt = new Date();
    this.logger = deps.logger ?? NULL_LOGGER;
    this.platform = deps.platform ?? process.platform;
    const shell = programName(this.command);
    if (this.platform === 'win32' && POWERSHELL_PROGRAMS.has(shell)) {
      const probe = deps.powerShellInputOwner ?? powerShellInputOwner;
      this.powerShellOwner = (deadline, knownShell, beforeSnapshot) => probe(this.pty.pid, shell, options.shell ?? true,
        deadline, this.ownerCheck?.signal, knownShell, beforeSnapshot, this.processNames?.read);
    }
    this.treeKiller = deps.treeKiller ?? taskkillTrees;
    this.endConsoleHost = deps.queueConsoleHostEnd ?? queueConsoleHostEnd;
    this.registerConsoleHost = deps.registerConsoleHostWindow ?? registerConsoleHostWindow;
    this.activeMailIds = deps.activeMailIds;
    this.spawnPty = deps.spawn;
    this.pidWaitMs = deps.pidWaitMs ?? PROGRAM_PID_WAIT_MS;
    this.pendingNudgeSettleMs = deps.pendingNudgeSettleMs ?? 30_000;

    // node-pty 1.2.0 is ConPTY-only on Windows: the winpty fallback is gone,
    // so a build below the ConPTY floor cannot start anything. Refused here,
    // with the floor named, rather than deep inside ConPTY as a bare
    // "Cannot launch conpty".
    // The real release is read only on a real Windows host: a test that
    // simulates Windows elsewhere (`platform`) would otherwise read a POSIX
    // kernel version as build 0. A test of the floor passes `osRelease`.
    const release = deps.osRelease ?? (process.platform === 'win32' ? os.release() : undefined);
    if (this.platform === 'win32' && release !== undefined) {
      const build = windowsBuildNumber(release);
      if (build < CONPTY_MINIMUM_BUILD) throw new WindowsWithoutConPTYError(build);
    }

    const cols = options.cols ?? DEFAULT_COLS;
    const rows = options.rows ?? DEFAULT_ROWS;
    this.renderer = new ScreenRenderer({ cols, rows, scrollback: DEFAULT_SCROLLBACK, agent: this.agent,
      onFault: (error) => this.failRenderer(error) });
    this.stallInk = this.agentModule?.stalls === undefined ? undefined :
      this.renderer.watchForeground(this.agentModule.stalls.flatMap(shape => shape.marker.fg));
    this.renderer.onResize(() => {
      this.reportResizeRevision++;
      this.ownerCheck?.abort('resize');
      deps.onReportResize?.(this);
      if (this.agentModule?.stalls !== undefined) this.noteStallResize(true);
    });

    // cols/rows say where to START, and nothing more: a size that also froze
    // the grid would leave a viewer with a grid it could not change, and a
    // window of a different shape could only letterbox. Holding is asked
    // for explicitly, because the common case is a human watching in a browser
    // that should simply fill, and the rare case is a run that would be
    // invalidated by a reflow.
    this.geometryHeldFlag = options.hold === true;

    const { file, fileArgs } = this.wrapCommand(options);
    if (!deps.retryAttempt) this.logger.info('session spawn', {
      id,
      command: this.command,
      args: this.args.map(arg => arg === this.launchProfile?.resumeId ? '[redacted]' : arg),
      wrapped: file !== this.command,
      // Names only: the values are secrets more often than not.
      ...(options.env !== undefined ? { envNames: Object.keys(options.env) } : {}),
    });

    // node-pty is loaded on the first start, not with the daemon, so an install
    // that left it unable to open a terminal fails here with what to do
    // (`nativePty.ts`). A test spawn stands in and loads nothing.
    const spawn = this.spawnPty === undefined ? loadNodePty().spawn : undefined;
    // A Windows start that fails part-way must not leave node-pty's
    // half-built terminal behind (`windowsPtyStart.ts`).
    const wrappedWindowsPty = spawn !== undefined && process.platform === 'win32' && releaseFailedStarts();
    if (spawn !== undefined) ensureSpawnHelperExecutable();
    // On Windows, ConPTY creates the console host inside this synchronous
    // call, before it returns. A later list checks for hosts near this
    // interval. Nothing is listed here, and the start
    // does not wait. The platform is the session's, so a test can stand in
    // for Windows without a Windows process.
    const trackConsoleHost = this.platform === 'win32';
    const consoleHostT0 = trackConsoleHost ? Date.now() : 0;
    this.sessionEnvMode = deps.sessionEnv ?? DEFAULT_SESSION_ENV;
    const sessionEnv = buildSessionEnv(
      this.sessionEnvMode,
      this.platform,
      process.env,
      options.env,
      RESERVED_FEATURE_CREDENTIALS,
      deps.omitInheritedNoColor,
    );
    if (this.launchProfile) {
      if (deps.identity && this.agentModule?.resumeIdMarkers) {
        this.inheritedResumeIds = agentResumeIds(this.agentModule, sessionEnv, this.platform);
        sessionEnv['SHELLPUPPET_PROFILE_AGENT'] = this.agent;
      }
    }
    if (deps.identity !== undefined) {
      sessionEnv['SHELLPUPPET_SESSION'] = id;
      sessionEnv['SHELLPUPPET_SESSION_TOKEN'] = deps.identity.token;
      sessionEnv['SHELLPUPPET_DAEMON_INSTANCE'] = deps.identity.instanceId;
      sessionEnv['SHELLPUPPET_CLI'] = deps.identity.cliPath;
      if (deps.identity.home !== undefined) {
        const home = typeof deps.identity.home === 'function' ? deps.identity.home() : deps.identity.home;
        setEnvValue(sessionEnv, this.platform, 'SHELLPUPPET_HOME', home);
      }
    }
    const spawnOptions = {
      name: 'xterm-256color',
      // Only the bundled ConPTY releases its startup reference once the
      // program connects. The last attached client can then end the host.
      ...(wrappedWindowsPty ? { useConptyDll: true } : {}),
      cols,
      rows,
      cwd: this.cwd,
      // The daemon always passes the mode it resolved and reports; this
      // default serves code that uses SessionManager or Session directly.
      env: sessionEnv,
    };
    try {
      if (this.spawnPty !== undefined) {
        this.pty = this.spawnPty(file, fileArgs, spawnOptions);
      } else if (spawn !== undefined) {
        this.pty = spawn(file, fileArgs, spawnOptions);
      } else {
        throw new Error('session spawn is not available');
      }
    } catch (error) {
      // On Windows node-pty loads its native module here, as the terminal is
      // built, so a missing binary surfaces now rather than at the load above.
      let failure: unknown = explainSpawnFailure(error);
      // A spawn implementation may include its environment in an error.
      // The identity secret must not reach the daemon's error response or log.
      if (deps.identity !== undefined) {
        const token = deps.identity.token;
        if (failure instanceof Error) {
          failure.message = failure.message.replaceAll(token, '[redacted]');
          if (failure.stack !== undefined) failure.stack = failure.stack.replaceAll(token, '[redacted]');
        } else {
          failure = new Error(String(failure).replaceAll(token, '[redacted]'));
        }
      }
      throw failure;
    }
    if (trackConsoleHost) {
      this.consoleHostWindow = { t0: consoleHostT0, t1: Date.now() };
      this.registerConsoleHost(this.id, this.consoleHostWindow, this.platform);
    }
    if (this.platform === 'win32') {
      observeConptyStartError(this.pty, (error) => {
        this.conptyStartError = error;
        // Take the evidence from the agent's error, before teardown can change it.
        if (!deps.retryAttempt && error.message === CONPTY_WORKER_TIMEOUT) {
          this.conptyStartCancelled = this.pty.pid === 0 && conptyConnectionCancelled(this.pty);
        }
      });
    }
    // An error on a Windows terminal's pipes must not take the daemon down
    // (`windowsPtyStart.ts`). Logged once a stream: for the known cause, the
    // console host has gone and the session's exit follows. Input after the
    // input pipe has failed would be lost, so `write` refuses it.
    if (process.platform === 'win32') {
      const reported = new Set<string>();
      listenForTerminalErrors(this.pty, (error, stream) => {
        if (stream === 'input') {
          this.inputFailure ??= error;
          this.ownerCheck?.abort('ended');
          this.conptyReplies?.stop();
        }
        if (reported.has(stream)) return;
        reported.add(stream);
        this.logger.warn(`session ${stream} failed`, { id, error: String(error) });
      });
    }

    this.stallPtyCols = this.pty.cols;
    this.stallPtyRows = this.pty.rows;
    let warmProcessNames = process.platform === 'win32' && this.powerShellOwner && (options.shell ?? true) &&
      this.agentModule?.nudge && spawn && !deps.powerShellInputOwner;
    const startupOutput = this.platform === 'win32' ? conptyStartupOutput(this.pty) : undefined;
    if (startupOutput) {
      this.conptyInput = new ConptyInput(this.pty);
      this.conptyReplies = new ConptyReplies(this.pty, error => {
        this.inputFailure ??= error;
        this.ownerCheck?.abort('ended');
        this.logger.warn('session input failed', { id, error: String(error) });
      });
      this.renderer.onConptyReply(this.conptyReplies.collect);
    }
    this.pty.onData((data) => {
      if (this.exitedFlag || this.closingOutput || this.isKilled) return;
      if (startupOutput) {
        data = startupOutput(data);
        if (data === '') return;
      }
      if (warmProcessNames) {
        warmProcessNames = false;
        this.processNames = acquireProcessNameReader(this.logger);
        this.onExit(this.processNames.release);
      }
      if (this.scheduleDraft !== null) this.pendingQuietSince = this.pendingClock();
      // node-pty can apply a requested resize later, after its first output.
      // Observe the dimensions it reports as well as our explicit requests.
      if (this.pty.cols !== this.stallPtyCols || this.pty.rows !== this.stallPtyRows) {
        this.stallPtyCols = this.pty.cols; this.stallPtyRows = this.pty.rows;
        this.noteStallResize(true);
      }
      // Track bracketed-paste mode from the app's own output (see PASTE_START).
      //
      // Scanned with a carry-over tail because PTY read boundaries are
      // arbitrary: an 8-byte `ESC[?2004h` can straddle two onData callbacks,
      // and a missed transition leaves us writing down the WRONG path for the
      // rest of the session. Keeping the last few characters and
      // prefixing them costs nothing and closes the split.
      //
      // lastIndexOf, not includes: one burst can turn the mode on and off
      // again (TUIs re-assert their modes on redraw), and only the LAST
      // transition reflects the state the app ended up in.
      const scan = this.modeScanTail + data;
      this.bracketedPaste = bracketedPasteAfter(scan, this.bracketedPaste);
      this.cursorHidden = cursorHiddenAfter(scan, this.cursorHidden);
      this.modeScanTail = scan.slice(-MODE_SCAN_TAIL_CHARS);
      this.outputVersion++;
      const mail = this.unconfirmedNudge ?? this.expiredMail;
      const busyEnter = mail?.lastKey?.busyEnter;
      const nudge = this.agentModule?.nudge;
      // An idle editor can repaint just once in response to a dropped Enter.
      // Stamp incoming rows now so the settled read can compare them with that key.
      const trackPaint = busyEnter ? performance.now() > busyEnter.settleUntil
        : mail?.queued === false && (nudge?.idleMailEditor !== undefined || nudge?.idleMailRetryRows !== undefined);
      const paintRevision = trackPaint ? this.outputVersion : undefined;
      const pane = this.submitPane;
      // Printing a paste label again could replace its hidden text, even
      // when the count is identical. A sidebar can share the label's row.
      const label = pane?.folded && pane.label;
      const rendered = this.renderer.write(data, paintRevision, pane && label ? (row, from, to) => {
        if (pane === this.submitPane && row === label.row && from < label.to && to > label.from) {
          pane.revision = this.outputVersion;
        }
      } : undefined);
      if (this.agent === 'hermes') void rendered.then(() => { this.hermesDrawnAt = Date.now(); });
      if (pane) void rendered.then(() => {
        // Compare the screen after each burst between polls. Partial frames within a burst do not count.
        if (pane !== this.submitPane || this.renderer.hasPendingWrites || this.exitedFlag) return;
        const drawing = this.readComposer(() => this.submitDrawing(pane.kind));
        const key = drawing?.key;
        pane.observed = this.outputVersion;
        pane.label = drawing?.label;
        if (!key || key !== pane.key) {
          pane.key = key;
          pane.since = this.lastChange;
          pane.revision = this.outputVersion;
        }
      });
      if (this.typedDraft) void rendered.then(() => this.checkTypedDraft());
      this.conptyReplies?.track(data.length, rendered);
      if (this.mailReminder.watching) void rendered.then(() => this.mailReminder.repaint());
      mail?.onPaint?.();
      if (this.agentModule?.stalls !== undefined) {
        void rendered.then(() => {
          if (this.stallTracker.tracking || this.stallInk?.possible) this.deferStall();
        }).catch(() => {
          this.publishStall(undefined);
          this.logger.warn('stall reading failed', { id: this.id });
        });
      }
      // First paint is decided by the RENDERER, not by bytes arriving: ConPTY
      // emits mode-set sequences ~140 ms after spawn that draw nothing, and a
      // quiet/readyQuiet that counted them as output would report a CLI ready
      // before its first byte. Checked per chunk only until it
      // holds, so the snapshot cost stops at the first visible character.
      if (!this.painted) {
        void rendered.then(() => {
          if (this.exitedFlag || this.isKilled || this.painted || this.renderer.snapshot().screen === '') return;
          this.painted = true;
        });
      }
      this.lastChange = Date.now();
      for (const listener of this.dataListeners) listener(data);
    });

    this.pty.onExit(({ exitCode }) => {
      if (this.exitedFlag) return;
      if (typeof exitCode === 'number') return this.finishExit(exitCode);
      if (this.closingOutput) return;
      if (this.platform !== 'win32' || !canReadExitCode(this.pty) || this.pty.pid <= 0) {
        return this.finishExit(null);
      }
      const recorded = recordedExitCode(this.pty);
      if (recorded !== undefined) return this.finishExit(recorded);
      this.conptyReplies?.stop();
      this.closingOutput = this.resolveOutputClose(this.pty.pid).finally(() => {
        this.closingOutput = undefined;
      });
    });

    // Readiness (§3.1): first paint ≠ ready. With no condition given the
    // session counts as ready at spawn; otherwise readiness flips when the
    // condition holds. A session whose condition never holds stays not-ready,
    // which is the truth and is visible in list/snapshot output.
    if (readiness !== undefined) {
      this.readyFlag = false;
      this.readyReasonValue = 'pending';
      // Preserve the existing explicit-condition path without the switch.
      if (options.waitReady === true) this.trackStartupReadiness();
      else {
        void waitFor(this, options.readyText !== undefined ? { text: options.readyText } : { quiet: options.readyQuiet },
          { timeout: MAX_WAIT_TIMEOUT_MS }).then(result => this.recordReadiness(result.matched, result.reason));
      }
    } else {
      // No condition was asked for, so nothing is being checked. `ready` is
      // true, meaning only that the process started, and `readyReason` says
      // plainly that it is not evidence. Some agent CLIs emit nothing for tens
      // of seconds and silently discard input typed during that window, so a bare
      // `true` here is the most dangerous value in the API.
      this.readyFlag = true;
      this.readyReasonValue = 'not-tracked';
    }
  }

  /**
   * Windows default: wrap in `cmd.exe` (§7: direct ConPTY spawns of
   * single-file binaries hang). POSIX default: direct spawn; `shell: true`
   * wraps in `/bin/sh -c`.
   *
   * The Windows form is `cmd.exe /d /s /c "<line>"` passed as a VERBATIM
   * string (node-pty applies no quoting to string args). `/s` pins cmd's
   * strip-first-and-last-quote behaviour so the outer quotes vanish cleanly
   * and every quote inside `<line>` survives. Without it, a command path
   * containing spaces (e.g. `C:\Program Files\nodejs\node.exe`) is split at
   * the first space. This is the same invocation libuv uses for shell spawns.
   */
  private wrapCommand(options: SessionOptions): { file: string; fileArgs: string[] | string } {
    const wantShell = options.shell ?? this.platform === 'win32';
    if (!wantShell) {
      return {
        // The same absolute path is checked and started. See `shell` on SessionOptions.
        file: resolveExecutable(options.command, this.platform, this.cwd),
        // node-pty's array serialiser skips outer quoting for an argument
        // which itself begins and ends with quotes. A quoted value containing
        // a space then splits in the child. Its string form is passed through
        // verbatim, so serialise literal argv ourselves on Windows.
        fileArgs: this.platform === 'win32'
          ? (options.args ?? []).map(windowsArgument).join(' ')
          : options.args ?? [],
      };
    }
    // Quote the command token if it has whitespace and the caller has not
    // already quoted it; args are shell text and pass through untouched.
    const commandToken =
      /\s/.test(options.command) && !options.command.startsWith('"')
        ? `"${options.command}"`
        : options.command;
    const line = commandLine(commandToken, options.args ?? []);
    if (this.platform === 'win32') {
      const comspec = process.env['ComSpec'] ?? 'cmd.exe';
      return { file: comspec, fileArgs: `/d /s /c "${line}"` };
    }
    return { file: '/bin/sh', fileArgs: ['-c', line] };
  }

  get pid(): number {
    return this.pty.pid;
  }
  get cols(): number {
    return this.renderer.cols;
  }
  get rows(): number {
    return this.renderer.rows;
  }
  get ready(): boolean {
    // With no readiness condition, the session is ready by convention at spawn.
    if (this.startupReadiness === undefined) return true;
    if (!this.readyFlag) return false;
    // A completed repaint can introduce a question after readiness latched.
    // A pending detector can become answerable on the same screen without an
    // observing scan. Only stable no-question results are kept in the cache.
    if (this.hasPendingScreenWrites) return false;
    const revision = `${this.outputVersion}:${this.screenRevision}:${this.reportResizeRevision}:${this.promptObservationRevision}`;
    const now = Date.now();
    if (this.readyPromptRevision !== revision || this.promptReader.pending(now)) {
      this.readyPromptShowing = this.answerablePrompt(this.getScreen(false), now, undefined, false) !== null;
      this.readyPromptRevision = this.promptReader.pending(now) ? '' : revision;
    }
    if (this.readyPromptShowing) {
      this.deferReadiness();
      return false;
    }
    return this.readyFlag;
  }
  /** Why `ready` holds its value. See {@link SessionSummary.readyReason}. */
  get readyReason(): SessionSummary['readyReason'] {
    return this.ready ? this.readyReasonValue :
      this.readyFlag && this.readyReasonValue === 'condition-met' ? 'pending' : this.readyReasonValue;
  }
  /**
   * True only when the grid is HELD: `hold` at start, or a resize that asked
   * for it. A held grid keeps its size while viewports connect and reshape
   * themselves around it; an unheld grid belongs to the controlling viewport,
   * which fits it to the human's window (design §5).
   */
  get geometryHeld(): boolean {
    return this.geometryHeldFlag;
  }
  get exited(): boolean {
    return this.exitedFlag;
  }
  /** Epoch ms of process exit: the manager's reap grace counts from here. */
  get exitedAt(): number | null {
    return this.exitedAtValue;
  }
  get exitCode(): number | null {
    return this.exitCodeValue;
  }
  get fault(): string | null {
    return this.rendererFault;
  }
  get exitDetails(): SessionExit {
    return {
      exitCode: this.exitCodeValue,
      ...(this.unknownCode && { exitCodeUnknown: true }),
      ...(this.rendererFault === null ? {} : { fault: this.rendererFault }),
    };
  }

  // windowsTerminal.js samples the code on socket close. The native waiter
  // delivers it independently, including after a clean EOF. Give that callback
  // a turn before making a single, final announcement or starting a tree walk.
  private async resolveOutputClose(pid: number): Promise<void> {
    // Absence is conclusive. A pid that reappears belongs to someone else.
    const present = this.processAlive(pid);
    await new Promise(resolve => setTimeout(resolve, CONPTY_EXIT_GRACE_MS));
    // After a stall the timer can run before an exit callback already waiting
    // for poll. Let the loop service it before checking the pid again.
    await new Promise<void>(resolve => setImmediate(resolve));
    if (this.exitedFlag) return;
    const code = recordedExitCode(this.pty);
    if (code !== undefined) return this.finishExit(code);
    const running = present && this.pty.pid === pid && this.processAlive(pid);
    this.finishExit(null, running);
    // Shutdown can retry a live root once the session's own walk has finished.
    if (this.endingProgram) await this.endingProgram;
  }

  private finishExit(exitCode: number | null, outputFailed = false): void {
    this.exitedFlag = true;
    this.unknownCode = exitCode === null && !outputFailed;
    this.exitCodeValue = exitCode;
    this.clearTypedDraftReport();
    this.conptyReplies?.stop();
    this.expireMail('session-ended');
    this.clearStallTimer();
    this.publishStall(undefined);
    this.exitedAtValue = Date.now();
    this.lastChange = Date.now();
    this.logger.info('session exit', { id: this.id, ...this.exitDetails });
    if (outputFailed && !this.isKilled) {
      this.endingProgram = Promise.resolve().then(() => this.endProgram());
    }
    for (const listener of this.exitListeners) listener(exitCode);
    // Closing input can end a live root before taskkill reaches its children.
    if (!this.isKilled) {
      if (this.endingProgram === null) this.queueConsoleHost();
      else void this.endingProgram.then(() => this.queueConsoleHost());
    }
  }

  /** A broken emulator ends only its own session, including a queued resize. */
  private failRenderer(error: unknown): void {
    if (this.exitedFlag || this.isKilled) return;
    this.rendererFault = 'terminal rendering failed';
    this.logger.error('session renderer failed', { id: this.id, error: String(error) });
    this.expireMail('session-ended');
    this.exitedFlag = true;
    this.exitedAtValue = Date.now();
    this.exitCodeValue = null;
    this.lastChange = Date.now();
    this.clearStallTimer();
    this.publishStall(undefined);
    // End the process even if node-pty has no exit code yet. kill() observes
    // this work and closes the PTY and renderer after the tree has ended.
    this.endingProgram = this.endProgram();
    for (const listener of this.exitListeners) listener(null);
    void this.kill().catch((killError: unknown) => {
      this.logger.error('session renderer fault cleanup failed', { id: this.id, error: String(killError) });
    });
  }
  /**
   * The native waiter releases the Windows pid before it records the code.
   * Respect that record even while the last output drains. An unknown code
   * also rules out a tree walk, including on a later reap or shutdown.
   */
  get programEnded(): boolean {
    if (recordedExitCode(this.pty) !== undefined) return true;
    return this.exitedFlag && (this.unknownCode || this.exitCodeValue !== null || !canReadExitCode(this.pty));
  }

  /** Exclude this root from the shutdown batch only during the decision and walk. */
  get closingAfterOutput(): boolean {
    return this.closingOutput !== undefined;
  }
  /** Tell viewers before they parse any output, including the first snapshot. */
  get answersTerminalQueries(): boolean { return this.conptyReplies !== undefined; }

  /** Whether the input pipe has failed (Windows): input is refused from then on. */
  get inputFailed(): boolean {
    return this.inputFailure !== null;
  }
  get watchers(): number {
    return this.dataListeners.size;
  }

  // ------------------------------------------------------------- WaitTarget
  get noticeObservationPending(): boolean { return this.renderer.hasPendingWrites || this.stallScheduled !== null; }
  get reportOutputRevision(): number { return this.outputVersion; }

  getScreen(observe = true): string {
    return this.renderer.snapshot(observe).screen;
  }
  get hasPendingScreenWrites(): boolean {
    return this.renderer.hasPendingWrites;
  }
  lastChangeAt(): number {
    return this.lastChange;
  }
  isExited(): boolean {
    return this.exitedFlag;
  }
  hasPainted(): boolean {
    return this.painted;
  }
  lastInput(): string | null {
    return this.lastInputData;
  }
  observePrompt(signature: string | null): void {
    this.stalePrompts.observe(signature);
  }
  isStalePrompt(signature: string): boolean {
    return this.stalePrompts.isStale(signature);
  }

  // ------------------------------------------------------------------ input

  /**
   * Write to the PTY the way the program on the other end asked to be written
   * to: as a bracketed paste when it enabled that mode, otherwise chunked.
   *
   * Anything under WRITE_CHUNK_CHARS goes straight through either way, so keys
   * and human typing are unaffected. Above it the two paths diverge, and the
   * divergence is the point. See PASTE_START for the evidence that chunking a
   * TUI's input is what loses the front of a long prompt.
   *
   * **Writes are serialised.** The chunked path yields between pieces, and this
   * tool's whole premise is that a human and an agent share one session. So
   * without a queue a keystroke (or a multi-character paste, which is what xterm
   * hands us for a clipboard drop) could land *between* an earlier write's
   * chunks and interleave two inputs into gibberish. Making that ordering the
   * caller's problem would be a trap; the queue keeps writes in call order,
   * as a synchronous write would. A viewer frame cancels outstanding daemon input
   * so the writer releases the slot before that frame is applied.
   *
   * Resolves with the screen as it was rendered just before this input went
   * in, taken in the queue, so an earlier write still going in cannot be
   * mistaken for this one's effect (`terminal_type`'s verify compares with it).
   *
   * Rejects with `SessionInputFailedError` once the input pipe has failed,
   * including for the rest of a chunked write it fails part-way through.
   */
  write(data: string, options: { terminalReport?: boolean; humanInput?: boolean; explicitKey?: boolean } = {}): Promise<string> {
    return this.writeWithResult(data, { ...options, kind: 'raw' }).then(result => requireCompleteWrite(result).before);
  }

  /** Queue raw terminal bytes without applying text paste or submit rules. */
  writeBinary(data: Buffer, options: { terminalReport?: boolean } = {}): Promise<void> {
    const terminalReport = options.terminalReport === true;
    if (!terminalReport && data.length) this.clearTypedDraftReport();
    // Every frame advances submit ordering. Only non-report bytes count as typing.
    this.writeQueueVersion++;
    if (!terminalReport && data.length > 0) this.inputQueueVersion++;
    return this.queueInput(() => {
      this.refuseIfInputFailed();
      this.refuseIfEnded();
      if (!terminalReport && data.length > 0) this.mailReminder.beforePersonInput();
      const write = () => {
        const mail = terminalReport ? this.reportMail(data.toString('latin1')) : data.length > 0 ? this.noteRawInput(data, 'viewer') : undefined;
        this.writePty(data, mail);
        if (data.length && (data[0] !== 27 || reportingChunks(data.toString('latin1'))(data.length))) {
          this.acceptReportInput(data.length <= 3 ? data.toString('latin1') : undefined);
        }
      };
      return write();
    }, !terminalReport && data.length > 0);
  }

  private async queueInput<T>(write: () => T | Promise<T>, humanInput = false): Promise<T> {
    if (humanInput) {
      this.mailReminder.interruptAutomaticClear();
      this.submitGuard?.abort(new PersonInputQueued());
      for (const waiter of this.viewerRedrawWaiters) waiter.abort(new PersonInputQueued());
      // After Enter the guard cancels any retry. Apply the viewer's verbatim frame
      // synchronously only when no intervening writer has reserved the next slot.
      if (this.confirmingTypedWrite === this.writeChain) return write();
      this.queuedHumanInputFrames++;
    }
    const queued = this.writeChain.then(async () => {
      try { return await write(); }
      finally {
        if (humanInput) this.queuedHumanInputFrames--;
      }
    });
    this.writeChain = queued.then(() => undefined, () => undefined);
    return queued;
  }

  private notePersonInput(data: string | Buffer, viewer?: 'viewer' | 'key'): MailAttempt | undefined {
    // An explicit Enter shares the viewer's priority, but must report an unreadable editor.
    if (!viewer && this.composerUnknown && this.checkedComposer() === null) throw new AutomaticInputHeld('draft');
    if (viewer) {
      // Raw submit keys record an edit just like a viewer frame, but
      // an explicit key can report a failed read to its caller.
      const composer = this.viewerComposerSignature();
      if (viewer === 'key' && this.composerUnknown) throw new AutomaticInputHeld('draft');
      this.outputAtViewerInput = this.outputVersion;
      this.viewerEdit = { at: performance.now(), realAt: process.hrtime.bigint(), output: this.outputVersion,
        composer, submitted: /[\r\n]/u.test(data.toString()) };
    }
    this.recentInputUntil = Date.now() + RECENT_INPUT_MS;
    this.outputBeforeClear = undefined;
    const mail = this.unconfirmedNudge ?? this.expiredMail ?? this.busyMailHold?.attempt;
    // A viewer key consumed by a live chooser leaves the covered editor untouched.
    if (viewer && this.agent === 'agy' && mail?.startedQueued && mail.editRevision === this.promptInputRevision &&
      mail.ptyWriteRevision === this.ptyWriteRevision && mail.queuedInputVersion + 1 === this.inputQueueVersion &&
      !this.renderer.hasPendingWrites && ['\r', '\x1b[A', '\x1b[B'].includes(data.toString())) {
      const prompt = this.readComposer(() => this.answerablePrompt(this.renderer.snapshot().screen));
      if (prompt && prompt.options.length >= 2) {
        if (mail.lastKey?.receiptBefore === false) mail.receiptMaskedByPrompt = true;
        if (!mail.lastKey && !mail.interruptedPaste && data.toString() === '\r') {
          // Give even an expired paste one confirmation window from the answer.
          // Only the pending attempt owns it, never the long-lived draft hold.
          mail.interruptedPaste = true;
          mail.expiresAt = performance.now() + MAIL_PENDING_MS;
          this.unconfirmedNudge = mail;
          this.expiredMail = this.lastMail = this.lastMailBody = undefined;
        }
        mail.queuedInputVersion = this.inputQueueVersion;
        mail.editRevision++;
        return mail;
      }
    }
    if (this.busyMailHold) this.releaseMail(this.busyMailHold.attempt, UNCONFIRMED_OWN_LINE);
    this.lastMail = undefined;
    this.lastMailBody = undefined;
    this.releasedMailBody = undefined;
    const pending = this.unconfirmedNudge;
    if (viewer && !this.composerUnknown && (this.agent === 'codex' || this.agent === 'qoder' || this.agent === 'hermes')) {
      if (pending && (!pending.lastKey || this.agent === 'codex')) this.clearRetainedMail(pending, true);
      else if (this.expiredMail && !this.expiredMail.lastKey && this.expiredMail.clearOutput === undefined) {
        this.clearRetainedMail(this.expiredMail, true);
      }
      this.clearUnsentSchedule(true);
    }
    this.schedulePaste = undefined;
    this.expiredMail = undefined;
    if (!firstIdleTurn(pending) && !pending?.receiptOnly) this.expireMail('other-input-arrived');
    const module = this.agentModule?.nudge;
    if (!module || module.waitAfterPersonInput) return;
    const key = data.length === 1 ? data.toString() : '';
    if (key === '\x15' || key === this.nudgeSubmit() || key === this.nudgeSubmit(true)) {
      const clears = this.readComposer(() => {
        const view = this.nudgeView();
        return module.readiness({ ...view, whenBusy: 'queue' }) === 'draft' &&
          (key === '\x15' || key === this.nudgeSubmit(module.readiness(view) === 'busy'));
      });
      if (clears === null && viewer !== 'viewer') throw new AutomaticInputHeld('draft');
      if (clears && !this.composerUnknown) this.outputBeforeClear = this.outputVersion;
    }
  }

  /** A terminal reply can preserve a covered paste. Mouse input can move the caret. */
  private reportMail(data: string) {
    const attempt = this.unconfirmedNudge;
    if (attempt?.interruptedPaste && !reportingChunks(data)(data.length)) return attempt;
  }

  /** The human-input bookkeeping a text write does, for raw bytes that are not a terminal report. */
  private noteRawInput(data: string | Buffer, viewer?: 'viewer' | 'key') {
    const mail = this.notePersonInput(data, viewer);
    if (this.stallTracker.reason !== 'server-lost' && this.stallState?.reason !== 'server-lost') {
      this.stallTracker.noteInput();
      this.clearStallTimer();
      this.publishStall(undefined);
    }
    const snapshot = this.readComposer(() => this.renderer.snapshot());
    this.lastInputAt = Date.now();
    this.inputVersion++;
    this.promptInputRevision++;
    if (snapshot) this.stalePrompts.noteInput(snapshot.screen, this.agent, this.renderer.promptStyles(snapshot.lines), snapshot.promptRows);
    return mail;
  }

  /** Write and report what a module can establish about a typed submission. */
  writeWithResult(data: string, options: { terminalReport?: boolean; humanInput?: boolean; explicitKey?: boolean;
    submitMode?: 'auto' | 'on' | 'off'; kind?: 'raw' | 'enter'; signal?: AbortSignal } = {}): Promise<TypedWriteResult> {
    this.writeQueueVersion++;
    const submitMode = options.humanInput ? undefined : options.submitMode;
    // An empty raw request reserves a slot but leaves the current draft untouched.
    if (!options.terminalReport && (data.length > 0 || submitMode === 'on' || submitMode === 'auto')) {
      this.inputQueueVersion++;
      if (!options.humanInput) this.ownerCheck?.abort('writer');
    }
    const person = options.humanInput === true && !options.terminalReport && data.length > 0;
    const viewerInput = !person || options.kind === 'enter' ? undefined : options.explicitKey ? 'key' : 'viewer';
    // Explicit Enter shares the viewer's priority. Only a viewer edit cancels ownership on arrival.
    if (viewerInput === 'viewer') this.clearTypedDraftReport();
    if (person && (this.submitGuard || this.submissionsQueued || this.mailReminder.pending)) {
      // Preserve the viewer's frame verbatim, including an already bracketed
      // paste or a trailing Enter. It has no daemon paste or echo wait of its own.
      return this.queueInput(() => {
        this.refuseIfInputFailed();
        this.refuseIfEnded();
        this.mailReminder.beforePersonInput();
        const write = () => {
          const before = this.readComposer(() => this.renderer.snapshot().screen) ?? '';
          this.lastInputData = data;
          this.writePty(data, this.noteRawInput(data, viewerInput));
          if (reportingChunks(data)(data.length)) this.acceptReportInput(data);
          const submit = this.agentModule?.input?.submit;
          if (submit?.perCharacterMs !== undefined && !data.endsWith(submit.key)) {
            this.pasteWindowEnd = Math.max(this.pasteWindowEnd, performance.now() + this.typedSubmitDelay(data));
          }
          return { before, submitRetried: false, submitApplied: false, inputBytes: data.length };
        };
        return write();
      }, true);
    }
    const chunkedEnter = !options.terminalReport && data.length > WRITE_CHUNK_CHARS && data.endsWith('\r');
    // Reserve the submit slot even if a launcher's first editor is still being painted.
    // Only the writer at the head of the queue can decide whether it has focus.
    const auto = submitMode === 'auto' ? this.autoSubmitPath() : undefined;
    const submitsText = !options.humanInput && (this.delayedSubmission(data) || submitMode === 'on' || auto !== undefined);
    // A multiline raw frame ending in Enter reserves submit ordering, but can
    // still be interrupted between chunks and must report its accepted prefix.
    const delayedSubmit = submitsText || (!options.humanInput && chunkedEnter);
    const ordinary = !submitsText && !options.humanInput && !options.terminalReport && data.length > 0;
    if (delayedSubmit) this.submissionsQueued++;
    const run = async () => {
      if (submitMode === 'auto') this.refuseIfEnded();
      const result: TypedWriteResult = { before: '', submitRetried: false };
      if (submitMode === 'auto' && !auto && this.agentSource === 'explicit') result.submitReason = 'agent-submit-unsupported';
      const effective = data + (submitMode === 'on' || auto === 'direct' ? '\r' : '');
      result.submitApplied = effective !== data;
      let pasteText = effective;
      const submit = this.agentModule?.input?.submit;
      if (options.kind === 'enter' && performance.now() < this.pasteWindowEnd) {
        result.warning = "Enter may be absorbed by the agent's paste window. Type with submit instead.";
      }
      let acceptedChars = 0;
      const previousDraft = this.typedDraft;
      const receipt: SubmitReceipt = { before: '', acceptedKeys: 0 };
      const interruptedSubmit = (): TypedWriteResult => ({
        before: receipt.before, submitApplied: result.submitApplied, inputBytes: acceptedChars,
        submitRetried: receipt.acceptedKeys > 1,
        message: receipt.acceptedKeys ? submitUnconfirmed :
          'The submit key may have been sent. Check the session before resending.',
      });
      try {
        if (ordinary || options.signal?.aborted) this.submitGuard?.signal.throwIfAborted();
        result.before = (await this.writeInput(effective, options.terminalReport === true,
          undefined, undefined, undefined, () => 'line-not-seen',
          { writerTail, receipt: options.kind === undefined && !options.terminalReport && submitsText ? receipt : undefined,
            onTypedSubmit: (outcome) => Object.assign(result, outcome),
            launcherAuto: auto === 'launcher', automaticSubmit: auto === 'direct', explicitSubmit: submitMode === 'on' ||
            // These automatic multiline writes already carry their own paste framing.
            (submitMode === 'auto' && result.submitApplied && this.agent !== 'claude' &&
              this.agent !== 'grok' && this.agent !== 'qoder' &&
              /[\r\n]/u.test(data) && this.plainTextBoxReader(data) !== undefined),
            typedText: options.kind === undefined && !options.humanInput && !options.terminalReport &&
              (submitMode === undefined ? /[^\r\n]/u.test(data) : data.length > 0 || (submitMode === 'auto' && result.submitApplied)),
            literalBody: this.agent === 'claude' && !options.humanInput && /[^\r\n]/u.test(data)
              ? (submitMode === undefined ? data.replace(/\r$/u, '') : data) : undefined,
            questionText: options.kind === undefined && !options.humanInput && !options.terminalReport ? data : undefined,
            humanInput: options.humanInput, viewerInput,
            onInputAccepted: chars => { acceptedChars += chars; } })) ?? '';
        // Even a shell with no composer wait yields here after writing Enter.
        if (receipt.queueVersion !== undefined && (this.submitGuard?.signal.aborted ||
            receipt.queueVersion !== this.writeQueueVersion || this.exited || this.isKilled ||
            this.programEnded || this.inputFailed || result.writeWithheld)) return interruptedSubmit();
      } catch (error) {
        if (receipt.queueVersion !== undefined) return interruptedSubmit();
        if (error instanceof AutomaticInputHeld) {
          return { ...result, submitted: false, writeWithheld: error.reason, inputBytes: error.acceptedChars,
            message: this.draftHoldMessage() };
        }
        if (!(error instanceof PersonInputQueued || error instanceof InputRequestCancelled)) throw error;
        result.submitted = false;
        result.before = this.renderer.snapshot().screen;
        if (error instanceof InputRequestCancelled) {
          result.message = requestCancelled;
        } else if (ordinary || (auto === 'launcher' && !result.submitApplied)) {
          result.writeWithheld = 'other-input-arrived';
          pasteText = effective.slice(0, acceptedChars);
          result.message = acceptedChars === 0 ? interruptedBeforeBody :
            `Viewer input arrived after ${String(acceptedChars)} characters were written. The remaining text was withheld.`;
        } else result.message = submitMode === 'on' && this.agentModule?.nudge ? interruptedBeforeBody : otherInputArrived;
      }
      result.inputBytes = acceptedChars;
      // A configured programme can select a built-in reader without qualifying
      // for automatic Enter. Only a new draft in a recognised box is evidence
      // of waiting text. A shell prompt can have an old box above it.
      if (submitMode === 'auto' && !result.submitApplied && !result.writeWithheld && result.submitted === undefined &&
          this.typedDraft && this.typedDraft !== previousDraft) {
        const program = programName(this.command).replace(/[\p{Cc}\p{Cf}]/gu, '');
        result.warning = `Text is waiting in the input box because this session started through ${program}. ` +
          'Use submit: true (CLI --enter) when typing to request Enter.';
      }
      if (acceptedChars && !result.submitApplied && submit?.perCharacterMs !== undefined && !options.terminalReport &&
        (options.kind === undefined || options.humanInput) && pasteText.length > 0 && !pasteText.endsWith(submit.key)) {
        this.pasteWindowEnd = Math.max(this.pasteWindowEnd, performance.now() + this.typedSubmitDelay(pasteText));
      }
      if (result.submitted === true) {
        this.clearTypedDraftReport();
        if (!result.plainSubmitSent) this.recentInputUntil = 0;
      }
      return result;
    };
    const queued = this.queueInput(async () => {
      try {
        if (person) this.mailReminder.beforePersonInput();
        else if (!options.terminalReport && (data.length > 0 || submitMode !== undefined) && this.mailReminder.pending &&
          !await this.clearUnsentReminder()) return { before: this.renderer.snapshot().screen,
            submitRetried: false, inputBytes: 0, writeWithheld: 'other-input-arrived' as const };
        return delayedSubmit || ordinary ? await this.withSubmitGuard(run, options.signal) : await run();
      }
      finally { if (delayedSubmit) this.submissionsQueued--; }
    }, person);
    const writerTail = this.writeChain;
    return queued;
  }

  /** Only called from the head of the serial write queue. */
  private async withSubmitGuard<T>(run: () => Promise<T>, request?: AbortSignal): Promise<T> {
    const guard = this.submitGuard = new AbortController();
    const cancel = () => guard.abort(new InputRequestCancelled());
    if (this.queuedHumanInputFrames) guard.abort(new PersonInputQueued());
    else if (request?.aborted) cancel();
    else request?.addEventListener('abort', cancel, { once: true });
    try { return await run(); }
    finally {
      request?.removeEventListener('abort', cancel);
      this.submitPane = undefined;
      this.barBefore = undefined;
      this.proseWrap = undefined;
      this.confirmingTypedWrite = undefined;
      this.submitGuard = undefined;
    }
  }

  private async waitForSubmit<T>(pending: Promise<T>, signal = this.submitGuard?.signal): Promise<T> {
    if (!signal) return pending;
    let interrupt!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      interrupt = () => reject(signal.reason instanceof InputRequestCancelled ? signal.reason : new PersonInputQueued());
      if (signal.aborted) interrupt();
      else signal.addEventListener('abort', interrupt, { once: true });
    });
    try {
      const result = await Promise.race([pending, cancelled]);
      signal.throwIfAborted();
      return result;
    } finally { signal.removeEventListener('abort', interrupt); }
  }

  private async pauseSubmit(ms: number, signal = this.submitGuard?.signal): Promise<void> {
    let timer!: NodeJS.Timeout;
    try { await this.waitForSubmit(new Promise<void>(resolve => { timer = setTimeout(resolve, ms); }), signal); }
    finally { clearTimeout(timer); }
  }

  async writeEnter(): Promise<string | undefined> {
    return requireCompleteWrite(await this.writeWithResult('\r', { kind: 'enter', humanInput: true })).warning;
  }

  /** The stored command precedes ShellPuppet's own one-shot shell wrapper. */
  private autoSubmitPath(): 'direct' | 'launcher' | undefined {
    const module = this.agentModule;
    if (!module?.input?.submit?.auto) return;
    if (this.agentProgramMatches(module, this.command)) return 'direct';
    if (this.agentSource === 'explicit') return 'launcher';
  }

  /** A launcher's process name, an old editor or a busy indicator cannot prove focus. */
  private launcherBoxFocused(beforeTyping = false): boolean {
    if (this.renderer.hasPendingWrites || this.programEnded) return false;
    return this.readComposer(() => {
      const view = this.nudgeView();
      // Unruled Codex also uses the same marker as some shell prompts.
      if (this.agent === 'codex') return !view.cursorHidden && codexComposerVisible(view, true);
      const proof = this.agentModule?.nudge?.inputProof?.(view);
      // A painted caret may survive above a shell prompt. Require the real
      // cursor on an editable row after typing, even for an idle resting row.
      return !!proof?.span && ((beforeTyping && proof.idleCursorRow === view.cursor.y) ||
        proof.span.editable.some(cell => cell.row === view.cursor.y));
    }) === true;
  }

  private agentProgramMatches(module: AgentModule, command: string): boolean {
    const program = programName(command);
    return module.programs.some(pattern => pattern === program || module.matchesProgram?.(pattern, program) === true);
  }

  private agentOwnsInput(module: AgentModule, screen: string, includeBox: boolean): boolean {
    return this.agentInterfaceVisible(module, includeBox) || this.answerablePrompt(screen, Date.now(), undefined, false) !== null;
  }

  private agentInterfaceVisible(module: AgentModule, includeBox: boolean): boolean {
    // Unix exposes the foreground child. ConPTY exposes the terminal name.
    if (this.agentProgramMatches(module, this.command) ||
      (this.platform !== 'win32' && this.agentProgramMatches(module, this.pty.process))) return true;
    const view = this.nudgeView();
    if (includeBox && module.input?.submit?.boxVisible?.(view)) return true;
    return module.input?.composerVisible?.(view) ?? framedComposerVisible(module.reading, view);
  }

  private shellInputEcho(body: string) {
    let shell = programName(this.command);
    if (!SHELL_PROGRAMS.has(shell) && this.platform !== 'win32') shell = programName(this.pty.process);
    if (!SHELL_PROGRAMS.has(shell)) return undefined;
    const echo = this.renderer.trackInputEcho(body, POWERSHELL_PROGRAMS.has(shell), this.powerShellOwner !== undefined);
    if (!echo || !/(?:[>$#%❯›]$|^[❯›](?:\s|$))/u.test(echo.prompt.trimEnd())) return undefined;
    const hiddenCustomPrompt = this.cursorHidden && !POWERSHELL_PROMPT.test(echo.prompt.trimEnd());
    if (this.powerShellOwner && !hiddenCustomPrompt) {
      // PSReadLine can finish the text before it restores the visible caret.
      // Starting the console snapshot then would let that last paint invalidate it.
      // A custom prompt that already hid the caret gives no such signal to wait for.
      return { prompt: echo.prompt, read: () => {
        const state = echo.read();
        return state === 'complete' && this.cursorHidden ? 'partial' as const : state;
      } };
    }
    if (this.platform !== 'win32' && POWERSHELL_PROGRAMS.has(shell) && POWERSHELL_PROMPT.test(echo.prompt.trimEnd())) {
      const ownsPrompt = () => programName(this.pty.process) === shell;
      if (!ownsPrompt()) return undefined;
      return { prompt: echo.prompt, read: () => ownsPrompt() ? echo.read() : 'changed' as const };
    }
    return echo;
  }

  /** Record the authenticated read and settle late IDs while their attempt remains held. */
  noteInboxRead(ids: readonly string[], settleLateRead?: (ids: readonly string[]) => void,
    source: 'inbox' | 'wait' = 'inbox'): void {
    const attempt = this.unconfirmedNudge ?? this.idleMailHold?.attempt ?? this.busyMailHold?.attempt ?? this.expiredMail ?? this.lastMail;
    if (!attempt || !ids.length) return;
    const returned = attempt.ids.filter(id => ids.includes(id));
    if (!returned.length) return;
    if (!attempt.lastKey && this.agentModule?.nudge?.idleMailEditor && attempt === this.lastMail &&
      attempt !== this.expiredMail && !attempt.cancelled) {
      const read = attempt.readDuringPaste ??= new Set<string>();
      for (const id of returned) read.add(id);
      return;
    }
    // A wait consumes its message, but only an inbox request confirms an idle
    // typed submission. Keep observing the remaining IDs without another key.
    if (source === 'wait' && attempt.lastKey?.idleTurn) return;
    const turn = attempt.lastKey?.idleTurn;
    const observing = turn && (!attempt.cancelled || firstIdleTurn(attempt));
    if (observing && !this.idleMailHold && attempt === this.unconfirmedNudge && firstIdleTurn(attempt) &&
      performance.now() >= attempt.expiresAt && !this.renderer.hasPendingWrites) {
      // The recipient can read between delivery scans, after the turn started or finished.
      this.mailDraftCleared(attempt, this.mailComposer(attempt));
    }
    const busySubmit = submittedBusyMail(attempt);
    if (((observing && !this.idleMailHold) || (busySubmit && attempt === this.unconfirmedNudge)) &&
      performance.now() < mailReceiptDeadline(attempt)) {
      const receipt = this.inboxReceipt ??= { attempt, ids: new Set<string>() };
      for (const id of returned) receipt.ids.add(id);
      return;
    }
    if (busySubmit && (attempt === this.unconfirmedNudge || attempt === this.busyMailHold?.attempt)) {
      this.releaseMail(attempt, UNCONFIRMED_OWN_LINE, () => settleLateRead?.(returned));
      return;
    }
    if (observing && attempt === this.unconfirmedNudge && !this.inboxReceipt) this.expireMail('confirmation-timeout');
    if (this.idleMailHold?.attempt === attempt || this.expiredMail === attempt) {
      this.releaseMail(attempt, 'inbox-read', () => settleLateRead?.(returned));
      return;
    }
  }

  private takeInboxReceipt(queued = false): MailNudgeResult | undefined {
    const receipt = this.inboxReceipt;
    if (!receipt) return;
    this.inboxReceipt = undefined;
    const { attempt, ids } = receipt;
    if (submittedBusyMail(attempt)) {
      if (queued || (!this.renderer.hasPendingWrites && this.mailDraftCleared(attempt, this.mailComposer(attempt)))) {
        if (this.unconfirmedNudge === attempt) this.unconfirmedNudge = undefined;
        if (this.busyMailHold?.attempt === attempt) this.releaseMail(attempt, 'queue-receipt');
        return { outcome: 'sent', ids: attempt.ids, queued: true };
      }
      // The read settles only the returned IDs. The rest may already be queued.
      this.releaseMail(attempt, UNCONFIRMED_OWN_LINE);
      return { outcome: 'sent', ids: [...ids], queued: false };
    }
    // A partial read settles just those IDs. Select remaining mail afresh.
    attempt.cancelled ??= {};
    if (attempt === this.unconfirmedNudge) this.unconfirmedNudge = undefined;
    if (attempt === this.expiredMail) this.expiredMail = undefined;
    const readDuringPaste = receipt.readDuringPaste && new Set([...receipt.readDuringPaste].filter(id => !ids.has(id)));
    return { outcome: 'sent', ids: [...ids, ...(readDuringPaste ?? [])], queued: false,
      ...(readDuringPaste?.size && { readDuringPaste }) };
  }

  collectMailIds(held: Set<string>): void {
    collectBatchIds(this.unconfirmedNudge, held);
    collectBatchIds(this.expiredMail, held);
    collectBatchIds(this.idleMailHold?.attempt, held);
    collectBatchIds(this.busyMailHold?.attempt, held);
    collectBatchIds(this.lastMail, held);
    // Both receipt sets contain only ids from the attempt.
    collectBatchIds(this.inboxReceipt?.attempt, held);
  }

  get hasUnconfirmedMail(): boolean {
    const attempt = this.unconfirmedNudge;
    return !!this.inboxReceipt || (attempt !== undefined && (!!firstIdleTurn(attempt) ||
      attempt.receiptOnly === true || attempt.editRevision === this.promptInputRevision));
  }

  /** Submitted IDs whose running turn is already being observed for an inbox read. */
  get awaitingInboxIds(): readonly string[] | undefined {
    const attempt = this.unconfirmedNudge;
    return attempt?.lastKey?.idleTurn?.running && !attempt.cancelled ? attempt.ids : undefined;
  }

  /** Keep expiry on the scan list, including the read-only hold after an idle Enter. */
  get hasOwnedExpiredMail(): boolean {
    return !!this.idleMailHold || !!this.busyMailHold ||
      this.expiredMail?.editRevision === this.promptInputRevision;
  }

  get hasStaleMail(): boolean {
    const last = this.lastMail;
    if (!last || last.observeOnly || last.editRevision !== this.promptInputRevision) return false;
    if (last.lastKey?.idleTurn) return !!last.cancelled || last.finished?.('any') === true;
    return last.finished?.() === true;
  }

  get hasPendingMailOperation(): boolean {
    return this.hasUnconfirmedMail || this.hasOwnedExpiredMail || this.hasRestoredMail;
  }

  /** One answer for every writer about an unsent automatic line. */
  get hasUnsentAutomaticLine(): boolean {
    return this.hasPendingMailOperation || this.mailReminder.unsent;
  }

  clearUnsentReminder(): Promise<boolean> { return this.mailReminder.beforeAutomaticInput(); }

  /** A settled batch needs cleanup only if its owned line has actually reappeared. */
  get hasRestoredMail(): boolean {
    if (this.unconfirmedNudge || this.hasOwnedExpiredMail) return false;
    const last = this.lastMail;
    return !!last && this.hasStaleMail && last.cancelled?.clearOutput !== this.outputVersion && this.mailComposer(last).exact;
  }

  get pendingMailReason(): string | undefined {
    if (this.idleMailHold || this.busyMailHold) return UNCONFIRMED_OWN_LINE;
    const attempt = this.unconfirmedNudge;
    if (attempt?.cancelled) return 'stale-line';
    return attempt?.pendingReason ?? (attempt?.audited ? 'pending-confirmation' : undefined);
  }

  /** Use the first hold time for its notice, including across delivery routes. */
  get mailHoldTiming(): { reason: typeof UNCONFIRMED_OWN_LINE | typeof OCCUPIED_OWN_LINE; ageMs: number } | undefined {
    const hold = this.idleMailHold ?? this.busyMailHold;
    if (hold) return { reason: UNCONFIRMED_OWN_LINE, ageMs: performance.now() - hold.since };
    if (this.expiredMail?.observeOnly) {
      return { reason: OCCUPIED_OWN_LINE, ageMs: performance.now() - (this.expiredMail.releaseAt - MAIL_RECOVERY_MS) };
    }
    const body = this.lastMailBody;
    if (body?.heldSince !== undefined) {
      return { reason: OCCUPIED_OWN_LINE, ageMs: performance.now() - body.heldSince };
    }
  }

  private releaseMail(attempt: MailAttempt, reason: typeof UNCONFIRMED_OWN_LINE | typeof OCCUPIED_OWN_LINE |
    'queue-receipt' | 'inbox-read' | 'expired-line-timeout' | 'retained-draft', settleLateRead?: () => void): void {
    // A release report can synchronously withdraw a notice and select another ID.
    const heldIds = new Set<string>();
    collectBatchIds(attempt, heldIds);
    this.activeMailIds?.add(heldIds);
    try {
      attempt.released = true;
      if (this.unconfirmedNudge === attempt) this.unconfirmedNudge = undefined;
      if (this.expiredMail === attempt) this.expiredMail = undefined;
      if (this.idleMailHold?.attempt === attempt) this.idleMailHold = undefined;
      if (this.busyMailHold?.attempt === attempt) this.busyMailHold = undefined;
      if (this.inboxReceipt?.attempt === attempt) this.inboxReceipt = undefined;
      if (this.lastMail === attempt) this.lastMail = undefined;
      if (this.lastMailBody?.attempt === attempt) {
        const { line, editRevision, ptyWriteRevision } = attempt;
        this.releasedMailBody = { line, editRevision, ptyWriteRevision };
        this.lastMailBody = undefined;
      }
      this.confirmedMailVersion++;
      attempt.report?.('nudge-released', attempt.queued, reason);
      settleLateRead?.();
    } finally {
      this.activeMailIds?.delete(heldIds);
    }
  }

  private releaseMailIfDue(scanTime?: () => number): boolean {
    const attempt = this.unconfirmedNudge;
    if (attempt?.interruptedPaste) {
      if (performance.now() >= attempt.expiresAt) this.expireMail('confirmation-timeout');
      else if (scanTime && !this.renderer.hasPendingWrites && this.nudgeState(scanTime(), 'skip', true).ready) {
        this.expireMail('empty-composer');
      }
      // No key went to these IDs. They are still eligible in the selected batch.
      return false;
    }
    const hold = this.idleMailHold ?? this.busyMailHold;
    const expired = this.expiredMail;
    const body = this.lastMailBody;
    const holdDeadline = hold?.attempt.receiptMaskedByPrompt ? Infinity : (hold?.since ?? Infinity) + MAIL_RECOVERY_MS;
    const expiredDeadline = expired?.releaseAt ?? Infinity;
    const occupiedDeadline = (body?.heldSince ?? Infinity) + MAIL_RECOVERY_MS;
    const deadline = Math.min(holdDeadline, expiredDeadline, occupiedDeadline);
    if (performance.now() < deadline) return false;
    if (hold && deadline === holdDeadline) this.releaseMail(hold.attempt, UNCONFIRMED_OWN_LINE);
    else if (body && deadline === occupiedDeadline) this.releaseMail(body.attempt, OCCUPIED_OWN_LINE);
    else if (expired && deadline === expiredDeadline) this.releaseMail(expired, 'expired-line-timeout');
    return true;
  }

  private expireMail(reason: string): void {
    const attempt = this.unconfirmedNudge;
    this.unconfirmedNudge = undefined;
    if (attempt?.lastKey && this.agent === 'codex' && reason.endsWith('-timeout')) {
      const cleared = reason === 'confirmation-timeout' && attempt.queuedInputVersion === this.inputQueueVersion &&
        this.clearRetainedMail(attempt);
      return this.releaseMail(attempt, cleared ? 'retained-draft' : UNCONFIRMED_OWN_LINE);
    }
    const timedOut = reason === 'confirmation-timeout' || reason === 'renderer-timeout';
    // A deadline scan can be the first observation of the approval.
    if (timedOut && this.agent === 'agy' && attempt?.lastKey?.receiptBefore === false && !attempt.receiptMaskedByPrompt) {
      this.mailComposer(attempt);
    }
    if (attempt && firstIdleTurn(attempt) && timedOut) {
      // A withdrawn batch with a known empty box has nothing left to confirm.
      // A read is not a withdrawal. Ending a withdrawn batch sends no key and does not hold later mail.
      if (this.withdrawnIdleClear(attempt)) {
        this.markStaleMail(attempt, false);
        if (attempt.lastKey?.idleTurn) attempt.lastKey.idleTurn.receiptUntil = 0;
        attempt.report?.('nudge-expired', attempt.queued, 'stale-line-gone');
        return;
      }
      this.confirmedMailVersion++; // Invalidate batches already selected for the writer.
      this.idleMailHold = { attempt, since: performance.now() };
      this.occupiedMailReason(attempt);
      attempt.report?.('nudge-expired', attempt.queued, UNCONFIRMED_OWN_LINE);
      return;
    }
    if (attempt?.lastKey && (submittedBusyMail(attempt) || (timedOut && !this.isIdleRepaintMail(attempt)))) {
      // Existing stale-line cleanup can still serve a read or withdrawn batch.
      // Keep any remaining IDs from the uncertain submit out of fresh pastes.
      this.markStaleMail(attempt, true);
      if (attempt.cancelled) {
        if (!attempt.finished?.()) {
          this.confirmedMailVersion++;
          attempt.report?.('nudge-retired', true, 'stale-line');
        }
      } else if (timedOut) {
        this.confirmedMailVersion++;
        attempt.observeOnly = true;
        this.busyMailHold = { attempt, since: performance.now() };
        this.occupiedMailReason(attempt);
        attempt.report?.('nudge-expired', true, UNCONFIRMED_OWN_LINE);
        return;
      } else {
        this.releaseMail(attempt, UNCONFIRMED_OWN_LINE);
        return;
      }
    }
    if (attempt?.lastKey?.idleTurn) attempt.lastKey.idleTurn.receiptUntil = 0;
    if (attempt && !attempt.interruptedPaste && (reason === 'stale-cleanup-timeout' || reason === 'stale-line' || timedOut) &&
      attempt.editRevision === this.promptInputRevision && attempt.queuedInputVersion === this.inputQueueVersion) {
      this.occupiedMailReason(attempt);
      if (this.isIdleRepaintMail(attempt) && timedOut) {
        attempt.observeOnly = true;
      }
      this.expiredMail = Object.assign(attempt, { releaseAt: performance.now() + MAIL_RECOVERY_MS });
    }
    attempt?.report?.('nudge-expired', attempt.queued, reason);
  }

  /** Receipt observation needs no writer slot or rate-limit allowance. */
  private checkIdleMailDeadline(): void {
    const attempt = this.unconfirmedNudge;
    const turn = firstIdleTurn(attempt);
    if (attempt && turn && !this.inboxReceipt && performance.now() >= attempt.expiresAt) {
      if (this.renderer.hasPendingWrites) {
        if (performance.now() < turn.receiptUntil) return;
      } else this.mailDraftCleared(attempt, this.mailComposer(attempt));
      if (performance.now() >= mailReceiptDeadline(attempt)) this.expireMail('confirmation-timeout');
    }
    if (this.idleMailHold) this.markStaleMail(this.idleMailHold.attempt, false);
  }

  /** Rate limits still allow receipt expiry, batch retirement and ownership checks. */
  checkMailDeadline(): string | undefined;
  checkMailDeadline(confirm: () => Promise<unknown>): string | undefined | Promise<undefined>;
  checkMailDeadline(confirm?: () => Promise<unknown>): string | undefined | Promise<undefined> {
    this.checkIdleMailDeadline();
    this.releaseMailIfDue(Date.now);
    if (this.idleMailHold) return UNCONFIRMED_OWN_LINE;
    const attempt = this.unconfirmedNudge;
    if (attempt && !this.inboxReceipt && performance.now() >= attempt.expiresAt) {
      // Use the same serialised receipt and cleanup slot as a due schedule.
      if (confirm && this.agent === 'codex' && attempt.lastKey) return confirm().then(() => undefined);
      if (submittedBusyMail(attempt) || (attempt.lastKey && !attempt.lastKey.idleTurn) ||
        (this.isIdleRepaintMail(attempt) &&
        (this.renderer.hasPendingWrites || !this.mailDraftCleared(attempt, this.mailComposer(attempt))))) {
        this.expireMail('confirmation-timeout');
      }
    }
    if (this.busyMailHold) return UNCONFIRMED_OWN_LINE;
    if (this.expiredMail?.observeOnly) return OCCUPIED_OWN_LINE;
    if (!firstIdleTurn(this.unconfirmedNudge)) return this.occupiedMailReason();
  }

  /** A null batch only observes the previous submit. It cannot type a body or retry a key. */
  deliverMailNudge(batch: MailNudge | null, now: () => number, onWrite?: () => void,
    onConfirmed?: MailConfirmed, mayQueue = () => true,
    onCleanupTimeout?: (ids: string[], typedChars: number) => void): Promise<MailNudgeResult> {
    this.checkIdleMailDeadline();
    // The selected batch can still include IDs retired by the release.
    if (this.releaseMailIfDue(now)) return Promise.resolve({ outcome: 'wait', reason: this.occupiedMailReason() });
    if (this.idleMailHold) return Promise.resolve({ outcome: 'wait', reason: UNCONFIRMED_OWN_LINE });
    if (!this.painted) return Promise.resolve({ outcome: 'wait', reason: 'not-painted' });
    if (!this.agentModule?.nudge || !this.agentModule.input?.submit) {
      return Promise.resolve({ outcome: 'unknown', reason: 'no-reader' });
    }
    if (batch && !this.hasUnconfirmedMail && !this.hasStaleMail && !this.expiredMail && !this.busyMailHold) {
      const state = this.nudgeState(now(), mayQueue() ? undefined : 'skip', true);
      if (!state.ready) return Promise.resolve(blockedMail(state.reason));
    }
    return this.mailSlot(batch, onConfirmed, async input => {
      const result = await this.deliverMailInQueue(batch, now, mayQueue, input, onWrite, onCleanupTimeout);
      const attempt = this.unconfirmedNudge;
      // Codex takes its own retained-draft cleanup path when the first check ends.
      if (batch && onConfirmed && this.agent !== 'codex' && attempt?.pendingReason === 'pending-submit' && !attempt.startedQueued &&
        !attempt.lastKey && !attempt.onPaint) this.watchMailEcho(attempt, onConfirmed);
      return result;
    });
  }

  private mailSlot(batch: MailNudge | null, onConfirmed: MailConfirmed | undefined,
    deliver: (input: { acceptedChars: number }) => Promise<MailNudgeResult>): Promise<MailNudgeResult> {
    if (this.mailSlotTimedOut) return Promise.resolve({ outcome: 'wait', reason: 'input-queue' });
    // The input queue and a resumed attempt can outlive the inbox entries.
    const heldIds = new Set<string>();
    collectBatchIds(batch, heldIds);
    this.activeMailIds?.add(heldIds);
    const confirmed = this.confirmedMailVersion;
    let abandoned = false;
    let timer: NodeJS.Timeout;
    const waitingForSlot = new Promise<MailNudgeResult>(resolve => {
      timer = setTimeout(() => {
        abandoned = this.mailSlotTimedOut = true;
        resolve({ outcome: 'wait', reason: 'input-queue' });
      }, NUDGE_QUIET_MS);
    });
    this.submissionsQueued++;
    const run = this.writeChain.then(async (): Promise<MailNudgeResult> => {
      clearTimeout(timer);
      if (abandoned) {
        this.mailSlotTimedOut = false;
        return { outcome: 'wait', reason: 'input-queue' };
      }
      // A schedule and a mail scan can both select the same waiting IDs. If an
      // earlier slot confirmed mail, let the scheduler select a fresh batch.
      if (confirmed !== this.confirmedMailVersion) return { outcome: 'wait' };
      this.collectMailIds(heldIds);
      let result: MailNudgeResult;
      // A resumed delivery counts only the input it writes in this slot.
      const input = { acceptedChars: 0 };
      try {
        if (this.mailReminder.pending && !await this.clearUnsentReminder()) return { outcome: 'wait', reason: 'pending' };
        result = await this.withSubmitGuard(() => deliver(input));
      } catch (error) {
        if (error instanceof PersonInputQueued) result = this.yieldMailToPerson();
        else {
          if (error instanceof SessionProgramEndedError) this.expireMail('session-ended');
          if (error instanceof SessionInputFailedError) this.expireMail('input-failed');
          throw error;
        }
      }
      if (result.outcome === 'sent') {
        try { onConfirmed?.(result.ids, result.queued, result.readDuringPaste); }
        finally { this.confirmedMailVersion++; }
      }
      if (result.outcome === 'wait' && result.reason === 'other-input-arrived') result.acceptedChars = input.acceptedChars;
      return result;
    });
    const finish = () => { this.submissionsQueued--; this.activeMailIds?.delete(heldIds); };
    this.writeChain = run.then(finish, finish);
    return Promise.race([run, waitingForSlot]);
  }

  private awaitingMailEcho(attempt: MailAttempt): boolean {
    return this.unconfirmedNudge === attempt && !attempt.lastKey && !attempt.cancelled && !attempt.released &&
      attempt.queuedInputVersion === this.inputQueueVersion && attempt.editRevision === this.promptInputRevision &&
      attempt.ptyWriteRevision === this.ptyWriteRevision && performance.now() < attempt.expiresAt &&
      this.scheduleDraft === null && !this.isKilled && !this.exited && !this.programEnded &&
      attempt.current?.() !== false && !attempt.finished?.('any');
  }

  /** Finish the already charged idle paste on a late repaint. No new body, queue key or retry. */
  private watchMailEcho(attempt: MailAttempt, onConfirmed: MailConfirmed): void {
    let checking = false;
    const check = async () => {
      const output = this.outputVersion;
      let timedOut = false;
      try {
        if (!this.awaitingMailEcho(attempt) || !this.canInspectDraft(attempt.typedAtOutput)) return;
        const frame = this.mailComposer(attempt);
        if (!frame.exact || frame.queued) return;
        const result = await this.mailSlot(attempt, onConfirmed, async input => {
          if (!this.awaitingMailEcho(attempt)) return { outcome: 'wait' };
          const settleMs = this.agentModule?.input?.submit?.settleMs ?? TYPED_SUBMIT_SETTLE_MS;
          const deadline = performance.now() + settleMs;
          const sent = await this.submitMailNudge(attempt, deadline, settleMs, () => false, input, undefined, true);
          timedOut = performance.now() >= deadline;
          return this.mailSubmitResult(attempt, sent);
        });
        if (result.outcome === 'unconfirmed') attempt.report?.('nudge-unconfirmed', result.queued);
        if (result.outcome === 'wait' && result.reason === 'input-queue') timedOut = true;
      } finally {
        checking = false;
        if (!this.awaitingMailEcho(attempt)) attempt.onPaint = undefined;
        else if (timedOut || this.outputVersion !== output || this.renderer.hasPendingWrites) attempt.onPaint?.();
      }
    };
    // Coalesce a burst of PTY writes. Include the repaint at the end of the first drain.
    attempt.onPaint = () => {
      if (checking) return;
      checking = true;
      setTimeout(() => {
        void check().catch(() => this.logger.warn('late mail submit failed', { id: this.id }));
      }, NUDGE_SUBMIT_POLL_MS).unref();
    };
    attempt.onPaint();
  }

  private async deliverMailInQueue(batch: MailNudge | null, now: () => number, mayQueue: () => boolean,
    input: { acceptedChars: number }, onWrite?: () => void,
    onCleanupTimeout?: (ids: string[], typedChars: number) => void): Promise<MailNudgeResult> {
    const receipt = this.takeInboxReceipt();
    if (receipt) return receipt;
    // A queued submit whose retained body was cleared before the viewer key
    // can only observe its receipt. An unruled editor may have no input span.
    if (!this.unconfirmedNudge?.receiptOnly && await this.waitForViewerRedraw() === 'draft')
      return { outcome: 'wait', reason: 'draft' };
    const afterWait = this.takeInboxReceipt();
    if (afterWait) return afterWait;
    if (this.releaseMailIfDue()) return { outcome: 'wait', reason: this.occupiedMailReason() };
    // A preceding writer or a rate-limited scan may have expired this attempt.
    if (this.idleMailHold) return { outcome: 'wait', reason: UNCONFIRMED_OWN_LINE };
    const submit = this.agentModule?.input?.submit;
    if (this.scheduleDraft !== null) return { outcome: 'wait', reason: 'pending-schedule' };
    if (!this.painted) return { outcome: 'wait', reason: 'not-painted' };
    if (!submit || !this.agentModule?.nudge) return { outcome: 'unknown', reason: 'no-reader' };
    const settleMs = submit.settleMs ?? TYPED_SUBMIT_SETTLE_MS;
    let deadline = performance.now() + settleMs;
    const selectedAt = this.confirmedMailVersion;
    const drained = await this.flushOutputBefore(deadline);
    const drainedReceipt = this.takeInboxReceipt();
    if (drainedReceipt) return drainedReceipt;
    if (this.releaseMailIfDue()) return { outcome: 'wait', reason: this.occupiedMailReason() };
    // A late read can invalidate the selection while this slot drains.
    if (selectedAt !== this.confirmedMailVersion) return { outcome: 'wait' };
    if (drained !== this.outputVersion) {
      const attempt = this.unconfirmedNudge;
      if (attempt && performance.now() >= mailReceiptDeadline(attempt)) {
        this.expireMail('renderer-timeout');
      }
      return { outcome: 'wait', reason: this.idleMailHold || this.busyMailHold ? UNCONFIRMED_OWN_LINE : 'renderer-timeout' };
    }
    if (this.agent === 'hermes' && !this.beginHermesSubmission(now())) return { outcome: 'wait', reason: 'prompt' };
    const busyHold = this.busyMailHold;
    if (busyHold) {
      const { attempt } = busyHold;
      if (attempt.receiptMaskedByPrompt && attempt.current?.() === false) {
        this.releaseMail(attempt, UNCONFIRMED_OWN_LINE);
        return { outcome: 'wait' };
      }
      const composer = this.mailComposer(attempt);
      if (composer.acknowledged || (attempt.receiptMaskedByPrompt && this.mailDraftCleared(attempt, composer))) {
        this.releaseMail(attempt, 'queue-receipt');
        return { outcome: 'sent', ids: attempt.ids, queued: true };
      }
      if (composer.empty && !composer.ownDraft) {
        this.releaseMail(attempt, UNCONFIRMED_OWN_LINE);
        return { outcome: 'wait' };
      }
      return { outcome: 'wait', reason: UNCONFIRMED_OWN_LINE };
    }
    if (!this.hasUnconfirmedMail) this.expireMail('other-input-arrived');
    const covered = this.unconfirmedNudge;
    if (covered?.interruptedPaste) {
      this.markStaleMail(covered, true);
      if (!covered.cancelled) {
        if (!batch) return { outcome: 'wait', reason: 'pending-submit' };
        this.submitGuard?.signal.throwIfAborted();
        const view = this.nudgeView();
        const draft = covered.ptyWriteRevision === this.ptyWriteRevision && covered.queuedInputVersion === this.inputQueueVersion &&
          this.canInspectDraft(covered.typedAtOutput) && !this.getStalled() &&
          !hasNudgePrompt(view.rows, this.agentModule, view.viewportRows, view.styled, view.viewportCols) && agyMailDraft(view, covered.line);
        if (!draft) return { outcome: 'wait', reason: 'pending-submit' };
        const queued = draft === 'queue';
        if (queued && !mayQueue()) return { outcome: 'wait', reason: 'busy' };
        if (this.writeMailSubmitKey(covered, queued) === null) return { outcome: 'wait' };
        // The key finishes this paste. Even an unchanged editor must never invite another write.
        this.unconfirmedNudge = undefined;
        covered.report?.('nudge-submitted', queued);
        onWrite?.();
        return { outcome: 'sent', ids: covered.ids, queued };
      }
    }
    let previous = this.unconfirmedNudge;
    if (!this.expiredMail && this.lastMail && this.hasRestoredMail) {
      previous = this.unconfirmedNudge = this.lastMail;
      if (!previous.cancelled) previous.report?.('nudge-pending-stale', previous.queued, 'batch-finished');
      (previous.cancelled ??= {}).restored = true;
      previous.expiresAt = performance.now() + MAIL_PENDING_MS;
    }
    let composer = previous && this.mailComposer(previous);
    if (previous?.expiredRetry && previous.lastKey?.idleTurn && composer?.empty &&
      !composer.queued && !composer.ownDraft && previous.finished?.('any')) {
      previous.cancelled ??= {};
    }
    if (previous && composer && this.cancelStaleMail(previous, composer)) {
      if (this.unconfirmedNudge || selectedAt !== this.confirmedMailVersion) return { outcome: 'wait', reason: 'stale-line' };
      previous = undefined;
    }
    // Cancellation can transfer a restored line to recovery on this very scan.
    if (this.expiredMail) {
      const owned = this.expiredMail;
      if (owned.editRevision !== this.promptInputRevision || owned.queuedInputVersion !== this.inputQueueVersion) {
        this.expiredMail = undefined;
      }
      else {
        this.markStaleMail(owned, true);
        const panelHold = this.panelHoldReason(owned.line);
        if (panelHold) return { outcome: 'wait', reason: panelHold };
        this.submitGuard?.signal.throwIfAborted();
        const retained = this.agentModule.nudge.retainedDraft !== undefined;
        const recovered = this.mailComposer(owned, retained ? 'retained' : undefined, owned.lastEdit);
        const proofMissing = !recovered.exact && !recovered.ownDraft && !recovered.empty && !recovered.acknowledged &&
          performance.now() >= owned.expiresAt;
        const held = proofMissing ? 'expired-line-ownership-unproved' :
          owned.observeOnly ? OCCUPIED_OWN_LINE : this.occupiedMailReason(owned) ?? 'expired-line';
        if (owned.cancelled && !owned.current && owned.lastKey?.output === this.outputVersion) {
          // A peer read can finish the batch before its Enter reaches the
          // editor. The frame from before that key cannot authorise a clear.
          return { outcome: 'wait', reason: held };
        }
        const shape = recovered.retained;
        const editing = retained && (owned.lastEdit !== undefined || shape?.key === '\x7f' ||
          (owned.cancelled !== undefined && owned.lastKey !== undefined));
        const checked = retained || recovered.exact || !recovered.safe || this.agent === 'codex'
          ? recovered : this.mailComposer(owned, 'ignore-invisible');
        const emptyEditor = recovered.empty && !recovered.ownDraft && !checked.exact && !shape;
        const retry = owned.expiredRetry;
        const idleTurn = owned.lastKey?.idleTurn;
        if (!editing && !owned.cancelled && (retry || idleTurn || owned.observeOnly) && owned.clearOutput === undefined &&
          this.outputVersion !== owned.lastKey?.output && recovered.safe && !recovered.ownDraft &&
          (this.mailDraftCleared(owned, recovered) || recovered.turnStarted)) {
          this.expiredMail = undefined;
          if (owned.observeOnly) this.lastMail = undefined;
          return { outcome: 'sent', ids: owned.ids, queued: owned.queued };
        }
        if (idleTurn && retry && !owned.cancelled && performance.now() < idleTurn.receiptUntil) {
          if (idleTurn.running) {
            // The checked recovery Enter started a turn of its own.
            this.expiredMail = undefined;
            this.unconfirmedNudge = owned;
            return { outcome: 'wait', reason: 'pending-confirmation' };
          }
          if (!shape && !recovered.exact && performance.now() < owned.expiresAt) return { outcome: 'wait', reason: 'pending-confirmation' };
          if (performance.now() >= retry.until) idleTurn.receiptUntil = 0;
        }
        if (owned.clearOutput !== undefined && this.outputVersion === owned.clearOutput) {
          return { outcome: 'wait', reason: 'expired-line-clearing' };
        }
        // Another turn can hide this editor for longer than the confirmation
        // window. Keep the line for the next idle scan, including empty repaints.
        if (idleTurn && owned.clearOutput === undefined && (!owned.cancelled || idleTurn.interrupted)) {
          const waitingForRestore = idleTurn.interrupted && recovered.empty && !recovered.ownDraft && !shape;
          if ((!owned.cancelled && batch === null) || recovered.queued || waitingForRestore) return { outcome: 'wait', reason: held };
        }
        if (emptyEditor) {
          this.expiredMail = undefined;
          this.lastMail = undefined;
        } else if (owned.observeOnly) {
          return { outcome: 'wait', reason: held };
        } else if (editing) {
          if (!shape || (owned.lastEdit && owned.lastEdit.ptyWriteRevision !== this.ptyWriteRevision) ||
            this.answerablePrompt(this.renderer.snapshot().screen)) return { outcome: 'wait', reason: held };
          const output = this.outputVersion;
          this.writePty(shape.key, owned);
          owned.clearOutput = output;
          owned.lastEdit = { ...shape, ptyWriteRevision: this.ptyWriteRevision };
          this.reportInputRevision++;
          owned.report?.('nudge-clear-sent', owned.queued, owned.cancelled ? 'stale-line' : 'expired-line');
          return { outcome: 'wait', reason: 'expired-line-clearing' };
        } else if (owned.clearOutput !== undefined) {
          return { outcome: 'wait', reason: 'expired-line-clearing' };
        } else if (this.agent === 'codex' && !owned.cancelled) {
          if (!batch || owned.lastKey || !recovered.exact || owned.ptyWriteRevision !== this.ptyWriteRevision ||
            this.answerablePrompt(this.renderer.snapshot().screen)) return { outcome: 'wait', reason: held };
          // Only the paste was seen. Resume the ordinary first submit below.
          this.expiredMail = undefined;
          previous = this.unconfirmedNudge = owned;
          composer = recovered;
        } else if (checked.exact && checked.safe &&
          (!this.answerablePrompt(this.renderer.snapshot().screen) || this.planPanelOpen())) {
          if (!owned.lastKey && !owned.cancelled && !checked.queued && this.agentModule.nudge.idleMailEditor) {
            // A delayed echo belongs to the first Enter, with its usual caret and receipt checks.
            this.expiredMail = undefined;
            this.unconfirmedNudge = owned;
            return { outcome: 'wait', reason: 'pending-submit' };
          }
          if (!idleTurn && !owned.cancelled && !retry && !checked.queued) {
            // The old Enter may have met a finishing turn. Retry only the
            // untouched line in the idle editor, once, inside this input slot.
            if (!recovered.retryReady || (recovered.transcript && !recovered.exact)) return { outcome: 'wait', reason: held };
            const output = this.outputVersion;
            const keyChars = this.writeMailSubmitKey(owned, false);
            if (keyChars === null) return { outcome: 'wait', reason: this.panelHoldReason(owned.line) ?? 'side-panel-open' };
            input.acceptedChars += keyChars;
            const enteredAt = performance.now();
            const until = enteredAt + settleMs;
            owned.lastKey = { output, draftSeen: true, exact: recovered.exact, retried: true,
              idleTurn: this.agentModule.nudge.idleMailEditor && { prompt: recovered.prompt,
                receiptUntil: enteredAt + MAIL_RUNNING_RECEIPT_MS },
              busyEnter: recovered.transcript && { settleUntil: until, transcript: recovered.transcript } };
            owned.expiredRetry = { output, until };
            owned.expiresAt = enteredAt + MAIL_PENDING_MS;
            owned.report?.('nudge-retried', owned.queued, 'expired-line');
            onWrite?.();
            return { outcome: 'wait', reason: 'pending-confirmation' };
          }
          if (!owned.cancelled && retry && performance.now() < retry.until) {
            return { outcome: 'wait', reason: 'pending-confirmation' };
          }
          // Clear the proved line before selecting fresh mail. Wrapped prefixes
          // are checked one row at a time by the retained editor path above.
          if (this.viewerEditUndrawn()) return { outcome: 'wait', reason: 'other-input-arrived' };
          const clearOutput = this.outputVersion;
          this.writePty('\x15', owned);
          owned.clearOutput = clearOutput;
          if (retained) owned.lastEdit = { key: '\x15', bodyLength: owned.line.length, ptyWriteRevision: this.ptyWriteRevision };
          this.reportInputRevision++;
          owned.report?.('nudge-clear-sent', owned.queued, owned.cancelled ? 'stale-line' : 'expired-line');
          return { outcome: 'wait', reason: 'expired-line-cleared' };
        } else {
          return { outcome: 'wait', reason: held };
        }
      }
    }
    if (previous && composer && this.mailDraftCleared(previous, composer)) {
      this.unconfirmedNudge = undefined;
      return { outcome: 'sent', ids: previous.ids, queued: previous.queued };
    }
    const submittedCodex = previous?.lastKey && this.agent === 'codex';
    if (previous && (submittedCodex || this.isIdleRepaintMail(previous)) && performance.now() >= previous.expiresAt) {
      this.expireMail('confirmation-timeout');
      return { outcome: 'wait', reason: submittedCodex ? undefined : OCCUPIED_OWN_LINE };
    }
    if (previous && submittedBusyMail(previous)) {
      if (performance.now() >= previous.expiresAt) {
        this.expireMail('confirmation-timeout');
        return { outcome: 'wait', reason: UNCONFIRMED_OWN_LINE };
      }
      // A hint without a receipt, or a temporarily hidden editor, can follow
      // an accepted Enter. Keep the attempt instead of falling back to paste.
      if (previous.receiptMaskedByPrompt || !composer?.exact || !composer.queued ||
        (previous.lastKey?.retried && previous.audited) || batch === null) {
        return { outcome: 'wait', reason: 'pending-confirmation' };
      }
    }
    const turn = previous?.lastKey?.idleTurn;
    if ((submittedCodex && composer?.exact) || (turn?.running && performance.now() < turn.receiptUntil)) {
      return { outcome: 'wait', reason: 'pending-confirmation' };
    }
    // The first slot may have seen only part of the paste. An idle empty
    // repaint cannot complete it. Let a fresh batch pass the normal input gates.
    if (previous && (previous.receiptOnly || !composer?.exact ||
      (turn && performance.now() >= previous.expiresAt))) {
      const idle = composer?.empty && !composer.ownDraft && this.nudgeState(now(), 'skip', true).ready;
      const waitingForIdleEcho = !previous.startedQueued && !!this.agentModule.nudge.requireIdleMailEcho;
      const lostPaste = !previous.lastKey && !waitingForIdleEcho && (previous.needsDraft || previous.startedQueued) && idle;
      const missingReceipt = previous.lastKey?.receiptBefore !== undefined && idle;
      if (lostPaste || missingReceipt || performance.now() >= previous.expiresAt) {
        this.expireMail(idle && previous.lastKey?.idleTurn === undefined ? 'empty-composer' : 'confirmation-timeout');
        // Expiry transferred this attempt to recovery. Keep the recipient on
        // the scheduler even if an inbox read emptied the waiting batch.
        if (this.idleMailHold) return { outcome: 'wait', reason: UNCONFIRMED_OWN_LINE };
        if (this.hasOwnedExpiredMail) return { outcome: 'wait', reason: this.occupiedMailReason(previous) ?? 'expired-line' };
        previous = undefined;
      } else if (previous.needsDraft && !previous.lastKey && !composer?.ownDraft) {
        return { outcome: 'wait', reason: 'pending-submit' };
      }
    }
    if (previous && turn) {
      if (batch && composer?.exact && composer.freshEditor && !turn.interrupted && !previous.audited) {
        previous.audited = true;
        return { outcome: 'unconfirmed', ids: previous.ids, queued: previous.queued };
      }
      return { outcome: 'wait', reason: this.nudgeState(now(), undefined, true).reason ?? 'pending-confirmation' };
    }
    // A delayed queue repaint can arrive on a later scan. Keep the same IDs
    // pending without retyping the body into the newly cleared editor.
    if (previous?.lastKey?.receiptBefore !== undefined && (previous.receiptOnly || !composer?.exact)) {
      const pendingIds = previous.ids;
      if (batch === null || batch.ids.some(id => pendingIds.includes(id))) return { outcome: 'wait', reason: 'pending-queue-receipt' };
      // All those IDs have left the waiting batch (for example, the agent
      // read them). A new batch can now use the available composer.
      this.expireMail('batch-changed');
      previous = undefined;
    }
    // A finishing Hermes turn can move the pasted line into its idle composer
    // after Tab. Unrelated output tells us nothing about that handoff.
    const repaintUntil = previous?.lastKey?.repaintUntil;
    if (repaintUntil !== undefined && performance.now() < repaintUntil && !composer?.exact) return { outcome: 'wait' };
    if (batch === null) {
      // A submitted line with no signal can yield an empty composer to a due
      // schedule. Its IDs still wait for the next eligible mailbox scan.
      if (previous?.lastKey && composer?.empty && !composer.ownDraft) this.expireMail('empty-composer');
      return { outcome: 'wait' };
    }
    if (!previous && batch.ids.length === 0) return { outcome: 'done' };
    // A slow drain can end the retry's confirmation window. Finish that
    // observation on the next scan before sending any further key.
    if (previous?.lastKey?.retried && !previous.audited && composer?.exact) {
      previous.audited = true;
      return { outcome: 'unconfirmed', ids: previous.ids, queued: previous.queued };
    }
    const resume = previous !== undefined && (!previous.lastKey || composer?.exact === true);
    let attempt = resume ? previous : undefined;
    if (!attempt) {
      if (batch.current?.() === false) return { outcome: 'wait', reason: 'notice-changed' };
      // An available empty composer can receive waiting mail again after a submit without a signal.
      const state = this.nudgeState(now(), mayQueue() ? undefined : 'skip', true);
      if (!state.ready) return blockedMail(state.reason);
      this.expireMail('empty-composer');
      if (batch.ids.length === 0) return { outcome: 'done' };
      const { screen, lines, promptRows } = this.renderer.snapshot();
      if (this.answerablePrompt(screen)) return { outcome: 'wait', reason: 'prompt' };
      const placeholdersBefore = submit.pastePlaceholder &&
        Date.now() - Math.max(this.lastInputAt, this.lastChange) >= TYPED_PLACEHOLDER_SETTLE_MS
        ? this.visiblePastePlaceholders() : undefined;
      this.stalePrompts.noteInput(screen, this.agent, this.renderer.promptStyles(lines), promptRows);
      this.lastInputData = batch.line + this.nudgeSubmit(state.queued);
      this.lastInputAt = Date.now();
      this.inputVersion++;
      this.promptInputRevision++;
      const needsDraft = (state.paneQuiet && this.agentModule.nudge.queueKey !== undefined) ||
        (!state.queued && !!this.agentModule.nudge.requireIdleMailEcho);
      const fresh: MailAttempt = { ...batch, startedQueued: state.queued, queued: state.queued, editRevision: this.promptInputRevision,
        ptyWriteRevision: this.ptyWriteRevision,
        queuedInputVersion: this.inputQueueVersion,
        typedAtOutput: this.outputVersion, expiresAt: performance.now() + MAIL_PENDING_MS,
        placeholdersBefore, needsDraft, suggestionBeforePaste: state.suggestion, audited: false };
      attempt = fresh;
      try {
        await this.writeData(batch.line, chunk => {
          if (chunk.length) this.reportInputRevision++;
          const first = input.acceptedChars === 0;
          input.acceptedChars += chunk.length;
          if (input.acceptedChars === batch.line.length && this.agentModule?.nudge?.ownsMailDraft) this.lastMailBody = { attempt: fresh };
          if (first) {
            this.releasedMailBody = undefined;
            this.lastMail = attempt;
            batch.report?.('nudge-typed', state.queued);
            onWrite?.();
          }
        }, attempt);
      } catch (error) {
        const typedChars = input.acceptedChars;
        if (error instanceof AutomaticInputHeld) {
          if (typedChars) this.unconfirmedNudge = attempt;
          return { outcome: 'wait', reason: error.reason };
        }
        if (error instanceof PersonInputQueued) {
          this.unconfirmedNudge = attempt;
          return this.yieldMailToPerson(typedChars);
        }
        if (typedChars && attempt.startedQueued && this.agentModule.nudge.queuedLine) {
          this.unconfirmedNudge = attempt;
          try { await this.cleanUnsubmittedMail(attempt, typedChars, onCleanupTimeout); }
          catch (cleanupError) {
            if (!(cleanupError instanceof PersonInputQueued)) throw cleanupError;
            this.yieldMailToPerson(typedChars);
          }
        }
        throw new MailNudgeWriteError(typedChars, error);
      }
      this.unconfirmedNudge = attempt;
    }
    if (!resume || (this.agent === 'codex' && performance.now() >= attempt.expiresAt)) {
      const delay = this.typedSubmitDelay(attempt.line);
      deadline += delay;
      await this.pauseSubmit(delay);
    }

    this.refuseIfEnded();
    const mayRetry = !attempt.lastKey && this.agent !== 'codex';
    let result: 'sent' | 'exact' | 'wait' | undefined;
    try {
      result = await this.submitMailNudge(attempt, deadline, settleMs, mayQueue, input, resume ? onWrite : undefined);
      if (result === 'exact' && mayRetry && !submittedBusyMail(attempt) && !attempt.lastKey?.idleTurn) {
        result = await this.submitMailNudge(attempt, performance.now() + settleMs, settleMs, mayQueue, input);
      }
    } finally {
      if (!attempt.released && result !== 'sent' && !attempt.cancelled && !attempt.lastKey &&
        !this.submitGuard?.signal.aborted) {
        if (attempt.startedQueued && this.agentModule.nudge.queuedLine) {
          await this.cleanUnsubmittedMail(attempt, attempt.line.length, onCleanupTimeout);
        } else if (this.agent === 'codex' && result === 'wait' && attempt === this.unconfirmedNudge) {
          this.clearRetainedMail(attempt);
        }
      }
    }
    return this.mailSubmitResult(attempt, result);
  }

  private mailSubmitResult(attempt: MailAttempt, result: 'sent' | 'exact' | 'wait'): MailNudgeResult {
    const inboxReceipt = this.takeInboxReceipt(result === 'sent' && attempt.queued);
    if (inboxReceipt) return inboxReceipt;
    if (attempt.released) return { outcome: 'wait' };
    if (result === 'sent') {
      this.unconfirmedNudge = undefined;
      return { outcome: 'sent', ids: attempt.ids, queued: attempt.queued };
    }
    if (result === 'exact' && !attempt.audited) {
      attempt.audited = true;
      attempt.pendingReason = undefined;
      return { outcome: 'unconfirmed', ids: attempt.ids, queued: attempt.queued };
    }
    const panelHold = this.panelHoldReason(attempt.line);
    if (panelHold && !attempt.lastKey) return { outcome: 'wait', reason: panelHold };
    if (this.unconfirmedNudge === attempt && !attempt.cancelled && !attempt.audited) {
      const reason = attempt.lastKey?.receiptBefore !== undefined ? 'pending-queue-receipt'
        : attempt.lastKey ? 'pending-confirmation' : 'pending-submit';
      if (attempt.pendingReason !== reason) attempt.report?.('nudge-pending', attempt.queued, reason);
      attempt.pendingReason = reason;
    }
    return { outcome: 'wait' };
  }

  private markStaleMail(attempt: MailAttempt, checkFinished: boolean): void {
    if (attempt.cancelled) return;
    const reason = attempt.current?.() === false ? 'notice-no-longer-waiting' :
      checkFinished && attempt.finished?.(this.agentModule?.nudge?.idleMailEditor ? 'any' : 'all') ? 'batch-finished' : undefined;
    if (reason) {
      attempt.cancelled = {};
      attempt.report?.('nudge-pending-stale', attempt.queued, reason);
    }
  }

  /**
   * An idle batch can end without a hold only when every selected message
   * left the inbox without an inbox read, and a known input box shows none
   * of our line. `finished()` is not enough: a marking read also leaves the
   * inbox, and that batch keeps the ordinary confirmation. Waiting mail is
   * confirmed only by an inbox read. An exact or partial line, a draft, or
   * an unknown composer keeps the attempt. This check sends no key.
   */
  private withdrawnIdleClear(attempt: MailAttempt, composer?: ReturnType<Session['mailComposer']>): boolean {
    if (attempt.leftWithoutRead?.() !== true || this.renderer.hasPendingWrites) return false;
    const frame = composer ?? this.mailComposer(attempt);
    return frame.safe && frame.empty && !frame.exact && !frame.ownDraft;
  }

  private cancelStaleMail(attempt: MailAttempt, composer: ReturnType<Session['mailComposer']>): boolean {
    this.markStaleMail(attempt, false);
    if (firstIdleTurn(attempt)) {
      if (!this.withdrawnIdleClear(attempt, composer)) return false;
      this.expireMail('stale-line-gone');
      return true;
    }
    const cancelled = attempt.cancelled;
    if (!cancelled) return false;
    const output = this.outputVersion;
    if (attempt.editRevision !== this.promptInputRevision || this.mailDraftCleared(attempt, composer) ||
      (output !== (cancelled.clearOutput ?? attempt.typedAtOutput) && composer.empty && !composer.ownDraft)) {
      this.expireMail('stale-line-gone');
    } else if (attempt.lastKey && this.agent === 'codex' && performance.now() >= attempt.expiresAt) {
      this.expireMail('confirmation-timeout');
    } else if (attempt.lastKey && this.agentModule?.nudge?.retainedDraft) {
      this.expireMail(performance.now() >= attempt.expiresAt ? 'stale-cleanup-timeout' : 'stale-line');
    } else if (performance.now() >= attempt.expiresAt && (!composer.exact || cancelled.clearOutput !== undefined)) {
      cancelled.clearOutput = output;
      this.expireMail('stale-cleanup-timeout');
    } else if (composer.exact && cancelled.clearOutput !== output && !this.viewerEditUndrawn() &&
      !this.answerablePrompt(this.renderer.snapshot().screen)) {
      // A partial echo can finish on a later scan. Clear only the exact owned
      // line, then wait for a repaint to confirm that the composer is empty.
      this.writePty('\x15', attempt);
      this.reportInputRevision++;
      cancelled.clearOutput = output;
      attempt.report?.('nudge-clear-sent', attempt.queued, 'stale-line');
    }
    return true;
  }

  /** The console and echo must refer to the same PTY output, requested size and applied geometry. */
  private watchShellFrame(): () => boolean {
    const { outputVersion, screenRevision, reportResizeRevision } = this;
    return () => this.outputVersion === outputVersion && this.screenRevision === screenRevision &&
      this.reportResizeRevision === reportResizeRevision;
  }

  /** A late helper reply must never regain the write slot, even when the
   * helper ignores cancellation or a synchronous spawn delayed the timer. */
  private async checkShellOwner(budget: number, knownPid?: number, beforeSnapshot?: () => void,
    stillComplete?: () => boolean): Promise<number | undefined | 'timeout' | 'changed' | 'resize'> {
    this.refuseIfEnded();
    this.refuseIfInputFailed();
    const guard = this.submitGuard!.signal;
    guard.throwIfAborted();
    if (budget <= 0) return 'timeout';
    const deadline = performance.now() + budget;
    const check = this.ownerCheck = new AbortController();
    const interrupt = () => check.abort('writer');
    guard.addEventListener('abort', interrupt, { once: true });
    const off = this.onExit(() => check.abort('ended'));
    let sampling = knownPid === undefined;
    const unsubscribe = this.onData(() => {
      // A title during process identification can leave the echo intact.
      // Once the console sample starts, any output invalidates its frame.
      if (sampling) check.abort('changed');
      else void this.renderer.flush().then(() => {
        if (this.ownerCheck === check && !check.signal.aborted && !stillComplete?.()) check.abort('changed');
      });
    });
    const timer = setTimeout(() => check.abort('timeout'), Math.ceil(budget));
    try {
      const lookup = this.powerShellOwner!(deadline, knownPid, () => {
        sampling = true;
        beforeSnapshot?.();
      });
      let pid: number | undefined;
      try { pid = await this.waitForSubmit(lookup, check.signal); }
      catch (error) { if (!check.signal.aborted) throw error; }
      this.refuseIfEnded();
      this.refuseIfInputFailed();
      guard.throwIfAborted();
      if (check.signal.reason === 'writer') throw new PersonInputQueued();
      if (check.signal.reason === 'changed') return 'changed';
      if (check.signal.reason === 'resize') return 'resize';
      if (check.signal.aborted || performance.now() >= deadline) return 'timeout';
      return pid;
    } finally {
      clearTimeout(timer);
      unsubscribe();
      off();
      guard.removeEventListener('abort', interrupt);
      this.ownerCheck = undefined;
    }
  }

  /** A parser drain may outlive the input slot. Only this caller can write a key. */
  private async flushOutputBefore(deadline: number, interruptible = true): Promise<number | undefined> {
    const output = await this.renderedBefore(deadline, interruptible);
    this.refuseIfEnded();
    this.refuseIfInputFailed();
    return output;
  }

  /** Read the output queued at this point without letting a stalled screen hold a person's key. */
  private async flushQueuedOutputBefore(deadline = performance.now() + TYPED_SUBMIT_WAIT_MS,
    allowEnded = false): Promise<void> {
    const remaining = deadline - performance.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      if (remaining > 0) {
        const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, remaining); });
        await this.waitForSubmit(Promise.race([this.renderer.flush(), timeout]));
      } else this.submitGuard?.signal.throwIfAborted();
    } finally { if (timer !== undefined) clearTimeout(timer); }
    if (!allowEnded) this.refuseIfEnded();
    this.refuseIfInputFailed();
  }

  private async renderedBefore(deadline: number, interruptible = true,
    signal = this.submitGuard?.signal): Promise<number | undefined> {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return undefined;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), remaining); });
    try {
      let output: number;
      do {
        output = this.outputVersion;
        const pending = Promise.race([this.renderer.flush().then(() => true), timeout]);
        const flushed = interruptible ? await this.waitForSubmit(pending, signal) : await pending;
        if (!flushed || performance.now() >= deadline) return undefined;
      } while (this.outputVersion !== output || this.renderer.hasPendingWrites);
      return output;
    } finally { clearTimeout(timer); }
  }

  /** A failed read must never cost the viewer a key. */
  private readComposer<T>(read: () => T): T | null {
    try { return read(); }
    catch (error) {
      this.composerUnknown = true;
      // Exception messages, stacks and custom names can contain terminal text.
      const cause = error instanceof TypeError ? 'TypeError' : error instanceof RangeError ? 'RangeError' :
        error instanceof Error ? 'Error' : 'unknown';
      if (!this.composerWarnings.has(cause)) {
        this.composerWarnings.add(cause);
        this.logger.warn('input box read failed', { id: this.id, cause });
      }
      return null;
    }
  }

  private checkedComposer() {
    const composer = this.readComposer(() => this.viewerComposer());
    // A successful read can find a question, a shell prompt or no editor at all.
    this.composerUnknown = composer === null;
    return composer;
  }

  /** A hidden cursor can still leave a structurally readable, occupied editor. */
  private viewerComposer(): { signature: string; occupied: boolean; cursorless: boolean } | undefined {
    const reader = this.agentModule?.nudge;
    if (!reader?.inputProof) return undefined;
    const view = this.nudgeView();
    let proofView = view;
    let span = reader.inputProof(proofView).span;
    let cursorless = false;
    if (!span && view.cursorHidden && (this.agent === 'claude' || this.agent === 'agy' || this.agent === 'grok')) {
      // Reuse the agent's full frame, ink and competing-widget checks. The
      // substitute caret only asks where the editor is; it proves no input.
      const column = this.agent === 'grok' ? 6 : 2;
      let first = -1;
      for (let row = view.rows.length - 1; row > 0; row--) {
        if (this.agent === 'grok' ? /^ {2}│ > /u.test(view.rows[row]!) :
          this.agent === 'agy' ? /^>(?: |$)/u.test(view.rows[row]!) :
            /^❯(?:[ \u00a0]|$)/u.test(view.rows[row]!)) { first = row; break; }
      }
      if (first >= 0) {
        proofView = { ...view, cursorHidden: false, cursor: { x: column, y: first } };
        span = reader.inputProof(proofView).span;
        cursorless = span !== undefined;
      }
    }
    if (!span) return undefined;
    const cells = span.editable.map(row => {
      const text = view.rows[row.row]?.slice(row.from, row.to) ?? '';
      return this.agent === 'grok' ? text.replace(/│\s*$/u, '') : text;
    });
    // A painted placeholder or suggestion has text, but the agent's own
    // styled reader recognises it as an empty editor.
    const state = span.occupied ? reader.readiness(proofView) : undefined;
    // A frame move, resize or caret move cannot prove a character's echo.
    return { signature: cells.map(text => text.trimEnd()).join(''),
      occupied: span.occupied && state !== 'ready' && state !== 'queue', cursorless };
  }

  private viewerComposerSignature(): string | undefined {
    return this.checkedComposer()?.signature;
  }

  private viewerCodexDraft(): boolean {
    // Codex's unruled editor can be readable without a framed input span.
    if (this.agent !== 'codex') return false;
    const view = this.nudgeView();
    return this.agentModule?.input?.composerVisible?.(view) === true &&
      this.agentModule?.nudge?.readiness(view) === 'draft';
  }

  private viewerEditElapsed(edit: NonNullable<Session['viewerEdit']>): number {
    // The real monotonic clock also bounds a caller whose injected test clock
    // or stalled event source never moves.
    return Math.max(performance.now() - edit.at, Number(process.hrtime.bigint() - edit.realAt) / 1_000_000);
  }

  private viewerEditPendingEcho(): boolean {
    return this.queuedHumanInputFrames > 0 ||
      (this.viewerEdit !== undefined && this.viewerEditElapsed(this.viewerEdit) < VIEWER_REDRAW_WAIT_MS);
  }

  private viewerEditUndrawn(): boolean {
    if (this.viewerEditPendingEcho()) return true;
    if (!this.viewerEdit && !this.composerUnknown) return false;
    const composer = this.checkedComposer();
    if (this.composerUnknown || (composer?.cursorless && composer.occupied)) return true;
    return this.recentInput && !composer && !this.readComposer(() => this.shellPromptBeforeAgent());
  }

  /** The serial input slot remains owned by the caller while the viewer redraw settles. */
  private async waitForViewerRedraw(holdUnreadable = true): Promise<'draft' | undefined> {
    const guard = new AbortController();
    this.viewerRedrawWaiters.add(guard);
    try {
      this.submitGuard?.signal.throwIfAborted();
      for (;;) {
        if (this.queuedHumanInputFrames) throw new PersonInputQueued();
        guard.signal.throwIfAborted();
        const edit = this.viewerEdit;
        if (!edit) {
          if (this.composerUnknown) this.checkedComposer();
          return this.composerUnknown ? 'draft' : undefined;
        }
        const deadline = edit.at + VIEWER_REDRAW_WAIT_MS;
        while (this.viewerEdit === edit && this.viewerEditElapsed(edit) < VIEWER_REDRAW_WAIT_MS) {
          const output = await this.renderedBefore(deadline, true, guard.signal);
          if (output !== undefined && output > edit.output) {
            const composer = this.viewerComposerSignature();
            if (this.composerUnknown) return 'draft';
            if (composer !== undefined && edit.composer !== undefined && composer !== edit.composer) break;
          }
          const remaining = VIEWER_REDRAW_WAIT_MS - this.viewerEditElapsed(edit);
          if (remaining > 0) await this.pauseSubmit(Math.min(NUDGE_SUBMIT_POLL_MS, remaining), guard.signal);
        }
        if (this.viewerEdit !== edit) continue;
        const composer = this.checkedComposer();
        if (this.composerUnknown || (composer?.occupied && (composer.cursorless || this.agent === 'codex')) ||
          (!composer && this.readComposer(() => this.viewerCodexDraft()) !== false)) return 'draft';
        if (!this.recentInput) { this.viewerEdit = undefined; return; }
        if (!composer) {
          if (this.readComposer(() => this.shellPromptBeforeAgent())) return;
          if (this.composerUnknown) return 'draft';
          if (holdUnreadable) throw new PersonInputQueued();
          return;
        }
        return;
      }
    } finally { this.viewerRedrawWaiters.delete(guard); }
  }

  private clearRetainedMail(attempt: MailAttempt, beforeViewerInput = false): boolean {
    const frame = !attempt.receiptOnly && attempt.cancelled?.clearOutput === undefined &&
      attempt.editRevision === this.promptInputRevision && attempt.ptyWriteRevision === this.ptyWriteRevision &&
      this.canInspectDraft(attempt.typedAtOutput) ? this.mailComposer(attempt) : undefined;
    const retained = !!frame && (!!frame.stagedDraft || (!attempt.lastKey && frame.exact)) &&
      (beforeViewerInput || !this.viewerEditUndrawn());
    if (retained) this.clearStagedMail(attempt, beforeViewerInput);
    if (attempt.lastKey && attempt.queued) attempt.receiptOnly = true;
    return retained;
  }

  private clearStagedMail(attempt: MailAttempt, beforeQueuedInput = false): void {
    // Yielding this slot to a queued person frame clears our exact mail body
    // before that frame reaches the PTY. Once their frame has run, the usual
    // viewer edit guard applies.
    if (!beforeQueuedInput && this.viewerEditUndrawn()) return;
    this.writePty('\x15', attempt);
    this.reportInputRevision++;
    attempt.report?.('nudge-clear-sent', attempt.queued, attempt.lastKey ? 'retained-draft' : 'unsubmitted-line');
    if (attempt === this.unconfirmedNudge && attempt.lastKey?.receiptBefore === undefined) this.expireMail('unsubmitted-line-cleared');
  }

  /** Keep the writer slot until a fresh frame proves the unsent text, or the grace period expires. */
  private async cleanUnsubmittedMail(attempt: MailAttempt, typedChars: number,
    onTimeout?: (ids: string[], typedChars: number) => void): Promise<void> {
    const deadline = performance.now() + (attempt.cleanupTimedOut ? NUDGE_SUBMIT_POLL_MS : MAIL_CLEANUP_MS);
    // A failed chunked paste can own only the prefix accepted by the PTY.
    const written = typedChars === attempt.line.length ? attempt : { ...attempt, line: attempt.line.slice(0, typedChars) };
    while (performance.now() < deadline) {
      try {
        if (await this.flushOutputBefore(deadline) !== this.outputVersion || attempt.editRevision !== this.promptInputRevision) break;
        if (attempt.released) return;
        const frame = this.mailComposer(written);
        if ((frame.stagedDraft || frame.exact) && !this.answerablePrompt(this.renderer.snapshot().screen)) {
          this.clearStagedMail(attempt);
          return;
        }
      } catch (error) {
        if (error instanceof PersonInputQueued) throw error;
        if (this.exited || this.isKilled || this.programEnded || error instanceof SessionInputFailedError) return;
        // A transient read or PTY write failure needs another fresh proof before retrying.
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await this.pauseSubmit(Math.min(remaining, NUDGE_SUBMIT_POLL_MS));
    }
    if (!attempt.cleanupTimedOut) {
      attempt.cleanupTimedOut = true;
      onTimeout?.(attempt.ids, typedChars);
    }
  }

  private canInspectDraft(outputBeforeBody: number): boolean {
    // A queued repaint could already contain a personal edit or a question.
    // Use only a fully rendered frame received since the body, without waiting.
    return !this.renderer.hasPendingWrites && this.outputVersion !== outputBeforeBody &&
      !this.answerablePrompt(this.renderer.snapshot().screen);
  }

  private yieldMailToPerson(typedChars?: number): MailNudgeResult {
    const receipt = this.takeInboxReceipt();
    if (receipt) return receipt;
    const attempt = this.unconfirmedNudge;
    if (attempt && !attempt.interruptedPaste && attempt.editRevision === this.promptInputRevision && attempt.ptyWriteRevision === this.ptyWriteRevision &&
      this.canInspectDraft(attempt.typedAtOutput)) {
      const written = typedChars === undefined ? attempt : { ...attempt, line: attempt.line.slice(0, typedChars) };
      if (!written.line) return { outcome: 'wait', reason: 'other-input-arrived' };
      const composer = this.mailComposer(written);
      if (this.mailDraftCleared(attempt, composer)) {
        this.unconfirmedNudge = undefined;
        return { outcome: 'sent', ids: attempt.ids, queued: attempt.queued };
      }
      if (composer.stagedDraft || (!attempt.lastKey && composer.exact))
        this.clearStagedMail(attempt, this.queuedHumanInputFrames > 0);
    }
    // A queue receipt can still confirm a key that was already written. A
    // subsequent scan must never retry it over the viewer's input.
    if (attempt?.lastKey?.receiptBefore !== undefined) attempt.receiptOnly = true;
    return { outcome: 'wait', reason: 'other-input-arrived' };
  }

  private writeMailSubmitKey(attempt: MailAttempt, queued: boolean): number | null {
    if (this.panelHoldReason(attempt.line)) return null;
    const key = this.nudgeSubmit(queued);
    this.writePty(key, attempt);
    if (this.agent === 'codex' && !queued) this.codexRunningTurn = false;
    this.reportInputRevision++;
    return key.length;
  }

  private async submitMailNudge(attempt: MailAttempt, deadline: number, settleMs: number,
    mayQueue: () => boolean, input: { acceptedChars: number }, onWrite?: () => void, late = false): Promise<'sent' | 'exact' | 'wait'> {
    const staged = attempt.startedQueued && !attempt.lastKey && this.agentModule?.nudge?.stagedDraft !== undefined;
    // Give the final read its own drain budget. The key or clear must use
    // the current editor, including a repaint at the end of the paste window.
    const drainUntil = this.isIdleRepaintMail(attempt) ? Math.min(deadline, attempt.expiresAt)
      : staged ? deadline + settleMs : deadline;
    let before;
    let checkedDraft = false;
    for (;;) {
      if (await this.flushOutputBefore(drainUntil) !== this.outputVersion || this.promptInputRevision !== attempt.editRevision) return 'wait';
      if (this.inboxReceipt || attempt.observeOnly || attempt.released) return 'wait';
      this.submitGuard?.signal.throwIfAborted();
      this.refuseIfEnded();
      before = this.mailComposer(attempt);
      if (late && (!this.awaitingMailEcho(attempt) || !before.exact || before.queued ||
        !this.canInspectDraft(attempt.typedAtOutput))) return 'wait';
      if (this.cancelStaleMail(attempt, before)) return 'wait';
      if (this.mailDraftCleared(attempt, before)) return 'sent';
      if (!before.safe || (this.answerablePrompt(this.renderer.snapshot().screen) &&
        !(this.planPanelOpen() && before.exact))) return 'wait';
      if ((before.queued && !mayQueue()) || (staged && !before.exact && performance.now() >= deadline)) {
        return 'wait';
      }
      if (attempt.lastKey) {
        if (!before.exact) return 'wait';
        // A peer inbox read can precede the first Enter. Finish observing
        // that key normally and move to cleanup only when a retry is due.
        if (attempt.finished?.(!before.queued && this.agentModule?.nudge?.idleMailEditor ? 'any' : 'all')) {
          this.expireMail('stale-line');
          return 'wait';
        }
        // A different turn can start over the still-visible draft after an
        // idle Enter. A retry must not enrol that draft in the new turn.
        if (!attempt.queued && before.queued && (this.agentModule?.nudge?.queuedLine || before.transcript)) return 'wait';
        if (!before.retryReady) return 'wait';
        break;
      }
      const nudge = this.agentModule?.nudge;
      const requiresEcho = before.transcript !== undefined || nudge?.requireIdleMailEcho === 'at-caret' ||
        ((before.queued || attempt.startedQueued) && nudge?.queuedLine !== undefined);
      if (requiresEcho ? before.exact : before.ownDraft || (before.empty && !attempt.needsDraft)) {
        // A queue hint or prompt can arrive during the first Codex reading.
        if (this.agent !== 'codex' || checkedDraft) break;
        checkedDraft = true;
        continue;
      }
      // A partial echo can finish painting within this input slot. Once an
      // occupied frame appears, only the module recognising our body permits a key.
      checkedDraft = false;
      attempt.needsDraft = true;
      await this.pauseSubmit(Math.min(deadline - performance.now(), NUDGE_SUBMIT_POLL_MS));
    }
    this.submitGuard?.signal.throwIfAborted();
    if (performance.now() >= drainUntil) return 'wait';
    attempt.queued = before.queued;
    if (this.panelOpen() && !before.exact) return 'wait';
    const output = this.outputVersion;
    const keyChars = this.writeMailSubmitKey(attempt, attempt.queued);
    if (keyChars === null) return 'wait';
    input.acceptedChars += keyChars;
    const keyedAt = performance.now();
    const repaintUntil = attempt.queued && this.agentModule?.nudge?.queueKeyMayRetainDraft
      ? keyedAt + NUDGE_QUIET_MS : undefined;
    const confirmUntil = keyedAt + settleMs;
    const idleTurn = !attempt.queued && this.agentModule?.nudge?.idleMailEditor
      ? { prompt: before.prompt, receiptUntil: keyedAt + MAIL_RUNNING_RECEIPT_MS }
      : undefined;
    if (idleTurn) this.lastMail = undefined;
    if (idleTurn || this.agent === 'codex' || (attempt.queued && before.transcript && !attempt.lastKey)) {
      attempt.expiresAt = keyedAt + MAIL_PENDING_MS;
    }
    attempt.lastKey = { output, draftSeen: before.ownDraft, exact: before.exact, retried: attempt.lastKey !== undefined, repaintUntil,
      receiptBefore: attempt.queued ? before.receipt : undefined,
      idleTurn,
      busyEnter: before.transcript && { settleUntil: confirmUntil, transcript: before.transcript } };
    if (idleTurn && !attempt.lastKey.retried && attempt.readDuringPaste) {
      // Finish the proved paste once. The recipient already saw these IDs
      // and a subsequent inbox request may no longer return them.
      this.inboxReceipt = { attempt, ids: new Set(), readDuringPaste: attempt.readDuringPaste };
    }
    attempt.report?.(attempt.lastKey.retried ? 'nudge-retried' : 'nudge-submitted', attempt.queued);
    onWrite?.();
    const needsFreshEditor = idleTurn !== undefined ||
      (!attempt.queued && this.agentModule?.nudge?.idleMailRetryRows !== undefined);
    let exact = before.exact && !needsFreshEditor;
    let observed = output;
    while (performance.now() < confirmUntil) {
      if (await this.flushOutputBefore(confirmUntil) !== this.outputVersion) return 'wait';
      if (attempt.observeOnly || attempt.released || (this.inboxReceipt && !submittedBusyMail(attempt))) return 'wait';
      const after = this.mailComposer(attempt);
      if (this.cancelStaleMail(attempt, after)) return 'wait';
      if (this.mailDraftCleared(attempt, after)) return 'sent';
      if (attempt.lastKey.receiptBefore === undefined && this.outputVersion !== output && after.safe && !after.ownDraft &&
        (after.turnStarted || (attempt.queued && !before.acknowledged && after.acknowledged))) return 'sent';
      exact = after.exact && (!needsFreshEditor || after.freshEditor);
      observed = this.outputVersion;
      const remaining = confirmUntil - performance.now();
      if (remaining <= 0) break;
      await this.pauseSubmit(Math.min(remaining, NUDGE_SUBMIT_POLL_MS));
    }
    this.refuseIfEnded();
    return observed === this.outputVersion && exact ? 'exact' : 'wait';
  }

  private mailComposer(attempt: MailAttempt, recovery?: 'ignore-invisible' | 'retained', lastEdit?: RetainedDraftEdit) {
    const raw = this.nudgeView();
    const ignoreInvisible = recovery === 'ignore-invisible';
    const styled = ignoreInvisible ? raw.styled.map(withoutExpiredInvisible) : raw.styled;
    const view = { ...raw, styled, rows: styled.map(line => line.text),
      untrimmedRow: ignoreInvisible ? (y: number, includeUnderline?: boolean) => {
        const row = raw.untrimmedRow(y, includeUnderline);
        return row === undefined ? undefined : withoutExpiredInvisible(row);
      } : raw.untrimmedRow,
      mailbox: true, mailBodyUncontested: attempt.ptyWriteRevision === this.ptyWriteRevision,
      suggestionBeforePaste: attempt.suggestionBeforePaste ?? null };
    const module = this.agentModule!.nudge!;
    const promptOpen = hasNudgePrompt(raw.rows, this.agentModule!, raw.viewportRows, raw.styled, raw.viewportCols);
    if (promptOpen && this.agent === 'agy' && attempt.lastKey?.receiptBefore === false) {
      attempt.receiptMaskedByPrompt = true;
    }
    const safe = (!promptOpen || this.planPanelOpen()) &&
      !module.blocked?.(view) && !this.getStalled();
    const reading = safe ? module.readiness(view) : 'unknown';
    const lastKey = attempt.lastKey;
    const stagedDraft = safe ? module.stagedDraft?.(view, attempt.line) : undefined;
    const needsQueue = reading === 'busy' || reading === 'queue' || (reading === 'draft' && stagedDraft === 'queue');
    // After the key, only the exact draft and caret matter for cleanup.
    const staged = module.stagedDraft && (attempt.startedQueued || lastKey);
    const queued = staged ? (lastKey ? attempt.queued : stagedDraft !== 'idle') :
      reading === 'unknown' || reading === 'input-box-cursor-outside' ? attempt.queued : needsQueue;
    const prior = lastKey?.busyEnter;
    const idleEditor = !queued || lastKey?.idleTurn ? module.idleMailEditor?.(view) : undefined;
    const prompt = idleEditor?.prompt;
    const transcript = queued || attempt.startedQueued || prior ? module.queueTranscript?.(view, attempt.line) : undefined;
    const exact = staged ? (lastKey ? !!stagedDraft : stagedDraft === (queued ? 'queue' : 'idle')) :
      safe && typeof reading !== 'object' && module.readiness({ ...view, expectedDraft: attempt.line, queueDraft: queued && module.queueKey !== undefined,
        requireDraftEnd: module.requireIdleMailEcho === 'at-caret' || transcript !== undefined ||
          (attempt.startedQueued && module.queuedLine !== undefined) }) === 'ready';
    const ownDraft = stagedDraft !== undefined || exact || (this.lastMailBody?.attempt === attempt && this.mailBodyMatches(attempt, view)) ||
      (safe && attempt.placeholdersBefore !== undefined &&
      this.typedDraftVisible(attempt.line, attempt.placeholdersBefore, false) === true);
    const acknowledged = safe && (module.confirmQueued?.(view) === true || (attempt.queued && prior !== undefined &&
      transcript?.atEditor === true && transcript.markers > prior.transcript.markers && transcript.matching > prior.transcript.matching));
    const idleRetryRows = !attempt.queued ? module.idleMailRetryRows : undefined;
    const editor = transcript?.editorRows ?? idleEditor ?? idleRetryRows?.(view);
    const freshEditor = lastKey !== undefined && editor !== undefined &&
      this.renderer.regionPaintedAfter(editor.first, editor.bottom, lastKey.output);
    const retryReady = !lastKey?.idleTurn &&
      (!lastKey || !idleRetryRows || freshEditor) &&
      (!prior || (freshEditor && transcript?.matching === 0 && transcript.markers <= prior.transcript.markers));
    const receipt = safe ? module.queuedLine?.(view, attempt.line) : undefined;
    // Some agents acknowledge idle Enter by starting a turn. A module that
    // requires a mailbox receipt uses a changed turn only to defer recovery.
    const observed = needsQueue && attempt.lastKey && !attempt.queued
      ? module.readiness({ ...view, mailbox: false,
        whenBusy: module.requireIdleMailEcho === 'at-caret' ? 'queue' : undefined }) : reading;
    const empty = safe && (observed === 'ready' || typeof observed === 'object' || observed === 'queue' || acknowledged);
    const turnStarted = !attempt.queued && lastKey?.idleTurn === undefined && (observed === 'busy' || observed === 'queue');
    const canInspectRetained = lastEdit !== undefined || (lastKey?.exact &&
      (this.outputVersion !== lastKey.output || (!attempt.startedQueued && !attempt.queued && exact)));
    const retained = recovery === 'retained' && safe && canInspectRetained
      ? module.retainedDraft?.(view, attempt.line, lastEdit) : undefined;
    return { turnStarted, queued, safe, exact, ownDraft, empty, acknowledged, receipt, stagedDraft, retained, transcript, freshEditor, retryReady, prompt };
  }

  private mailBodyMatches(body: Pick<MailAttempt, 'line' | 'editRevision' | 'ptyWriteRevision'>,
    view?: ReturnType<Session['nudgeView']>): boolean {
    const nudge = this.agentModule?.nudge;
    if (!nudge?.ownsMailDraft || body.editRevision !== this.promptInputRevision || this.renderer.hasPendingWrites) return false;
    return nudge.ownsMailDraft({ ...(view ?? this.nudgeView()), mailbox: true,
      mailBodyUncontested: body.ptyWriteRevision === this.ptyWriteRevision }, body.line);
  }

  private occupiedMailReason(attempt = this.lastMailBody?.attempt, view?: ReturnType<Session['nudgeView']>) {
    const body = this.lastMailBody;
    if (body && body.attempt === attempt && this.mailBodyMatches(attempt, view)) {
      body.heldSince ??= performance.now();
      return OCCUPIED_OWN_LINE;
    }
    if (attempt === undefined && this.releasedMailBody && this.mailBodyMatches(this.releasedMailBody, view)) return INPUT_OCCUPIED;
  }

  private isIdleRepaintMail(attempt: MailAttempt): boolean {
    return !attempt.queued && attempt.lastKey !== undefined && this.agentModule?.nudge?.idleMailRetryRows !== undefined;
  }

  private mailDraftCleared(attempt: MailAttempt, composer: ReturnType<Session['mailComposer']>): boolean {
    const before = attempt.lastKey;
    if (!before || this.outputVersion === before.output) return false;
    if (before.receiptBefore !== undefined) {
      if (attempt.receiptMaskedByPrompt && composer.empty && !composer.ownDraft) return true;
      return !before.receiptBefore && composer.safe && (attempt.receiptOnly === true || !composer.ownDraft) && composer.receipt === true;
    }
    if (before.idleTurn) {
      before.idleTurn.running = composer.queued && composer.empty && !composer.ownDraft;
      if (composer.queued || (composer.prompt && composer.prompt !== before.idleTurn.prompt)) {
        before.idleTurn.interrupted = true;
      }
      return false;
    }
    if (composer.ownDraft) {
      before.draftSeen = true;
      return false;
    }
    return (before.draftSeen && composer.empty) ||
      (this.isIdleRepaintMail(attempt) && composer.safe && composer.turnStarted);
  }

  /** Queue a nudge and retain the original result expected by direct callers. */
  async writeNudge(data: string, ready: (screen: string, phase: 'before' | 'submit') => boolean):
    Promise<'sent' | 'wait' | 'aborted'> {
    const result = await this.writeNudgeWithReason(data, ready);
    return result === 'sent' || result === 'wait' ? result : 'aborted';
  }

  /** Queue a daemon nudge, reporting why a typed body could not be submitted. */
  writeNudgeWithReason(data: string, ready: NudgeCheck,
    failedCheck: () => NudgeAbortReason = () => 'line-not-seen',
    schedule?: string, queuedDelivery = false, suggestionBeforePaste?: string, onBodyWriteAttempt?: () => void):
    Promise<'sent' | 'wait' | ({ outcome: 'aborted' } & NudgeAbort)> {
    let abortReason: NudgeAbortReason | null = null;
    let acceptedChars = 0;
    const aborted = (reason: NudgeAbortReason) => {
      if (this.writingSchedule) this.clearUnsentSchedule();
      const partial = acceptedChars > 0 && acceptedChars < data.length - this.nudgeSubmit(queuedDelivery).length;
      const abort = { reason, ...((reason === 'other-input-arrived' || partial) && { acceptedChars }) };
      if (this.scheduleDraft !== null) this.deliveryAbort = {
        source: schedule === undefined ? 'nudge' : 'schedule', name: schedule, ...abort,
      };
      return { outcome: 'aborted', ...abort } as const;
    };
    const queued = this.writeChain.then(async () => {
      try {
        const panelHold = this.renderer.hasPendingWrites ? null : this.panelHoldReason();
        if (panelHold) return aborted(panelHold);
        if (this.scheduleDraft !== null) return 'wait' as const;
        if (this.mailReminder.pending && !await this.clearUnsentReminder()) return 'wait' as const;
        if (this.hasUnsentAutomaticLine) return 'wait' as const;
        this.scheduleName = schedule;
        this.writingSchedule = true;
        const result = await this.withSubmitGuard(() => this.writeInput(data, false, ready,
          reason => { abortReason = reason; }, this.nudgeSubmit(queuedDelivery), failedCheck, {
            suggestionBeforePaste, onBodyWriteAttempt, onInputAccepted: chars => { acceptedChars += chars; },
          }));
        if (result !== null) this.deliveryAbort = undefined;
        if (abortReason !== null) return aborted(abortReason);
        return result === null ? 'wait' as const : 'sent' as const;
      } catch (error) {
        if (error instanceof PersonInputQueued) abortReason = 'other-input-arrived';
        if (abortReason !== null) return aborted(abortReason);
        throw error;
      } finally {
        this.writingSchedule = false;
      }
    });
    this.writeChain = queued.then(() => undefined, () => undefined);
    return queued;
  }

  nudgePendingLine(): string | null { return this.scheduleDraft; }
  pendingSchedule(): string | undefined { return this.scheduleDraft === null ? undefined : this.scheduleName; }

  private clearUnsentSchedule(beforeViewerInput = false): void {
    const paste = this.schedulePaste;
    if (!paste || !this.scheduleDraft || this.pendingTurnSubmitted ||
      paste.ptyWriteRevision !== this.ptyWriteRevision || paste.bodyInputVersion !== this.inputVersion ||
      !this.canInspectDraft(paste.outputBeforeBody)) return;
    this.clearTypedDraft(this.scheduleDraft, true, false, undefined, beforeViewerInput);
  }

  /** Clear after an observed submitted turn or a whole quiet period of proven emptiness. */
  async clearConsumedNudge(): Promise<boolean> {
    if (this.scheduleDraft === null || this.writingSchedule) return false;
    const line = this.scheduleDraft;
    const input = this.inputQueueVersion;
    // This only retires schedule bookkeeping; no PTY input is written here.
    try { if (await this.waitForViewerRedraw(false) === 'draft') return false; }
    catch (error) {
      if (error instanceof PersonInputQueued) return false;
      throw error;
    }
    if (this.inputQueueVersion !== input) return false;
    if (await this.flushOutputBefore(performance.now() + NUDGE_QUIET_MS, false) !== this.outputVersion) return false;
    if (this.scheduleDraft !== line || this.writingSchedule || this.inputQueueVersion !== input ||
      this.viewerEditPendingEcho()) return false;
    const verdict = this.pendingComposerVerdict();
    if (!verdict.ready && verdict.reason === 'busy' && this.pendingTurnSubmitted) this.pendingTurnBusy = true;
    if (!verdict.ready) {
      this.pendingQuietSince = this.pendingClock();
      return false;
    }
    if (!(this.pendingTurnBusy || this.pendingClock() - this.pendingQuietSince >= this.pendingNudgeSettleMs)) return false;
    this.scheduleDraft = null;
    this.schedulePaste = undefined;
    this.deliveryAbort = undefined;
    this.pendingTurnSubmitted = false;
    this.pendingTurnBusy = false;
    return true;
  }

  nudgeReady(now: number): boolean {
    return this.nudgeState(now).ready;
  }

  get recentInput(): boolean { return Date.now() < this.recentInputUntil; }

  /**
   * Whether a nudge may be typed now, and whether it would be queued behind a
   * running turn. Each call also measures how long the composer block (the
   * last rows on screen) has stayed the same, which a queued nudge waits on.
   */
  nudgeState(now: number, whenBusy?: 'skip' | 'queue', mailbox = false, ignoreRecentInput = false):
    { ready: boolean; reason?: NudgeBlock; queued: boolean; suggestion?: string; paneQuiet: boolean; regionKey: string } {
    if (this.composerUnknown) this.checkedComposer();
    const state = !this.composerUnknown && this.readComposer(() => this.readNudgeState(now, whenBusy, mailbox, ignoreRecentInput));
    return state || { ready: false, reason: 'draft', queued: false, paneQuiet: false, regionKey: '' };
  }

  private readNudgeState(now: number, whenBusy: 'skip' | 'queue' | undefined, mailbox: boolean,
    ignoreRecentInput: boolean): ReturnType<Session['nudgeState']> {
    const view = this.nudgeView(now);
    const nudge = this.agentModule?.nudge;
    const pane = nudge?.idlePane?.({ ...view, whenBusy }, mailbox);
    const key = pane ?? nudge?.composerBlock?.(view.rows, view.cursor) ?? composerBlockKey(view.rows);
    if (key !== this.nudgeComposerKey) {
      this.nudgeComposerKey = key;
      this.nudgeComposerSince = now;
    }
    const panelHold = this.panelHoldReason();
    if (panelHold) {
      return { ready: false, reason: panelHold, queued: false, paneQuiet: pane !== undefined, regionKey: key };
    }
    // Only a clear or submit of an occupied composer can release mail early.
    // A subsequent editing write may still be buffered behind the empty repaint.
    const afterClear = this.outputBeforeClear !== undefined && this.outputVersion !== this.outputBeforeClear;
    if (!ignoreRecentInput && this.recentInput && (!mailbox || !afterClear)) {
      return { ready: false, reason: 'recent-input', queued: false, paneQuiet: pane !== undefined, regionKey: key };
    }
    const verdict = nudgeVerdict(this.agentModule, {
      ...view,
      whenBusy, mailbox,
      stall: this.getStalled(),
      unchangedMs: now - (pane === undefined ? this.lastChangeAt() : this.nudgeComposerSince),
      composerUnchangedMs: now - this.nudgeComposerSince,
    });
    if (mailbox && !verdict.ready && (verdict.reason === 'draft' || verdict.reason === 'busy')) {
      const occupied = this.occupiedMailReason(undefined, view);
      if (occupied) return { ready: false, reason: occupied, queued: false, paneQuiet: pane !== undefined, regionKey: key };
    }
    const queued = verdict.ready && verdict.queued === true;
    return { ...verdict, queued, paneQuiet: pane !== undefined, regionKey: key };
  }

  /** Reminder bodies are bounded single lines. Check the editor and write in one input slot. */
  readonly mailReminder = new MailReminder({
    screen: () => JSON.stringify([this.cols, this.rows, this.renderer.cursor, this.renderer.styledLines().lines]),
    queue: write => this.queueInput(write),
    revision: () => this.ptyWriteRevision,
    editor: expectedDraft => {
      if (this.exited || this.isKilled || this.programEnded || this.inputFailed || !this.painted || !this.agentModule?.input?.submit ||
        this.recentInput || this.queuedHumanInputFrames || this.viewerEditUndrawn() || this.submissionsQueued ||
        this.hasPendingMailOperation || this.scheduleDraft !== null) return 'blocked';
      if (this.renderer.hasPendingWrites) return 'painting';
      const view = this.nudgeView();
      const proof = this.agentModule.nudge?.inputProof?.(view);
      if (this.panelHoldReason() || this.questionOpen({ expectedDraft }) || proof?.busy) return 'blocked';
      const verdict = nudgeVerdict(this.agentModule, { ...view, stall: this.getStalled(), mailbox: true,
        unchangedMs: NUDGE_QUIET_MS, whenBusy: 'skip', expectedDraft, requireDraftEnd: true });
      if (verdict.ready) return 'ready';
      if (!expectedDraft || verdict.reason !== 'draft') return 'blocked';
      // The reader can see an idle hint while our paste has not been drawn yet.
      const reading = this.agentModule.nudge?.readiness(view);
      if (reading === 'ready' || typeof reading === 'object') return 'painting';
      const marker = proof?.span?.marker;
      const first = marker && view.rows[marker.row]?.slice(marker.column);
      return !first || expectedDraft.startsWith(first) ? 'painting' : 'blocked';
    },
    paste: line => {
      const { screen, lines, promptRows } = this.renderer.snapshot();
      this.stalePrompts.noteInput(screen, this.agent, this.renderer.promptStyles(lines), promptRows);
      this.writePty(line);
      this.lastInputAt = Date.now();
      this.lastInputData = line;
      this.inputVersion++;
      this.promptInputRevision++;
      this.reportInputRevision++;
      return this.typedSubmitDelay(line);
    },
    enter: () => {
      const key = this.nudgeSubmit(false);
      this.writePty(key);
      this.lastInputData += key;
      this.reportInputRevision++;
    },
    clear: (line, beforeViewer, owned) => {
      if (this.renderer.hasPendingWrites || this.exited || this.isKilled || this.programEnded || this.inputFailed ||
        this.panelHoldReason() || this.questionOpen({ expectedDraft: line })) return false;
      if (owned) {
        const view = this.nudgeView();
        const verdict = nudgeVerdict(this.agentModule, { ...view, mailbox: true,
          whenBusy: 'skip', unchangedMs: NUDGE_QUIET_MS });
        const marker = this.agentModule?.nudge?.inputProof?.(view).span?.marker;
        const first = marker && view.rows[marker.row]?.slice(marker.column);
        if (!verdict.ready && (!first || !line.startsWith(first))) return false;
        this.writePty('\x15');
        this.reportInputRevision++;
        return true;
      }
      const revision = this.ptyWriteRevision;
      this.clearTypedDraft(line, false, false, undefined, beforeViewer);
      return this.ptyWriteRevision !== revision;
    },
    clearForPerson: () => {
      this.writePty('\x15');
      this.reportInputRevision++;
    },
    failed: () => this.logger.warn('mail reminder write failed', { id: this.id }),
    ended: () => this.exited || this.isKilled || this.programEnded || this.inputFailed,
    covered: () => !!this.panelHoldReason() || this.questionOpen({ expectedDraft: this.lastInputData ?? undefined }),
    personWaiting: () => this.queuedHumanInputFrames > 0,
    displaced: line => {
      if (this.renderer.hasPendingWrites || this.panelHoldReason() || this.questionOpen({ expectedDraft: line })) return false;
      const view = this.nudgeView();
      const checked = { ...view, whenBusy: 'queue' as const, reminderDisplacement: true };
      // Only the agent's own reader can distinguish a draft from dim hint text.
      if (this.agentModule?.nudge?.readiness(checked) !== 'draft') return false;
      const marker = this.agentModule?.nudge?.inputProof?.(checked).span?.marker;
      let first = marker && view.rows[marker.row]?.slice(marker.column);
      // The unruled Codex editor can prove a draft without a framed marker.
      if (!first && this.agent === 'codex') {
        const row = view.rows.filter(text => text.startsWith('› ')).at(-1);
        if (row?.startsWith('› ')) first = row.slice(2);
      }
      return !!first && !line.startsWith(first);
    },
  });

  private hermesPanelAge(now: number): number {
    return now - Math.max(this.lastChangeAt(), this.hermesDrawnAt);
  }

  /** Capture only after the queue has drained the output preceding this write.
   * The guard is discarded in withSubmitGuard, including on cancellation. */
  private beginHermesSubmission(now: number): boolean {
    const guard = this.submitGuard;
    if (!guard || this.renderer.hasPendingWrites) return false;
    guard.hermesPanel = HermesPanel.begin(this.renderer.styledLines().lines, this.hermesPanelAge(now));
    return guard.hermesPanel !== undefined;
  }

  private nudgeView(now?: number) {
    const styled = this.renderer.styledLines().lines;
    const view = { styled, rows: styled.map(line => line.text), cursor: this.renderer.cursor, cursorHidden: this.cursorHidden,
      viewerEchoPending: this.viewerEchoPending, proseWrap: this.proseWrap, barBefore: this.barBefore,
      runningTurn: this.agent === 'codex' && this.codexRunningTurn,
      viewportRows: this.renderer.rows, viewportCols: this.renderer.cols,
      untrimmedRow: (y: number, includeUnderline?: boolean) => this.renderer.untrimmedRow(y, includeUnderline) };
    if (this.agent === 'hermes') {
      // A readiness scan supplies its own clock and never inherits the writer's panel.
      const panel = now === undefined ? this.submitGuard?.hermesPanel : undefined;
      const age = this.hermesPanelAge(now ?? Date.now());
      return { ...view, pendingPanel: (top: number, bottom: number) =>
        panel ? panel.pending(styled, top, bottom) : HermesPanel.recent(styled, top, age) };
    }
    if (this.agent === 'grok') return grokView(view);
    if (this.agent === 'codex') {
      const proof = this.agentModule?.nudge?.inputProof?.(view);
      if (proof?.span) this.codexRunningTurn = proof.busy;
    }
    return view;
  }

  planPanelOpen(): boolean {
    return this.panelHoldReason() === 'plan-panel-open';
  }

  panelOpen(): boolean {
    return this.panelHoldReason() !== null;
  }

  panelHoldReason(body?: string, permitOwnPlan = false): 'plan-panel-open' | 'side-panel-open' | null {
    if (this.agent !== 'claude') return null;
    const { rows, viewportRows, viewportCols } = this.nudgeView();
    const panel = claudePanel(rows, viewportRows, this.lastPanelHold === 'plan-panel-open');
    if (panel) {
      this.lastPanelHold = panel.plan ? 'plan-panel-open' : 'side-panel-open';
      if (body && (!panel.plan || permitOwnPlan) && this.panelOwnDraft(body)) return null;
    } else if (this.lastPanelHold && !this.renderer.hasPendingWrites &&
      !rows.some(row => claudePanelPart(row, viewportCols))) this.lastPanelHold = undefined;
    return this.lastPanelHold ?? null;
  }

  /** The existing composer reader proves the entire draft at the caret. */
  private panelOwnDraft(body: string, whenBusy?: 'skip' | 'queue'): boolean {
    if (!body || this.agent !== 'claude' || this.renderer.hasPendingWrites) return false;
    const view = this.nudgeView();
    return this.agentModule?.nudge?.inputProof?.(view).span !== undefined &&
      this.agentModule.nudge.readiness({ ...view, expectedDraft: body, requireDraftEnd: true, whenBusy }) === 'ready';
  }

  private pendingComposerVerdict(): ReturnType<typeof nudgeVerdict> {
    return nudgeVerdict(this.agentModule, {
      ...this.nudgeView(),
      stall: this.getStalled(), unchangedMs: NUDGE_QUIET_MS, exactEmpty: true,
    });
  }

  /** Only a client typing into a known empty box, or extending its own exact draft, can start a watch. */
  private beforeTypedBody(body: string, bracketed: boolean): TypedDraft | undefined {
    if (!this.agentModule?.nudge?.inputProof || this.renderer.hasPendingWrites || this.queuedHumanInputFrames ||
      this.viewerEdit || this.outputAtViewerInput === this.outputVersion || this.composerUnknown ||
      body.length > MAX_UNSENT_CHARS || !body.trim() || /\p{Cc}/u.test(bracketed ? body.replace(/[\r\n]/gu, '') : body)) return;
    try {
      const previous = this.typedDraft;
      if (previous && this.readTypedBox(previous) === 'match') {
        if (previous.body.length + body.length > MAX_UNSENT_CHARS) return;
        return { body: previous.body + body, placeholders: null, written: this.draftClock() };
      }
      if (this.readTypedBox() !== 'match') return;
      // A counted paste must be new. With any previous label, require literal text instead.
      const placeholders = this.agentModule.input?.submit?.pastePlaceholder && !this.visiblePastePlaceholders().size
        ? new Set<string>() : null;
      return { body, placeholders, written: this.draftClock() };
    } catch {
      // An optional observation must never interfere with typing or log a reader's error text.
      return;
    }
  }

  private readTypedBox(draft?: TypedDraft): 'match' | 'pending' | 'blocked' {
    const view = this.nudgeView();
    const proof = this.agentModule?.nudge?.inputProof?.(view);
    if (!proof || proof.busy) return 'blocked';
    // Unruled Codex has a footer and caret proof instead of a frame.
    const focused = proof.span || (this.agent === 'codex' && !view.cursorHidden && codexComposerVisible(view, true));
    const exact = focused && draft ? this.plainTextBoxReader(draft.body)?.(view, draft.body, draft.placeholders) : undefined;
    const reading = !focused ? 'unknown' : exact === undefined ? undefined :
      exact && exact !== 'partial' ? 'ready' : 'draft';
    // Use the mail reader's empty state, including a replaceable suggestion, only before typing.
    const verdict = nudgeVerdict(this.agentModule, { ...view, stall: this.getStalled(), whenBusy: 'skip', mailbox: true,
      expectedDraft: draft?.body, requireDraftEnd: !!draft,
      unchangedMs: NUDGE_QUIET_MS }, reading);
    if (verdict.ready) return 'match';
    return verdict.reason === 'draft' || unreadableInput(verdict.reason) ? 'pending' : 'blocked';
  }

  get watchingTypedDraft(): boolean { return this.typedDraft !== undefined; }

  clearTypedDraftReport(): void {
    const previous = this.typedDraft;
    this.typedDraft = undefined;
    if (previous?.since !== undefined) this.onUnsentCleared?.(this);
  }

  /** Recheck on rendered output and on the prompt scan. Lists never read the box. */
  checkTypedDraft(): number | undefined {
    const draft = this.typedDraft;
    if (!draft || this.renderer.hasPendingWrites) return;
    const now = this.draftClock();
    try {
      if (!this.exited && !this.isKilled && !this.programEnded && !this.inputFailed) {
        const state = this.readTypedBox(draft);
        if (state === 'match') {
          draft.since ??= now;
          return !this.submitGuard && now - draft.since >= UNSENT_DELAY_MS ? draft.since : undefined;
        }
        // During intake the editor can still be painting the paste or restoring the caret.
        if (state === 'pending' && draft.since === undefined && now - draft.written < RECENT_INPUT_MS) return;
      }
    } catch { /* Unreadable input cannot sustain a report. */ }
    this.clearTypedDraftReport();
  }

  /** A shell prompt at the caret can resume input after the viewer submits a line. */
  shellPromptBeforeAgent(): boolean {
    const verdict = this.pendingComposerVerdict();
    if (verdict.ready) return false;
    const view = this.nudgeView();
    // A wrapped continuation belongs to whatever row above it began, such as an agent draft.
    if (view.styled[view.cursor.y]?.wrapped === true) return false;
    const row = view.rows[view.cursor.y] ?? '';
    const before = row.slice(0, view.cursor.x).replace(/\s+$/u, '');
    const edit = this.viewerEdit;
    const fresh = !!edit?.submitted && this.outputVersion > edit.output && !row.slice(view.cursor.x).trim();
    const knownPrompt = SHELL_PROMPTS.some((pattern) => pattern.test(before));
    const customPowerShellPrompt = fresh && POWERSHELL_PROGRAMS.has(programName(this.command)) && /^\S[^>]*>$/u.test(before);
    if (!knownPrompt && !customPowerShellPrompt) return false;
    if (knownPrompt && unreadableInput(verdict.reason)) return true;
    return fresh &&
      this.agentModule?.nudge?.inputProof?.(view).span === undefined &&
      this.agentModule?.input?.composerVisible?.(view) !== true;
  }

  nudgeSubmit(queued = false): string {
    if (queued && this.agentModule?.nudge?.queueKey !== undefined) return this.agentModule.nudge.queueKey;
    return this.agentModule?.input?.submit?.key ?? '\r';
  }

  nudgeInputVersion(): number { return this.inputVersion; }
  promptInputVersion(): number { return this.promptInputRevision; }
  nudgeQueuedInputVersion(): number { return this.inputQueueVersion; }
  nudgeScreenRevision(): number { return this.screenRevision; }

  nudgeReadyWithLine(line: string, queued = false, whenBusy?: 'skip' | 'queue', suggestionBeforePaste?: string): boolean {
    // A viewer key may have reached the PTY while its echo is still being parsed.
    if (this.renderer.hasPendingWrites) return false;
    if (this.panelOpen()) return this.scheduleDraft === line && this.panelOwnDraft(line, whenBusy);
    const view = { ...this.nudgeView(), stall: this.getStalled(), suggestionBeforePaste: suggestionBeforePaste ?? null };
    // Writing the suffix advances the input revision once. The combined echo
    // must include its final insertion point before Enter or a retry.
    const previous = this.unsentText;
    const appended = previous && previous.revision + 1 === this.promptInputRevision &&
      line.length > previous.text.length && line.startsWith(previous.text);
    if (nudgeVerdict(this.agentModule, { ...view, unchangedMs: 0, expectedDraft: line,
      requireDraftEnd: appended || this.agentModule?.name === 'opencode' || this.agentModule?.name === 'mimo', whenBusy,
      queueDraft: queued && this.agentModule?.nudge?.queueKey !== undefined }).ready) return true;
    // A scheduled paste can still show the original idle suggestion when
    // the submit delay expires. Its pre-paste check already established quiet.
    if (suggestionBeforePaste === undefined || this.agent === 'qoder') return false;
    const idle = nudgeVerdict(this.agentModule, { ...view, whenBusy: 'skip', unchangedMs: NUDGE_QUIET_MS });
    return idle.ready && idle.suggestion === suggestionBeforePaste;
  }

  /** Earlier paste labels or a request that a growing editor can clip. */
  private visiblePastePlaceholders(): Set<string> {
    if (this.agent === 'grok') return closedGrokRequest(this.nudgeView().rows);
    const placeholder = this.agentModule?.input?.submit?.pastePlaceholder;
    const visible = new Set<string>();
    if (placeholder === undefined) return visible;
    for (const line of this.renderer.styledLines().lines) {
      const match = placeholder.exec(line.text);
      if (match?.[1] !== undefined) visible.add(match[1]);
    }
    return visible;
  }

  /** Slash-prefixed input keeps the ordinary composer and paste framing. */
  private plainTextBoxReader(body: string) {
    return isSlashDraft(body) ? undefined : this.agentModule?.input?.submit?.matchBox;
  }

  /** The exact draft or an agent-specific paste label. */
  private typedDraftVisible(body: string, placeholdersBefore: ReadonlySet<string> | null, direct = true,
    mimoSuggestion?: string): boolean | 'box' | 'folded' {
    if (this.panelOpen()) return this.panelOwnDraft(body);
    const submit = this.agentModule?.input?.submit;
    const readBox = direct ? this.plainTextBoxReader(body) : undefined;
    if (readBox) {
      const view = this.nudgeView();
      const exact = readBox(view, body, placeholdersBefore);
      if (exact !== undefined) {
        if (!exact || exact === 'partial' || (exact === 'label' && !this.lastWriteWrapped) ||
          this.renderer.hasPendingWrites) return false;
        const verdict = nudgeVerdict(this.agentModule,
          { ...view, stall: this.getStalled(), expectedDraft: body, unchangedMs: 0 }, 'ready');
        if (!verdict.ready) return false;
        if (exact === 'visible') return true;
        return exact === 'folded' || exact === 'label' ? 'folded' : 'box';
      }
    }
    if (submit?.pastePlaceholder !== undefined && placeholdersBefore !== null &&
      submit.pastePlaceholderBody?.test(body) === true) {
      for (const line of this.renderer.styledLines().lines) {
        const match = submit.pastePlaceholder.exec(line.text);
        if (match?.[1] === undefined || !this.nudgeReadyWithLine(match[1])) continue;
        const shownChars = match.groups?.['chars'];
        return !placeholdersBefore.has(match[1]) &&
          (shownChars === undefined || Number(shownChars.replaceAll(',', '')) === Array.from(body).length);
      }
    }
    if (this.nudgeReadyWithLine(body)) return true;
    // Only this direct write can account for spaces left by the suggestion.
    // Never use that evidence to retry Enter or to clear an interrupted edit.
    return mimoSuggestion && this.nudgeReadyWithLine(body, false, undefined, mimoSuggestion) ? 'box' : false;
  }

  /** A viewer edit can be waiting behind the current input slot before the PTY sees it. */
  private queuedPersonInputSince(version: number): boolean {
    return this.queuedHumanInputFrames > 0 && this.inputQueueVersion !== version;
  }

  private typedSubmitInterrupted(bodyInputVersion: number, queuedInputVersion: number): boolean {
    this.submitGuard?.signal.throwIfAborted();
    return this.inputVersion !== bodyInputVersion || this.queuedPersonInputSince(queuedInputVersion);
  }

  private submitDrawing(kind: SubmitPaneKind) {
    const view = this.nudgeView();
    if (kind === 'welcome') return { key: mimoPaneKey(view, true), label: undefined };
    if (hasNudgePrompt(view.rows, this.agentModule!, view.viewportRows, view.styled, view.viewportCols, view)) return;
    return barSubmitPane(view, this.agent, kind === 'command');
  }

  /** A newer, fully parsed burst can overtake a completed drain. Only the
   * active pane reader can vouch for that output. Never accept a timeout. */
  private submitOutputCurrent(drained: number | undefined): boolean {
    const pane = this.submitPane;
    return drained !== undefined && !this.renderer.hasPendingWrites &&
      (drained === this.outputVersion || (pane?.observed === this.outputVersion && pane.key !== undefined));
  }

  private submitPaneChanged(): boolean {
    const pane = this.submitPane;
    return pane?.settled !== undefined && (pane.settled !== pane.revision ||
      pane.observed !== this.outputVersion || this.renderer.hasPendingWrites);
  }

  /** Check the cursor and attached list together, then check the full view for questions and stalls. */
  private typedBarCommand(body: string): string | undefined {
    if (this.renderer.hasPendingWrites) return;
    const view = this.nudgeView();
    const list = barCommandList(this.agent, view, body);
    if (!list || view.rows.slice(list.foot + 1).some(row => SHELL_PROMPTS.some(pattern => pattern.test(row.trim())))) return;
    const check = nudgeVerdict(this.agentModule,
      { ...view, stall: this.getStalled(), expectedDraft: body, unchangedMs: 0 }, 'ready');
    return check.ready ? list.drawing : undefined;
  }

  /** A paste is ready only after its draft has appeared and output has settled. */
  private async waitForTypedDraft(body: string, placeholdersBefore: ReadonlySet<string> | null,
    startedAt: number, minimumMs: number, bodyInputVersion: number, queuedInputVersion: number, direct = true,
    mimoSuggestion?: string):
    Promise<boolean | { command?: string; revision: number; barList?: string }> {
    const submit = this.agentModule?.input?.submit;
    const quietMs = submit?.quietMs ?? 150;
    const command = direct && body.startsWith('/') && slashCommand(this.agent, body);
    const barCommand = command && (this.agent === 'opencode' || this.agent === 'mimo');
    let barList: string | undefined;
    let sawList = false;
    const deadline = startedAt + minimumMs +
      (submit?.maxWaitMs ?? TYPED_SUBMIT_WAIT_MS);
    const paste = direct && this.agent === 'muse' && placeholdersBefore && !isSlashDraft(body)
      ? musePasteWait(body, placeholdersBefore, deadline) : undefined;
    let visibleSince: number | null = null;
    let foldedAt: number | undefined;
    let lastRevision: number | undefined;
    for (;;) {
      const drained = await this.flushOutputBefore(paste?.deadline ?? deadline);
      if (drained === undefined || this.typedSubmitInterrupted(bodyInputVersion, queuedInputVersion)) return false;
      if (!this.submitOutputCurrent(drained)) continue;
      if (paste) {
        const counting = paste.counting;
        if (!paste.observe(this.nudgeView(), performance.now()) || this.questionOpen()) return false;
        // Folding straight to the final count cannot inherit the text's quiet time.
        if (!counting && paste.counting) visibleSince = null;
      }
      if (barCommand) {
        const drawing = this.typedBarCommand(body);
        if (drawing !== barList) visibleSince = null;
        barList = drawing;
      }
      const pane = this.submitPane;
      const conversation = pane && pane.kind !== 'welcome';
      const visible = (!conversation || pane.key !== undefined) && (barCommand ? !!barList :
        !paste?.partial && this.typedDraftVisible(body, placeholdersBefore, direct, mimoSuggestion));
      const revision = pane?.revision ?? drained;
      if (conversation && revision !== lastRevision) visibleSince = null;
      lastRevision = revision;
      // A label cannot prove the hidden text a second time after a redraw.
      if (foldedAt !== undefined && (revision !== foldedAt || visible !== 'folded')) return false;
      if (visible === 'folded' && foldedAt === undefined) {
        foldedAt = revision;
        if (pane) pane.folded = true;
        visibleSince = null;
      }
      const selected = command && !barCommand ? slashSelection(this.agent, this.nudgeView()) : undefined;
      // The first echo can precede the list. Once a list has appeared,
      // only a matching choice can authorise Enter, even across a redraw.
      if (selected !== undefined) sawList = true;
      const now = performance.now();
      // A status footer or transcript can repaint indefinitely while the exact
      // composer draft stays put. Only loss of that draft restarts its settle time.
      visibleSince = visible && (!sawList || selected === command) ? (visibleSince ?? now) : null;
      if (visibleSince !== null && now - startedAt >= minimumMs && now - visibleSince >= quietMs) {
        if (conversation) pane.settled = revision;
        if (foldedAt !== undefined) return { revision: foldedAt };
        if (paste && visible === 'box') return { revision: drained };
        return command ? { command, revision, barList } : true;
      }
      if (now >= (paste?.deadline ?? deadline)) return false;
      await this.pauseSubmit(NUDGE_SUBMIT_POLL_MS);
    }
  }

  private delayedSubmission(data: string): boolean {
    const submit = this.agentModule?.input?.submit;
    return submit?.delayMs !== undefined && submit.matches?.(data) === true;
  }

  private inputQuestion(screen: string) {
    if (this.agent === 'muse') return detectPrompt(screen, this.agent, this.renderer.rows,
      this.renderer.styledLines().lines, false, undefined, this.renderer.cols);
    if (this.agent !== 'claude') return this.answerablePrompt(screen, Date.now(), undefined, false);
    if (this.stallState?.reason === 'server-lost') return null;
    return detectPrompt(screen, this.agent, this.renderer.rows, this.renderer.promptStyles(screen.split('\n')),
      false, () => this.renderer.promptRows(), this.renderer.cols, 'submit');
  }

  /** A question can already take Enter before the scanner reports it.
   * A plan has a separate, guarded editor for replies. */
  private questionOpen({ screen = this.getScreen(false), expectedDraft, startingEdit = false }:
    { screen?: string; expectedDraft?: string; startingEdit?: boolean } = {}): boolean {
    const prompt = this.inputQuestion(screen);
    if (!prompt || this.planPanelOpen()) return false;
    if (this.barBefore && quotedBarPermission(prompt, this.nudgeView())) return false;
    return this.agent !== 'claude' || !supersededClaudeMenu(prompt, { ...this.nudgeView(), expectedDraft }, startingEdit);
  }

  /** Run inside the input queue, against the latest complete screen. */
  private questionAllowsText(text: string, expectedDraft?: string, startingEdit = false): boolean {
    if (this.agent === 'generic') return true;
    const { screen, lines } = this.renderer.snapshot(false);
    if (this.agent === 'hermes' && hermesKeysOnly(lines, () => this.renderer.styledLines().lines)) return false;
    if (!this.questionOpen({ screen, expectedDraft, startingEdit })) return true;
    if (this.shellPromptBeforeAgent()) return true;
    const prompt = this.inputQuestion(screen);
    return prompt !== null && canTypeQuestionAnswer(text, prompt, screen, this.agent);
  }

  /** After a menu answer, decide Enter only on a settled screen. */
  private async finishMenuAnswer(signature: string, question: string, before: string, key: string,
    claudeChoiceOutput: number | undefined,
    writeSubmitKey: (key: string) => void,
    onTypedSubmit: ((result: Omit<TypedWriteResult, 'before'>) => void) | undefined,
    holdInput: (reason: AutomaticInputHeld['reason'], message?: string) => void): Promise<void> {
    const deadline = performance.now() + MENU_ANSWER_WAIT_MS;
    let changed = false;
    let enterRuledOut = false;
    let absentSince: number | null = null;
    const ended = () => this.exitedFlag || this.isKilled || this.programEnded;
    const unconfirmed = () => onTypedSubmit?.({ submitted: false, submitRetried: false,
      message: 'The answer was written. Enter was not sent. Look at the screen.' });
    const observe = () => {
      const currentScreen = this.getScreen(false);
      const blank = currentScreen.trim() === '';
      const pending = this.renderer.hasPendingWrites || this.promptReader.pending(Date.now());
      const settled = !pending && !blank;
      const current = settled ? this.answerablePrompt(currentScreen, Date.now(), undefined, false) : null;
      const open = settled && this.questionOpen({ screen: currentScreen, startingEdit: true });
      return { currentScreen, settled, current, open };
    };
    const sendEnter = () => {
      this.submitGuard?.signal.throwIfAborted();
      if (ended()) { unconfirmed(); return; }
      writeSubmitKey(key);
      onTypedSubmit?.({ submitted: true, plainSubmitSent: true, submitRetried: false });
    };
    const accept = () => {
      onTypedSubmit?.({ submitted: true, answerAccepted: true, submitRetried: false,
        message: 'The choice was accepted without Enter.' });
    };
    const decide = (): boolean => {
      this.submitGuard?.signal.throwIfAborted();
      if (ended()) { unconfirmed(); return true; }
      const view = observe();
      if (view.currentScreen !== before) changed = true;
      if (view.settled) {
        const same = view.open && view.current?.signature === signature;
        // A number can advance Claude Code to an identical question in one
        // repaint. Once output arrives, the original panel cannot justify Enter.
        if (!same || (claudeChoiceOutput !== undefined && this.outputVersion !== claudeChoiceOutput)) enterRuledOut = true;
        if (enterRuledOut) {
          if (view.current && view.current.signature !== signature && view.current.question !== question &&
              (claudeChoiceOutput === undefined || (view.open && completeClaudeQuestion(view.current, view.currentScreen)))) {
            holdInput('prompt-showing', 'The answer was written and another question is now open.');
            return true;
          }
          if (claudeChoiceOutput !== undefined) {
            // Output can precede the repaint that closes the original panel.
            // A question returning after the editor appeared is a new decision.
            if (absentSince !== null && view.current?.question === question) { unconfirmed(); return true; }
            if (view.current || !menuAnswerClosed(this.nudgeView(), question)) {
              absentSince = null;
              return false;
            }
          } else if (same || view.currentScreen.includes(question)) { unconfirmed(); return true; }
          absentSince ??= performance.now();
          if (performance.now() - absentSince >= TYPED_SUBMIT_SETTLE_MS) { accept(); return true; }
        } else if (changed && same) {
          sendEnter();
          return true;
        }
      } else if (enterRuledOut && view.currentScreen.trim() === '') {
        if (claudeChoiceOutput === undefined) { unconfirmed(); return true; }
        absentSince = null;
      }
      return false;
    };
    const pollUntil = () => absentSince === null ? deadline : Math.max(deadline, absentSince + TYPED_SUBMIT_SETTLE_MS);
    for (;;) {
      const lastPoll = performance.now() >= pollUntil();
      if (this.renderer.hasPendingWrites) await this.flushQueuedOutputBefore(deadline, true);
      if (decide()) return;
      // Even the last poll can be the first to see Claude Code's editor.
      if (lastPoll && claudeChoiceOutput === undefined) break;
      const remaining = pollUntil() - performance.now();
      if (remaining <= 0) break;
      await this.pauseSubmit(Math.min(NUDGE_SUBMIT_POLL_MS, remaining));
    }
    if (!enterRuledOut && !ended()) {
      const view = observe();
      if (view.settled && view.open && view.current?.signature === signature) {
        sendEnter();
        return;
      }
    }
    unconfirmed();
  }

  /** The first row of an uncontested mail paste can still be painting.
   * Its exact prefix is not evidence of another draft and never authorises Enter. */
  private pendingMailPrefix(view: ReturnType<Session['nudgeView']>): boolean {
    const mail = this.unconfirmedNudge;
    if (!mail || mail.lastKey || mail.editRevision !== this.promptInputRevision ||
      mail.ptyWriteRevision !== this.ptyWriteRevision || !this.canInspectDraft(mail.typedAtOutput)) return false;
    const reader = this.agentModule?.nudge;
    const span = reader?.inputProof?.(view).span;
    if (!span || span.marker.row + 1 !== span.frame.bottom) return false;
    const text = view.rows[span.marker.row]!.slice(span.marker.column);
    return !!text && text.length < mail.line.length && mail.line.startsWith(text) &&
      reader.readiness({ ...view, expectedDraft: text, requireDraftEnd: true }) === 'ready';
  }

  private typedSubmitDelay(body: string): number {
    const submit = this.agentModule?.input?.submit;
    return Math.max(submit?.delayMs ?? 0, Math.ceil(Array.from(body).length * (submit?.perCharacterMs ?? 0)));
  }

  private pasteBaselineQuietMs(): number {
    const changed = this.submitPane?.since ?? this.lastChange;
    return Math.max(0, Date.now() - Math.max(this.lastInputAt, changed));
  }

  private draftHoldMessage(): string {
    return this.composerUnknown ? 'The input box could not be read. No text was written.' :
      'The input box already contains another draft. No text was written.';
  }

  private async writeInput(input: string, terminalReport: boolean,
    ready?: NudgeCheck,
    onNudgeAbort?: (reason: NudgeAbortReason) => void,
    nudgeKey?: string,
    failedCheck: () => NudgeAbortReason = () => 'line-not-seen',
    { onTypedSubmit, typedText, automaticSubmit, launcherAuto, explicitSubmit, literalBody, questionText, suggestionBeforePaste, humanInput, viewerInput,
      writerTail, receipt,
      onInputAccepted, onBodyWriteAttempt }: {
      typedText?: boolean;
      literalBody?: string;
      questionText?: string;
      writerTail?: Promise<void>;
      receipt?: SubmitReceipt;
      onTypedSubmit?: (result: Omit<TypedWriteResult, 'before'>) => void;
      explicitSubmit?: boolean;
      automaticSubmit?: boolean;
      launcherAuto?: boolean;
      suggestionBeforePaste?: string;
      humanInput?: boolean;
      viewerInput?: 'viewer' | 'key';
      onInputAccepted?: (chars: number) => void;
      onBodyWriteAttempt?: () => void;
    } = {}): Promise<string | null> {
    const nudge = nudgeKey !== undefined;
    this.refuseIfInputFailed();
    // A bare Enter is an explicit submit key, not text to append to a viewer
    // draft. It still waits for the bounded redraw; automatic submits stay held.
    const bareEnter = (input === '\r' || input === '\n') && !automaticSubmit && !launcherAuto && !nudge;
    const viewerHold = !humanInput && !terminalReport && (input.length > 0 || launcherAuto)
      ? await this.waitForViewerRedraw(!bareEnter) : undefined;
    // A direct Enter can submit a visible Codex reply. Hidden drafts retain
    // the recent-input guard before the caller's explicit key goes through.
    if (viewerHold === 'draft' && (this.composerUnknown || !(bareEnter && (this.agent === 'codex' || !this.recentInput)))) {
      onNudgeAbort?.('line-not-seen');
      onTypedSubmit?.({ submitted: false, submitRetried: false, writeWithheld: 'draft',
        message: this.draftHoldMessage() });
      return this.getScreen(false);
    }
    const module = this.agentModule;
    if (launcherAuto && this.renderer.hasPendingWrites) await this.flushQueuedOutputBefore();
    const rememberBar = () => {
      if (!typedText || (this.agent !== 'opencode' && this.agent !== 'mimo') || this.renderer.hasPendingWrites) return;
      this.barBefore = this.readComposer(() => beforeBarSubmit(this.nudgeView(), this.agent)) ?? undefined;
    };
    if (launcherAuto) rememberBar();
    const launcherSubmit = launcherAuto === true && this.launcherBoxFocused(true) && !this.questionOpen({ startingEdit: true });
    if (launcherAuto) onTypedSubmit?.({ submitRetried: false, submitApplied: launcherSubmit,
      ...(!launcherSubmit && { submitReason: 'agent-input-not-focused' }) });
    const data = launcherSubmit ? input + '\r' : input;
    const hasInput = reportingChunks(data);
    const onAccepted = (chunk: string) => {
      onInputAccepted?.(chunk.length);
      if (hasInput(chunk.length)) this.acceptReportInput(chunk === data ? data : undefined);
    };
    const writeSubmitKey = (key: string) => this.writePty(key, undefined, receipt, () => onAccepted(key));
    const explicitModule = explicitSubmit && module?.nudge ? module : undefined;
    // Never let a launcher append Enter to an unguarded body, even for a multiline paste.
    let typedSubmit = !humanInput && (launcherSubmit || explicitModule !== undefined || nudge || this.delayedSubmission(data));
    const holdInput = (reason: AutomaticInputHeld['reason'], message: string = reason === 'prompt-showing'
      ? questionOpenMessage(questionText ?? '') : reason) => {
      if (reason !== 'draft') onNudgeAbort?.(reason);
      onTypedSubmit?.({ submitted: false, submitRetried: false, writeWithheld: reason, message });
    };
    const hasLineBreak = /[\r\n]/u.test(data);
    let typedOutputDeadline = performance.now() + TYPED_SUBMIT_WAIT_MS;
    if (!humanInput && !terminalReport && this.agent === 'claude' && hasLineBreak) {
      if (this.renderer.hasPendingWrites) await this.flushOutputBefore(typedOutputDeadline);
      const panelHold = this.panelHoldReason();
      if (panelHold && (!typedSubmit || nudge || /[\r\n]/u.test(data.slice(0, -1)) || data.length === 1)) {
        holdInput(panelHold);
        return this.renderer.snapshot().screen;
      }
      if (/^[\r\n]/u.test(data) && dimSuggestion(this.nudgeView())) {
        holdInput('line-not-seen', 'draft');
        return this.renderer.snapshot().screen;
      }
    }
    const matchBox = nudge ? undefined : this.plainTextBoxReader(data);
    const includeBox = matchBox !== undefined;
    let currentBefore = true;
    let powerShellEcho: ReturnType<Session['shellInputEcho']>;
    let shellPid: number | undefined;
    let ownerFailure: string | undefined;
    if (typedSubmit && !launcherSubmit && (module?.nudge || ready)) {
      // A typed body needs the output already queued, not a quiet screen.
      let drained: number | undefined;
      if (explicitModule) {
        await this.flushQueuedOutputBefore(typedOutputDeadline);
        drained = this.outputVersion;
      } else drained = await this.renderedBefore(typedOutputDeadline);
      if (explicitModule && this.powerShellOwner) {
        let budget = POWERSHELL_OWNER_WAIT_MS;
        const queued = this.inputQueueVersion;
        const body = data.slice(0, -explicitModule.input!.submit!.key.length);
        // Mode switches and profile output can precede the first prompt.
        // An agent composer can also become ready while the shell starts.
        while (drained !== undefined && !this.agentOwnsInput(explicitModule, this.renderer.snapshot().screen, includeBox)) {
          const candidate = this.shellInputEcho(body);
          if (candidate) {
            const revision = drained;
            const began = performance.now();
            const owner = await this.checkShellOwner(budget);
            const elapsed = performance.now() - began;
            budget -= elapsed;
            typedOutputDeadline += elapsed;
            drained = await this.flushOutputBefore(typedOutputDeadline);
            if (this.inputQueueVersion !== queued) throw new PersonInputQueued();
            // A startup paint or resize invalidates the anchor. Read the new
            // prompt before spending any more of the same lookup allowance.
            if (owner === 'changed' || owner === 'resize') continue;
            if (owner === 'timeout' || owner === undefined) {
              ownerFailure = owner === 'timeout' ? shellOwnerTimeout : lineNotSeen;
              break;
            }
            if (drained === revision) {
              shellPid = owner;
              powerShellEcho = candidate;
              break;
            }
            continue;
          }
          await this.pauseSubmit(Math.min(NUDGE_SUBMIT_POLL_MS, typedOutputDeadline - performance.now()));
          drained = await this.flushOutputBefore(typedOutputDeadline);
        }
      }
      currentBefore = explicitModule ? drained !== undefined :
        drained === this.outputVersion && !this.renderer.hasPendingWrites;
      if (nudge && !currentBefore) { onNudgeAbort?.(failedCheck()); return null; }
    }
    if (questionText !== undefined && this.renderer.hasPendingWrites) {
      await this.flushQueuedOutputBefore(typedOutputDeadline);
    }
    if (typedSubmit && !launcherAuto && !nudge) rememberBar();
    let stablePane = true;
    const inset = this.agent === 'mimo' && typedSubmit && matchBox && !terminalReport && data.length > 1 &&
      !this.renderer.hasPendingWrites ? this.readComposer(() => welcomePane(this.nudgeView(), true)) : undefined;
    if (inset) {
      const revision = this.outputVersion;
      // Only a framed paste can produce a label. A visible draft needs
      // neither a label nor a settled screen before the body.
      const body = data.slice(0, -1);
      const framed = this.bracketedPaste && (body.length > WRITE_CHUNK_CHARS || /[\r\n]/u.test(body));
      const wrap: ProseWrap = { body, widths: new Map() };
      this.proseWrap = wrap;
      this.submitPane = { kind: 'welcome', key: inset.key, since: this.lastChange, observed: revision, revision };
      const remaining = TYPED_PLACEHOLDER_SETTLE_MS - this.pasteBaselineQuietMs();
      if (remaining > 0 && (framed || mayShowProseTail(wrap, inset.width, inset.height))) {
        await this.pauseSubmit(remaining);
        const drained = await this.flushOutputBefore(performance.now() + TYPED_SUBMIT_WAIT_MS);
        // A change here rules out a label or a tail. The exact echo can still prove the write.
        stablePane = drained === this.outputVersion && !this.renderer.hasPendingWrites && this.submitPane.revision === revision;
      }
    }
    if (typedSubmit && this.agent === 'hermes' && !this.beginHermesSubmission(Date.now())) {
      holdInput('prompt-showing');
      return this.getScreen(false);
    }
    if (questionText !== undefined && !this.questionAllowsText(questionText, undefined, true)) {
      holdInput('prompt-showing', questionOpenMessage(questionText));
      return this.getScreen(false);
    }
    // A deliberate bare Enter can answer a question without a draft echo.
    if (explicitSubmit && data === '\r' && currentBefore && this.questionOpen()) typedSubmit = false;
    // Optional stall discovery can use an applied frame. It must not hold a viewer key.
    if (!terminalReport && data.length > 0 && this.agentModule?.stalls !== undefined && !this.stallTracker.tracking) {
      if (!humanInput && !this.unconfirmedNudge && !typedSubmit) {
        await this.renderedBefore(performance.now() + TYPED_SUBMIT_WAIT_MS);
        this.submitGuard?.signal.throwIfAborted();
      }
      if (!this.renderer.hasPendingWrites && this.stallInk?.possible) this.refreshStall();
    }
    if (ready !== undefined) {
      this.refuseIfEnded();
      if (!ready(this.renderer.snapshot().screen, 'before')) return null;
    }
    if (!terminalReport && !typedText && !bareEnter && data.length) this.clearTypedDraftReport();
    // Several accepted writes can share one repaint. Keep their full text
    // until another input intervenes, even while the editor still looks empty.
    const own = typedText && this.unsentText?.revision === this.promptInputRevision ? this.unsentText : undefined;
    const prefix = own?.text ?? '';
    const ends = own?.ends ?? [];
    const placeholders = typedText && !own && !typedSubmit && module?.input?.submit?.pastePlaceholder &&
      !this.renderer.hasPendingWrites ? this.visiblePastePlaceholders() : own?.placeholders ?? null;
    if ((typedText || launcherSubmit) && module?.nudge && !this.renderer.hasPendingWrites) {
      const reader = module.nudge;
      const stage = this.readComposer(() => {
        const view = this.nudgeView();
        // A draft verdict alone can describe an incomplete frame or a quoted prompt.
        const editor = module.input?.composerVisible?.(view) ?? !!reader.inputProof?.(view).span;
        // An unfocused frame cannot grant another edit. Unruled Codex reports
        // an unfocused copy through its draft reader instead of a frame.
        const lostFocus = own && !editor && (reader.inputProof?.(view).reason === 'cursor' ||
          (this.agent === 'codex' && ends.some(end => reader.readiness({ ...view, expectedDraft: prefix.slice(0, end) }) === 'draft')));
        if (lostFocus || (editor && reader.readiness({ ...view, whenBusy: 'queue', proveDraft: true }) === 'draft' &&
          !(this.agent === 'claude' && dimSuggestion(view)))) {
          // A repaint may lag by several writes. Only a complete accepted part
          // can prove ownership, and only for an edit, never for Enter itself.
          const appending = !hasLineBreak || (typedSubmit && data.length > 1);
          const stage = lostFocus ? -1 : ends.findIndex(end => {
            if (!appending && end !== prefix.length) return false;
            const expectedDraft = prefix.slice(0, end);
            const check = { ...view, expectedDraft, requireDraftEnd: true, proveDraft: true };
            const box = this.agent === 'codex' ? module.input?.submit?.matchBox?.(check, expectedDraft, placeholders) : undefined;
            return box ?? reader.readiness(check) === 'ready';
          });
          return stage < 0 && !hasLineBreak && this.pendingMailPrefix(view) ? 0 : stage;
        }
        return 0;
      });
      if (stage === null || stage < 0) {
        this.unsentText = undefined;
        holdInput('draft', this.draftHoldMessage());
        return this.getScreen(false);
      }
      // Once a longer echo has appeared, a shorter one is an edit.
      if (stage > 0) ends.splice(0, stage);
    }
    // Recorded BEFORE the bytes go in, when the screen still shows what this
    // input is answering: the waiter's stale-prompt guard needs that prompt,
    // and its echo guard needs the input itself.
    if (!terminalReport) this.lastInputData = data;
    const answered = terminalReport ? this.reportMail(data) :
      !nudge && data.length > 0 ? this.notePersonInput(data, viewerInput) : undefined;
    if (!terminalReport && data.length > 0) {
      // Discovery may still be queued. Capture the screen this input answers
      // before suppressing it, so a delayed check cannot announce that old turn.
      // A key cannot repair the local server. Keep a recognised banner and
      // its settle timer until the rendered banner actually goes away.
      if (this.stallTracker.reason !== 'server-lost' && this.stallState?.reason !== 'server-lost') {
        this.stallTracker.noteInput();
        this.clearStallTimer();
        this.publishStall(undefined);
      }
    }
    const snapshot = humanInput ? this.readComposer(() => this.renderer.snapshot()) : this.renderer.snapshot();
    const screen = snapshot?.screen ?? '';
    if (receipt) receipt.before = screen;
    // Nothing written and nothing painted for a while: no earlier paste can still be
    // waiting to paint its placeholder, so a new placeholder can only be this body's.
    const settledBefore = stablePane && this.pasteBaselineQuietMs() >= TYPED_PLACEHOLDER_SETTLE_MS &&
      (nudge || performance.now() >= this.pasteWindowEnd || isSlashDraft(data));
    if (!terminalReport) {
      this.lastInputAt = Date.now();
      this.inputVersion++;
    }
    if (!terminalReport && data.length > 0) this.promptInputRevision++;
    if (!terminalReport && snapshot) {
      this.stalePrompts.noteInput(screen, this.agent, this.renderer.promptStyles(snapshot.lines), snapshot.promptRows);
    }

    // A menu answer has no composer draft to prove. Keep its body and Enter as
    // separate writes, and never carry Enter into a different question.
    const answerPrompt = questionText !== undefined && this.questionOpen({ screen, startingEdit: true })
      ? this.answerablePrompt(screen, Date.now(), undefined, false) : null;
    if (typedSubmit && answerPrompt && !nudge && !launcherSubmit) {
      const key = this.agentModule?.input?.submit?.key ?? '\r';
      const body = data.slice(0, -key.length);
      try {
        if (body) {
          const claudeChoiceOutput = this.agent === 'claude' && /^\d+$/u.test(body.trim()) ? this.outputVersion : undefined;
          await this.writeData(body, onAccepted, undefined, false, undefined, 'anywhere', false,
            questionText, typedOutputDeadline);
          await this.finishMenuAnswer(answerPrompt.signature, answerPrompt.question, screen, key, claudeChoiceOutput,
            writeSubmitKey, onTypedSubmit, holdInput);
          return screen;
        }
        this.submitGuard?.signal.throwIfAborted();
        writeSubmitKey(key);
        onTypedSubmit?.({ submitted: true, plainSubmitSent: true, submitRetried: false });
      } catch (error) {
        if (!(error instanceof AutomaticInputHeld)) throw error;
        holdInput(error.reason, 'A question is open. Use a displayed answer, terminal_key, or the viewer.');
      }
      return screen;
    }

    if (typedSubmit) {
      const submit = this.agentModule?.input?.submit;
      let key = nudgeKey ?? submit!.key;
      const body = data.slice(0, -key.length);
      const expected = prefix + body;
      const delayMs = nudge ? Math.max(NUDGE_SUBMIT_DELAY_MS, submit?.delayMs ?? 0)
        : this.typedSubmitDelay(body);
      const queuedInputVersion = this.inputQueueVersion;
      const queuedWriteVersion = this.writeQueueVersion;
      let readableComposer = launcherSubmit || (explicitModule ? this.agentOwnsInput(explicitModule, screen, includeBox) :
        !nudge && module?.nudge !== undefined && !this.shellPromptBeforeAgent());
      const shellEcho = explicitModule && currentBefore && !readableComposer
        ? (this.powerShellOwner ? powerShellEcho : this.shellInputEcho(body)) : undefined;
      // Without a settled screen before the body, no placeholder can prove this write:
      // only the exact typed line can.
      let placeholdersBefore: ReadonlySet<string> | null = this.agent !== 'claude' && readableComposer && settledBefore &&
        (this.agent !== 'muse' || (!prefix && !nudge &&
          module?.nudge?.readiness({ ...this.nudgeView(), whenBusy: 'skip' }) === 'ready'))
        ? this.visiblePastePlaceholders() : null;
      this.submitGuard?.signal.throwIfAborted();
      if (nudge) {
        this.scheduleDraft = body;
        this.pendingTurnSubmitted = false;
        this.pendingTurnBusy = false;
        this.pendingQuietSince = this.pendingClock();
      }
      const canOwnBody = this.painted && !this.renderer.hasPendingWrites &&
        (nudge || (readableComposer && this.pendingComposerVerdict().ready));
      const outputBeforeBody = this.outputVersion;
      if (!nudge && readableComposer && !this.submitPane && (this.agent === 'opencode' || this.agent === 'mimo')) {
        const kind = slashCommand(this.agent, expected) ? 'command' : 'draft';
        const drawing = this.readComposer(() => this.submitDrawing(kind));
        this.submitPane = { kind, key: drawing?.key, since: this.lastChange, observed: outputBeforeBody, revision: outputBeforeBody };
      }
      const editorBeforeBody = this.submitPane?.revision ?? outputBeforeBody;
      const bodyInputVersion = this.inputVersion;
      // The next repaint could be the viewer's echo. Keep this decision through
      // both the submit check and any cleanup if the viewer interrupts us.
      this.viewerEchoPending = !nudge && this.outputAtViewerInput !== undefined &&
        (this.outputAtViewerInput === outputBeforeBody || this.renderer.hasPendingWrites);
      const mimoSuggestion = this.agent === 'mimo' && canOwnBody && !nudge && !prefix && !isSlashDraft(body)
        ? mimoSuggestionBeforeEdit(this.nudgeView()) : undefined;
      let acceptedChars = 0;
      let bodyComplete = false;
      try {
        const readBox = readableComposer ? matchBox : undefined;
        // The unsent draft, the submit polls and the receipt can all see the same echo.
        if (readBox && submit?.scrolls && this.proseWrap?.body !== expected) {
          this.proseWrap = { body: expected, widths: new Map() };
        }
        const boxBefore = readBox?.(this.nudgeView(), expected, null);
        const claudeBefore = this.agent === 'claude' && readableComposer && expected && this.typedDraftVisible(expected, null);
        const barBefore = !nudge && readableComposer && (this.agent === 'opencode' || this.agent === 'mimo') &&
          slashCommand(this.agent, expected) && barCommandPresent(this.agent, this.nudgeView(), expected);
        // Without paste framing a literal line ending could submit a partial draft.
        if ((readBox || launcherSubmit) && !this.bracketedPaste && /[\r\n]/u.test(body)) {
          onTypedSubmit?.({ submitted: false, submitRetried: false, message: lineNotSeen });
          return screen;
        }
        // An attempted PTY write may accept bytes even if it throws before its receipt callback.
        if (body.length > 0) onBodyWriteAttempt?.();
        await this.writeData(body, chunk => {
          acceptedChars += chunk.length;
          onAccepted(chunk);
        }, undefined, false, this.agent === 'claude' || readBox || launcherSubmit ? body : undefined, nudge ? 'none' : 'editor',
        false, questionText, typedOutputDeadline, bracketed => {
          // The last output drain can finish after the shell has taken focus.
          // The text can still go through, but the submit must stop here.
          if (launcherSubmit && !this.launcherBoxFocused(true)) currentBefore = false;
          // A line count or a scrolled tail cannot rule out a pre-existing prefix.
          // Require the same empty editor right up to this direct write.
          if (readBox && submit?.scrolls && (!canOwnBody || prefix || this.viewerEchoPending ||
            (this.submitPane && this.submitPane.key === undefined) ||
            (this.submitPane?.revision ?? this.outputVersion) !== editorBeforeBody || this.renderer.hasPendingWrites)) {
            placeholdersBefore = null;
          }
          if (!bracketed) return;
          // Only a single framed paste can claim a new Claude paste number.
          // The earlier empty editor must still be the last complete output.
          if (this.agent === 'claude' && readBox && !prefix && settledBefore && this.painted &&
            this.outputVersion === outputBeforeBody && !this.renderer.hasPendingWrites) {
            const view = this.nudgeView();
            const numbers = pasteNumbersBefore(view);
            // A focused dim suggestion can be replaced by this paste. It
            // grants no ownership for cleanup, a bare Enter or a retry.
            if (numbers && (canOwnBody || (dimSuggestion(view) && nudgeVerdict(this.agentModule,
              { ...view, stall: this.getStalled(), unchangedMs: NUDGE_QUIET_MS }, 'ready').ready))) {
              placeholdersBefore = numbers;
            }
          }
        });
        bodyComplete = true;
        if (nudge && canOwnBody && (this.agent === 'codex' || this.agent === 'qoder')) {
          this.schedulePaste = { outputBeforeBody, bodyInputVersion, ptyWriteRevision: this.ptyWriteRevision };
        }
        let bodyWrittenAt = performance.now();
        if (ownerFailure) {
          onTypedSubmit?.({ submitted: false, submitRetried: false, message: ownerFailure });
          return screen;
        }
        // A copy present before typing cannot establish that the new body has arrived.
        if (claudeBefore || barBefore) {
          holdInput('line-not-seen', lineNotSeen);
          return screen;
        }
        if (!currentBefore || boxBefore === true || boxBefore === 'visible') {
          onTypedSubmit?.({ submitted: false, submitRetried: false, message: lineNotSeen });
          return screen;
        }
        if (explicitModule && !readableComposer) {
          let deadline = performance.now() + TYPED_SUBMIT_WAIT_MS;
          let budget = POWERSHELL_OWNER_WAIT_MS;
          let resamplingOwner = false;
          let timeoutMessage = shellEcho ? shellEchoTimeout : lineNotSeen;
          for (;;) {
            const drained = await this.flushOutputBefore(deadline);
            if (this.typedSubmitInterrupted(bodyInputVersion, queuedInputVersion) ||
              (powerShellEcho && this.inputQueueVersion !== queuedInputVersion)) {
              onTypedSubmit?.({ submitted: false, submitRetried: false, message: otherInputArrived });
              return screen;
            }
            if (drained === undefined) {
              onTypedSubmit?.({ submitted: false, submitRetried: false, message: timeoutMessage });
              return screen;
            }
            if (drained !== this.outputVersion || this.renderer.hasPendingWrites) continue;
            const state = shellEcho?.read();
            if (!state || state === 'changed' || this.agentInterfaceVisible(explicitModule, includeBox)) {
              // A new composer can establish its own draft before confirmation.
              // Once confirming a shell line, a different line cannot replace it.
              if (!resamplingOwner) break;
              onTypedSubmit?.({ submitted: false, submitRetried: false, message: lineNotSeen });
              return screen;
            }
            // A prediction can still give way to the exact body before the deadline.
            if (state === 'suggestion') timeoutMessage = lineNotSeen;
            if (state === 'complete') {
              if (this.powerShellOwner) {
                const echoIsCurrent = this.watchShellFrame();
                let sampleIsCurrent = echoIsCurrent;
                const began = performance.now();
                const current = await this.checkShellOwner(budget, shellPid, () => {
                  sampleIsCurrent = this.watchShellFrame();
                }, () => shellEcho?.read() === 'complete' && !this.agentInterfaceVisible(explicitModule, includeBox));
                const elapsed = performance.now() - began;
                budget -= elapsed;
                deadline += elapsed;
                bodyWrittenAt += elapsed;
                // Drain the new frame and prove the echo again before taking
                // another console sample. The body has already been written.
                if (current === 'changed' || current === 'resize') {
                  resamplingOwner = true;
                  continue;
                }
                if (current === undefined || current !== shellPid) {
                  onTypedSubmit?.({ submitted: false, submitRetried: false,
                    message: current === 'timeout' ? shellOwnerTimeout : lineNotSeen });
                  return screen;
                }
                // Only a stable frame can accompany the fresh console snapshot.
                // An earlier repaint during image lookup needs a new exact-echo check.
                if (!sampleIsCurrent() || this.renderer.hasPendingWrites ||
                  this.inputQueueVersion !== queuedInputVersion ||
                  this.typedSubmitInterrupted(bodyInputVersion, queuedInputVersion) || performance.now() >= deadline) continue;
                if (!echoIsCurrent() && (shellEcho?.read() !== 'complete' || this.agentInterfaceVisible(explicitModule, includeBox))) continue;
              }
              this.refuseIfInputFailed();
              this.refuseIfEnded();
              this.submitGuard?.signal.throwIfAborted();
              const panelHold = this.panelHoldReason(body, true);
              if (panelHold) {
                holdInput(panelHold);
                return screen;
              }
              if (questionText !== undefined && this.renderer.hasPendingWrites) await this.flushQueuedOutputBefore();
              // A PowerShell command comment can say "Press enter to continue".
              // Its proven echo belongs to the shell, not an agent question.
              if (questionText !== undefined && !shellEcho && !this.questionAllowsText(questionText, body)) {
                holdInput('prompt-showing', 'A question is open. Enter was withheld; use a displayed answer or terminal_key.');
                return screen;
              }
              writeSubmitKey(key);
              onTypedSubmit?.({ submitted: true, plainSubmitSent: true, submitRetried: false });
              if (this.scheduleDraft !== null) this.pendingTurnSubmitted = true;
              return screen;
            }
            await this.pauseSubmit(Math.min(NUDGE_SUBMIT_POLL_MS, deadline - performance.now()));
          }
          // A newly opened agent must show the body we already sent.
          readableComposer = true;
        }
        let typedDraftSeen = false;
        let settled: { command?: string; revision: number; barList?: string } | undefined;
        if (readableComposer) {
          const seen = await this.waitForTypedDraft(expected, placeholdersBefore, bodyWrittenAt,
            delayMs, bodyInputVersion, queuedInputVersion, !nudge, mimoSuggestion);
          typedDraftSeen = !!seen;
          if (typeof seen === 'object') settled = seen;
        } else {
          await this.pauseSubmit(delayMs);
        }
        this.refuseIfInputFailed();
        // A program without a readable composer (a plain shell) keeps writing input as
        // before: the write itself fails if the terminal has gone. Only a nudge or a
        // readable agent composer is refused here once the session has ended.
        if (nudge || this.agentModule?.nudge !== undefined) this.refuseIfEnded();
        if (ready !== undefined) {
          // A program may paint a pasted line some time after it arrives, so
          // the check repeats until the screen holds the line or the wait ends.
          // Any other input during the wait still abandons the submit.
          const deadline = performance.now() + NUDGE_SUBMIT_WAIT_MS;
          let checkedIdle = false;
          for (;;) {
            const drained = await this.flushOutputBefore(deadline);
            this.submitGuard?.signal.throwIfAborted();
            this.refuseIfEnded();
            if (suggestionBeforePaste === undefined && this.inputQueueVersion !== queuedInputVersion) {
              onNudgeAbort?.('other-input-arrived');
              return null;
            }
            if (drained === this.outputVersion && !this.renderer.hasPendingWrites) {
              const decision = ready(this.renderer.snapshot().screen, 'submit');
              if (decision === true) break;
              if (decision) {
                key = this.nudgeSubmit(decision === 'queue');
                if (decision === 'queue' || checkedIdle) break;
                checkedIdle = true;
                continue;
              }
            }
            checkedIdle = false;
            if (performance.now() >= deadline) {
              onNudgeAbort?.(failedCheck());
              return null;
            }
            await this.pauseSubmit(NUDGE_SUBMIT_POLL_MS);
            this.refuseIfInputFailed();
          }
        }
        if ((readableComposer && typedDraftSeen) || (automaticSubmit && !readableComposer && this.renderer.hasPendingWrites)) {
          const drained = await this.flushOutputBefore(performance.now() + TYPED_SUBMIT_WAIT_MS);
          // A new command list or a different folded paste can arrive during the last drain.
          const pane = this.submitPane;
          const checked = settled?.revision ?? pane?.settled;
          typedDraftSeen = this.submitOutputCurrent(drained) &&
            (checked === undefined || checked === (pane?.revision ?? drained));
          if (!readableComposer && !typedDraftSeen) {
            holdInput('line-not-seen');
            return screen;
          }
        }
        const beforeSubmitScreen = !nudge ? this.renderer.snapshot().screen : '';
        const beforeSubmitVerdict = !nudge ? this.pendingComposerVerdict() : null;
        const wasBusy = beforeSubmitVerdict?.ready === false && beforeSubmitVerdict.reason === 'busy';
        if (this.typedSubmitInterrupted(bodyInputVersion, queuedInputVersion)) {
          onNudgeAbort?.('other-input-arrived');
          onTypedSubmit?.({ submitted: false, submitRetried: false, message: otherInputArrived });
          return screen;
        }
        const readProof = () => typedDraftSeen && (settled?.barList ? this.typedBarCommand(expected) === settled.barList :
          this.typedDraftVisible(expected, placeholdersBefore, !nudge, mimoSuggestion));
        let proof = readProof();
        if (questionText !== undefined && this.renderer.hasPendingWrites) {
          await this.flushQueuedOutputBefore();
          if (this.submitPane && proof) proof = readProof();
        }
        if (questionText !== undefined && (!this.questionAllowsText(questionText, expected) ||
            (launcherSubmit && this.questionOpen({ expectedDraft: expected })))) {
          holdInput('prompt-showing', 'A question is open. Enter was withheld; use a displayed answer or terminal_key.');
          return screen;
        }
        // Viewer clicks are terminal reports. They advance the write queue even
        // though they do not count as typing and can still be waiting for this slot.
        const guardedPaste = proof === 'folded' || (this.agent === 'muse' && proof === 'box' && placeholdersBefore);
        const queuedDuringPreflight = (settled?.barList || (guardedPaste && submit?.scrolls)) && writerTail !== this.writeChain;
        const revision = this.submitPane?.revision ?? this.outputVersion;
        if (queuedDuringPreflight || this.submitPaneChanged() || ((guardedPaste || settled?.barList) &&
            (settled?.revision !== revision || this.writeQueueVersion !== queuedWriteVersion || this.renderer.hasPendingWrites))) {
          holdInput('line-not-seen', lineNotSeen);
          return screen;
        }
        // A viewer click can move the caret after a MiMo suggestion was replaced.
        if (this.agent === 'mimo' && proof === 'box' && this.writeQueueVersion !== queuedWriteVersion) {
          holdInput('line-not-seen', lineNotSeen);
          return screen;
        }
        if ((readableComposer && !proof) || (launcherSubmit && !settled?.barList && !this.launcherBoxFocused())) {
          const panelHold = this.panelHoldReason(expected, true);
          if (this.submitGuard?.hermesPanel?.changed) holdInput('prompt-showing');
          else if (panelHold) holdInput(panelHold);
          else if (readBox?.(this.nudgeView(), expected, placeholdersBefore) === 'partial') {
            holdInput('line-not-seen', 'The end of the typed text is in the input box. The full text could not be checked. Enter was not sent.');
          } else onTypedSubmit?.({ submitted: false, submitRetried: false, message: lineNotSeen });
          return screen;
        }
        // On Windows the program can end before its exit event; never send Enter after it.
        if (this.agentModule?.nudge !== undefined) this.refuseIfEnded();
        this.submitGuard?.signal.throwIfAborted();
        const submitPanelHold = this.panelHoldReason(expected, true);
        if (submitPanelHold) {
          holdInput(submitPanelHold);
          return screen;
        }
        // A paste placeholder can authorise the key but cannot identify a command.
        const command = proof === true ? settled?.command : undefined;
        const exactCommand = command && (settled?.barList || module?.nudge?.readiness({
          ...this.nudgeView(), expectedDraft: expected, requireDraftEnd: true,
        }) === 'ready') ? command : undefined;
        writeSubmitKey(key);
        if (this.agent === 'codex' && key === '\r' && (proof === 'box' || nudge)) this.codexRunningTurn = false;
        if (!nudge) {
          this.confirmingTypedWrite = explicitSubmit ? writerTail : undefined;
          onTypedSubmit?.(readableComposer || this.agentModule?.nudge === undefined
            ? await this.checkTypedSubmission(expected, key, queuedWriteVersion,
              proof, beforeSubmitScreen, wasBusy, placeholdersBefore, onInputAccepted, exactCommand, launcherSubmit, receipt)
            : { submitRetried: false,
              message: "Submit key sent; the agent's composer was not on screen when the text was typed." });
        }
        if (!nudge && this.scheduleDraft !== null) {
          this.pendingQuietSince = this.pendingClock();
          this.pendingTurnSubmitted = true;
        }
        if (nudge) {
          this.scheduleDraft = null;
          this.schedulePaste = undefined;
          this.pendingTurnSubmitted = false;
          this.pendingTurnBusy = false;
        }
      } catch (error) {
        // Once Enter has gone to the PTY, never try to clear a draft for the viewer.
        if (receipt?.queueVersion !== undefined) throw error;
        if (error instanceof AutomaticInputHeld) {
          if (nudge) this.scheduleDraft = acceptedChars > 0 ? body.slice(0, acceptedChars) : null;
          holdInput(error.reason);
          return screen;
        }
        if (error instanceof PersonInputQueued) {
          const written = body.slice(0, acceptedChars);
          if (canOwnBody && written && this.inputVersion === bodyInputVersion && this.canInspectDraft(outputBeforeBody)) {
            // The viewer frame has not reached the PTY yet. Clear only our exact draft before it does.
            this.clearTypedDraft(written, nudge, key !== this.nudgeSubmit(), suggestionBeforePaste,
              this.queuedHumanInputFrames > 0);
          }
          onNudgeAbort?.('other-input-arrived');
          onTypedSubmit?.({ submitted: false, submitRetried: false, message: otherInputArrived });
          return screen;
        }
        if (bodyComplete) onNudgeAbort?.(failedCheck());
        throw error;
      } finally {
        this.viewerEchoPending = false;
      }
      return screen;
    }

    try {
      await this.writeData(data, onAccepted, answered, humanInput || terminalReport, literalBody,
        hasLineBreak ? 'none' : 'anywhere', automaticSubmit, questionText, typedOutputDeadline,
        undefined, explicitSubmit || automaticSubmit ? receipt : undefined);
    } catch (error) {
      if (!(error instanceof AutomaticInputHeld)) throw error;
      holdInput(error.reason);
      return screen;
    }
    // Text sent at a launcher prompt cannot be a prefix of a later agent draft.
    if (typedText && !launcherAuto && module?.nudge && !data.endsWith('\r')) {
      const text = prefix + data;
      ends.push(text.length);
      this.unsentText = { text, ends, revision: this.promptInputRevision, placeholders };
    }
    if (!terminalReport && this.scheduleDraft !== null &&
      data.endsWith(this.nudgeSubmit())) this.pendingTurnSubmitted = true;
    return screen;
  }

  private clearTypedDraft(written: string, nudge: boolean, queueDraft = false, suggestionBeforePaste?: string,
    beforeViewerInput = false): void {
    if (!beforeViewerInput && this.viewerEditUndrawn()) return;
    const view = this.nudgeView();
    const inspect = this.agentModule?.nudge?.stagedDraft;
    const verdict = nudgeVerdict(this.agentModule, { ...view, expectedDraft: written, unchangedMs: 0,
      stall: this.getStalled(), queueDraft, suggestionBeforePaste: suggestionBeforePaste ?? null },
      inspect ? (inspect(view, written) ? 'ready' : 'draft') : undefined);
    if (!verdict.ready) return;
    this.writePty('\x15');
    this.reportInputRevision++;
    if (nudge) {
      this.scheduleDraft = null;
      this.schedulePaste = undefined;
      this.deliveryAbort = undefined;
    }
  }

  private typedLineInTranscript(body: string, beforeScreen: string): boolean {
    const signature = this.agentModule?.reading.composer.text;
    if (signature === undefined) return false;
    const composer = new RegExp(signature, 'u');
    const transcript = (screen: string): string => {
      const lines = screen.split('\n');
      let at = -1;
      for (let i = 0; i < lines.length; i++) if (composer.test(lines[i]!)) at = i;
      return at < 0 ? '' : lines.slice(0, at).join('\n');
    };
    const after = transcript(this.renderer.snapshot().screen);
    return after.includes(body) && !transcript(beforeScreen).includes(body);
  }

  private async waitForSubmitRepaint(ms: number): Promise<boolean> {
    try {
      await this.pauseSubmit(ms);
      const drained = await this.renderedBefore(performance.now() + TYPED_SUBMIT_WAIT_MS);
      return drained === this.outputVersion && !this.renderer.hasPendingWrites;
    } catch (error) {
      // Enter was already written. The caller checks the queue revision before
      // confirming or retrying it.
      if (!(error instanceof PersonInputQueued)) throw error;
      return false;
    }
  }

  private async checkTypedSubmission(body: string, key: string, queuedWriteVersion: number,
    draftSeen: boolean | 'box' | 'folded', beforeSubmitScreen: string, wasBusy: boolean,
    placeholdersBefore: ReadonlySet<string> | null, onInputAccepted?: (chars: number) => void, command?: string,
    launcherSubmit = false, receipt?: SubmitReceipt):
    Promise<Omit<TypedWriteResult, 'before'>> {
    if (this.agentModule?.nudge === undefined) {
      return { submitRetried: false,
        message: 'Submit key sent; this programme has no readable composer.' };
    }
    const panelHold = this.panelHoldReason(body, true);
    if (panelHold && !command) {
      return { submitRetried: false, message: panelHold };
    }
    const settleMs = this.agentModule.input?.submit?.settleMs ?? TYPED_SUBMIT_SETTLE_MS;
    const repainted = await this.waitForSubmitRepaint(settleMs);
    if (this.writeQueueVersion !== queuedWriteVersion) {
      return { submitRetried: false,
        message: 'Submit key sent; later input arrived before the composer check.' };
    }
    if (!repainted) return { submitRetried: false, message: 'Submit key sent; the composer repaint timed out.' };
    if (command) {
      // A second Enter could select an item in the command's new panel.
      // Busy output and transcript echoes alone cannot identify its effect.
      const verdict = this.pendingComposerVerdict();
      // Muse can clear its focused input during a turn, before the
      // composer has been quiet long enough to accept queued mail.
      if (verdict.ready ||
          (verdict.reason === (this.agent === 'muse' ? 'quiet' : 'input-box-not-found') &&
            clearedCommand(this.agentModule, this.nudgeView())) ||
          (commandPanelOpened(command, beforeSubmitScreen, this.renderer.snapshot().screen) &&
            !this.agentModule.input?.composerVisible?.(this.nudgeView()))) {
        return { submitted: true, commandSubmitted: true, submitRetried: false };
      }
      return { submitRetried: false, message: 'Submit key sent. The screen did not confirm the command.' };
    }
    const remaining = this.typedDraftVisible(body, placeholdersBefore);
    if (!remaining) {
      const verdict = this.pendingComposerVerdict();
      if ((draftSeen && verdict.ready) || (!wasBusy && !verdict.ready && verdict.reason === 'busy') ||
        this.typedLineInTranscript(body, beforeSubmitScreen)) {
        return { submitted: true, submitRetried: false };
      }
      // OpenCode can remove the start box before drawing the conversation.
      // Take one more reading in that gap. Never retry the key here.
      if (this.agent === 'opencode' && draftSeen === 'box' && !verdict.ready && verdict.reason === 'input-box-not-found') {
        const refreshed = await this.waitForSubmitRepaint(settleMs);
        if (refreshed && this.writeQueueVersion === queuedWriteVersion && !this.exited && !this.isKilled && !this.programEnded &&
          !this.typedDraftVisible(body, placeholdersBefore)) {
          const next = this.pendingComposerVerdict();
          if (next.ready || (!wasBusy && next.reason === 'busy')) return { submitted: true, submitRetried: false };
        }
      }
      return { submitRetried: false, message: submitUnconfirmed };
    }
    this.refuseIfInputFailed();
    this.refuseIfEnded();
    if (draftSeen === 'box' || draftSeen === 'folded' || remaining !== true || this.agent === 'codex') {
      return { submitRetried: false, message: 'Submit key sent; the input box still shows the draft.' };
    }
    // A prompt or changed composer can appear while the first Enter settles.
    if (this.writeQueueVersion !== queuedWriteVersion || this.submitPaneChanged() || this.questionOpen({ expectedDraft: body }) ||
      !this.typedDraftVisible(body, placeholdersBefore) || (launcherSubmit && !this.launcherBoxFocused())) {
      return { submitRetried: false,
        message: 'Submit key sent; the composer changed before a retry.' };
    }
    const retryPanelHold = this.panelHoldReason(body, true);
    if (retryPanelHold) {
      return { submitRetried: false, message: retryPanelHold };
    }
    this.submitGuard?.signal.throwIfAborted();
    this.writePty(key, undefined, receipt, () => onInputAccepted?.(key.length));
    this.reportInputRevision++;
    const retryRepainted = await this.waitForSubmitRepaint(settleMs);
    if (this.writeQueueVersion !== queuedWriteVersion) {
      return { submitRetried: true,
        message: 'Submit key retried; later input arrived before confirmation.' };
    }
    if (!retryRepainted) return { submitRetried: true, message: 'Submit key retried; the composer repaint timed out.' };
    if (this.typedDraftVisible(body, placeholdersBefore)) {
      return { submitted: false, submitRetried: true,
        message: 'The typed text is still in the composer after one submit retry.' };
    }
    const verdict = this.pendingComposerVerdict();
    return { ...((verdict.ready || (!verdict.ready && verdict.reason === 'busy') ||
      this.typedLineInTranscript(body, beforeSubmitScreen)) ? { submitted: true } : {}), submitRetried: true,
      message: 'Submit key retried once after the typed text remained in the composer.' };
  }

  /** Carry proof across the attempt's writes and recognised terminal replies. */
  private writePty(data: string | Buffer, mail?: MailAttempt, submit?: SubmitReceipt, onAccepted?: () => void): void {
    // Plain keys and text can reach the PTY without a composer check.
    if (this.closingOutput) this.refuseIfEnded();
    // A throw from write leaves delivery unknown. A normal return accepts the
    // whole chunk, even if the request was cancelled inside the call.
    if (submit) submit.queueVersion = this.writeQueueVersion;
    if (this.conptyInput && typeof data === 'string') this.conptyInput.write(data);
    else this.pty.write(data);
    if (submit) submit.acceptedKeys++;
    onAccepted?.();
    if (data.length === 0) return;
    const previous = this.ptyWriteRevision++;
    if (mail?.ptyWriteRevision === previous) mail.ptyWriteRevision = this.ptyWriteRevision;
    this.mailReminder.noteInput();
  }

  private async writeData(data: string, onAccepted?: (data: string) => void, mail?: MailAttempt, verbatim = false,
    literalBody?: string, panelTyping: 'none' | 'editor' | 'anywhere' = 'none', automaticSubmit = false,
    questionText?: string, queuedOutputDeadline = performance.now() + TYPED_SUBMIT_WAIT_MS,
    beforeBody?: (bracketed: boolean) => void, submit?: SubmitReceipt): Promise<void> {
    this.submitGuard?.signal.throwIfAborted();
    const claude = !verbatim && this.agent === 'claude' && data.length > 0;
    let offset = 0;
    let candidate: TypedDraft | undefined;
    const beforeChunk = async (chunk: string, bytes = chunk) => {
      if (questionText !== undefined && this.renderer.hasPendingWrites) {
        await this.flushQueuedOutputBefore(queuedOutputDeadline);
      }
      // Plain keys and text are valid in every panel, even during a repaint.
      if (claude && panelTyping === 'anywhere') this.refuseIfEnded();
      else if (claude || (automaticSubmit && this.renderer.hasPendingWrites)) {
        if (questionText !== undefined && !automaticSubmit) await this.flushQueuedOutputBefore(queuedOutputDeadline);
        else {
          const revision = await this.flushOutputBefore(performance.now() + TYPED_SUBMIT_WAIT_MS);
          if (revision !== this.outputVersion || this.renderer.hasPendingWrites) throw new AutomaticInputHeld('line-not-seen');
        }
        const hold = this.panelHoldReason();
        if (hold && (panelTyping === 'none' || /[\r\n]/u.test(data) ||
          panelTyping === 'editor' && !this.agentModule?.nudge?.inputProof?.(this.nudgeView()).span))
          throw new AutomaticInputHeld(hold);
        if (claude && /^[\r\n]/u.test(chunk) && dimSuggestion(this.nudgeView())) throw new AutomaticInputHeld('line-not-seen');
      }
      if (questionText !== undefined && !this.questionAllowsText(questionText, undefined, offset === 0)) {
        throw new AutomaticInputHeld('prompt-showing');
      }
      // No promise boundary separates the final screen check from the PTY.
      if (chunk && this.scheduleDraft !== null) this.pendingQuietSince = this.pendingClock();
      if (offset === 0) beforeBody?.(bytes !== chunk);
      // Only the typing route supplies questionText. Check the last complete
      // frame before the first byte, then require the whole write to succeed.
      if (!offset && questionText !== undefined && data.length && data !== '\r' && data !== '\n') {
        candidate = this.beforeTypedBody(data, bytes !== chunk);
        this.clearTypedDraftReport();
      }
      // A plain text request can carry its appended Enter in the final chunk.
      if (submit && offset + chunk.length === data.length) {
        this.writePty(bytes, mail, submit, () => onAccepted?.(chunk));
      } else {
        this.writePty(bytes, mail);
        onAccepted?.(chunk);
      }
      if (candidate && offset + chunk.length === data.length && !this.submitGuard?.signal.aborted &&
          !this.queuedHumanInputFrames && !this.exited && !this.isKilled) {
        this.typedDraft = candidate;
        // The PTY can echo before write returns, particularly on the final chunk.
        if (this.renderer.hasPendingWrites) void this.renderer.flush().then(() => this.checkTypedDraft());
      }
    };
    // The viewer's terminal has already encoded its paste, including any bracket markers.
    if ((data.length <= WRITE_CHUNK_CHARS && !(literalBody && this.bracketedPaste && /[\r\n]/u.test(data))) ||
      (verbatim && this.bracketedPaste)) {
      this.lastWriteWrapped = false;
      await beforeChunk(data);
      return;
    }

    // Bracketed paste: ONE write, no chunking, exactly as a terminal delivers a
    // clipboard drop. The submitting newline (if the caller appended one) is
    // deliberately left OUTSIDE the markers. Inside, a TUI treats it as
    // literal text in the pasted block and the prompt is composed but never
    // sent, which looks identical to input being ignored.
    if (this.bracketedPaste) {
      // A guarded input box has already separated the submit key. Line endings
      // left in its body belong inside the paste, including a final CRLF.
      const newlineAt = literalBody?.length ?? data.search(/[\r\n]+$/);
      const body = newlineAt === -1 ? data : data.slice(0, newlineAt);
      const trailer = newlineAt === -1 ? '' : data.slice(newlineAt);
      this.lastWriteWrapped = true;
      return beforeChunk(data, `${PASTE_START}${body}${PASTE_END}${trailer}`);
    }
    this.lastWriteWrapped = false;

    this.conptyReplies?.setChunking(true);
    try {
      while (offset < data.length) {
        // The pipe can fail while a chunk is in flight.
        this.refuseIfInputFailed();
        let end = Math.min(offset + WRITE_CHUNK_CHARS, data.length);

        // Never split a surrogate pair: half of an astral character is not a
        // character, and the two halves arriving in separate writes decode to
        // replacement characters rather than the emoji the caller sent.
        if (end < data.length) {
          const code = data.charCodeAt(end - 1);
          if (code >= 0xd800 && code <= 0xdbff) end -= 1;
          // The bundled console distinguishes CRLF in text from two separate keys.
          if (this.conptyInput && code === 13 && data[end] === '\n') end -= 1;
        }

        await beforeChunk(data.slice(offset, end));
        offset = end;
        if (offset < data.length) {
          await this.pauseSubmit(WRITE_CHUNK_DELAY_MS);
          this.submitGuard?.signal.throwIfAborted();
        }
      }
    } finally { this.conptyReplies?.setChunking(false); }
  }

  /** Input written after the input pipe has failed would be lost: refuse it. */
  private refuseIfInputFailed(): void {
    if (this.inputFailure !== null) throw new SessionInputFailedError(this.id, this.inputFailure);
  }

  private refuseIfEnded(): void {
    // On Windows the program can end before its exit event; an agent session never gets input after it.
    if (this.exitedFlag || this.closingOutput || this.isKilled || (this.agentModule?.nudge !== undefined && this.programEnded)) {
      const code = this.exitedFlag ? this.exitCodeValue : recordedExitCode(this.pty) ?? null;
      throw new SessionProgramEndedError(this.id, code, 'input');
    }
  }

  /**
   * Resize the PTY.
   *
   * Every caller arrives here, a viewport whose window changed shape and an
   * agent asking for a specific grid alike, because the resize itself is the
   * same act either way. What differs is only whether the caller also means to stop
   * anyone else changing it, and that is said explicitly with `hold` rather
   * than inferred from who is calling. Omitting `hold` leaves the current
   * setting alone, so a viewport following a window cannot quietly release a
   * hold that a scripted run is relying on.
   *
   * Throws `SessionProgramEndedError` once node-pty has seen the program end,
   * where it records that (`recordedExitCode`): there is no terminal left to
   * resize, and node-pty itself throws for that on a Windows terminal that has
   * drawn.
   * On Windows a resize asked for before the terminal's first output is held
   * by node-pty and run later; one that finds the program ended by then is
   * dropped (`windowsPtyStart.ts`).
   */
  resize(cols: number, rows: number, options: { hold?: boolean; onApplied?: () => void; temporarySignal?: AbortSignal;
    shouldApply?: () => boolean; skipIfSame?: boolean } = {}): void | Promise<void> {
    const apply = (): void => {
      if (options.shouldApply?.() === false) return;
      if (!options.skipIfSame || cols !== this.renderer.cols || rows !== this.renderer.rows)
        this.resizeNow(cols, rows, options);
      options.onApplied?.();
    };
    if (this.agentModule?.input?.resizeBehindSubmit === true && this.submissionsQueued > 0) {
      const queued = this.writeChain.then(apply);
      this.writeChain = queued.then(() => undefined, () => undefined);
      return queued;
    }
    apply();
  }

  /** Decide and apply a geometry act together at its place in the submit queue. */
  resizeIfCurrent(cols: number, rows: number, shouldApply: () => boolean,
    onApplied: (changed: boolean) => void, skipIfSame = false): boolean | Promise<boolean> {
    const apply = (): boolean => {
      if (!shouldApply()) return false;
      const changed = cols !== this.renderer.cols || rows !== this.renderer.rows;
      if (changed || !skipIfSame) this.resizeNow(cols, rows, {});
      onApplied(changed);
      return true;
    };
    if (this.agentModule?.input?.resizeBehindSubmit === true && this.submissionsQueued > 0) {
      const queued = this.writeChain.then(apply);
      this.writeChain = queued.then(() => undefined, () => undefined);
      return queued;
    }
    return apply();
  }

  private resizeNow(cols: number, rows: number, options: { hold?: boolean; temporarySignal?: AbortSignal }): void {
    if (this.exitedFlag || this.closingOutput || this.isKilled) throw new SessionProgramEndedError(this.id, this.exitCodeValue);
    if (options.temporarySignal?.aborted) throw new Error('Temporary resize was cancelled.');
    if (options.temporarySignal !== undefined && this.platform === 'win32' && !temporaryResizeReady(this.pty)) {
      throw new TemporaryResizeNotReadyError();
    }
    const ended = recordedExitCode(this.pty);
    if (ended !== undefined) throw new SessionProgramEndedError(this.id, ended);
    const oldCols = this.renderer.cols;
    const oldRows = this.renderer.rows;
    this.panelHoldReason();
    this.pty.resize(cols, rows);
    if (this.scheduleDraft !== null) this.pendingQuietSince = this.pendingClock();
    this.screenRevision++;
    this.ownerCheck?.abort('resize');
    this.stallPtyCols = this.pty.cols; this.stallPtyRows = this.pty.rows;
    this.noteStallResize(cols !== this.renderer.cols || rows !== this.renderer.rows);
    this.renderer.resize(cols, rows);
    if (this.mailReminder.watching) this.mailReminder.repaint();
    this.logger.debug('session resized', { id: this.id, oldCols, oldRows, cols, rows });
    // Unsettled candidates rebase on local reflow. Established notices keep
    // their validated baselines until the bounded native redraw finishes.
    if (this.agentModule?.stalls !== undefined && this.stallState === undefined) {
      this.stallContent = this.stallScreen.content(this.renderer.plainViewport(), this.agentModule.stalls);
      this.stallTranscript = this.readStallTranscript();
      this.scheduleStall();
    }
    if (options.hold !== undefined) this.geometryHeldFlag = options.hold;
  }

  private acceptReportInput(key?: string): void {
    const before = this.reportInputRevision++;
    // Xterm sends CSI or SS3 arrows according to the application's cursor mode.
    if (key?.length === 3 && key[0] === '\x1b' && (key[1] === '[' || key[1] === 'O') && 'ABCD'.includes(key[2]!)) {
      this.navigationInput = { from: this.navigationInput?.to === before ? this.navigationInput.from : before,
        to: this.reportInputRevision };
    }
    if (key && key === this.agentModule?.permissionViewKey) {
      this.viewInput = { from: this.viewInput?.to === before ? this.viewInput.from : before, to: this.reportInputRevision };
    }
  }

  /** Whether every accepted input between the two observations was the module's standalone view key. */
  onlyReportViewInput(before: number, after: number): boolean {
    return !!this.viewInput && before >= this.viewInput.from && after <= this.viewInput.to && before < after;
  }

  onlyReportNavigation(before: number, after: number): boolean {
    return !!this.navigationInput && before >= this.navigationInput.from && after <= this.navigationInput.to && before < after;
  }

  answerablePrompt(screen: string, now = Date.now(), visibleStyles?: readonly StyledLine[], observe = true,
    frame?: PromptFrame): ReturnType<typeof detectPrompt> {
    if (this.stallState?.reason === 'server-lost') return null;
    const styled = frame ? frame.styles : visibleStyles ?? (this.agentModule?.createPromptSettler !== undefined
      ? this.renderer.styledLines().lines : this.renderer.promptStyles(screen.split('\n')));
    const prompt = this.promptReader(screen, now, styled, frame?.height ?? this.renderer.rows, observe,
      () => frame?.cells ?? this.renderer.promptRows(), frame?.width ?? this.renderer.cols);
    if (observe && (prompt?.signature ?? null) !== this.observedPromptSignature) {
      this.observedPromptSignature = prompt?.signature ?? null;
      this.promptObservationRevision++;
    }
    return prompt;
  }

  // ----------------------------------------------------------------- output
  /** Live raw-stream subscription (viewer mirroring). Returns unsubscribe. */
  onData(listener: (data: string) => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onExit(listener: (exitCode: number | null) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  /** Notify the daemon when the readiness condition settles. */
  onReady(listener: () => void): () => void {
    this.readyListeners.add(listener);
    return () => this.readyListeners.delete(listener);
  }

  onStall(listener: (state: StallState | undefined) => void): () => void {
    this.stallListeners.add(listener);
    return () => this.stallListeners.delete(listener);
  }

  observeResumeId(...candidates: unknown[]): void {
    if (!this.launchProfile || !this.agentModule?.resumeIdMarkers) return;
    const own = candidates.find((id): id is string => validResumeId(id) && !this.inheritedResumeIds.includes(id));
    if (own !== undefined) this.observedResumeId = own;
  }

  /** Claude's validated live session file takes precedence over environment markers. */
  observeClaudeFileResumeId(id: unknown): boolean {
    if (this.agent !== 'claude' || !this.launchProfile || !validResumeId(id)) return false;
    this.observedFileResumeId = id;
    return true;
  }

  get resumeId(): string | null {
    return this.observedFileResumeId ?? this.observedResumeId ?? this.launchProfile?.resumeId ?? null;
  }

  stallAgeMs(): number { return this.stallTracker.ageMs(); }

  getStalled(): StallState | undefined { return this.stallState; }

  private noteStallResize(changed: boolean): void {
    if (this.stallState === undefined || (this.stallResizeUntil !== 0 && !changed)) return;
    this.stallResizeUntil = Date.now() + 1000;
    this.clearStallTimer();
    this.queueStallCheck(() => this.refreshStall(), 1000);
  }

  /** Let PTY delivery finish before comparing a rendered batch. */
  private deferStall(): void {
    if (this.stallScheduled !== null) return;
    this.stallScheduled = new Promise(resolve => {
      setImmediate(() => {
        this.stallScheduled = null;
        try { this.scheduleStall(); }
        catch { this.publishStall(undefined); this.logger.warn('stall reading failed', { id: this.id }); }
        finally { resolve(); }
      });
    });
  }

  private clearStallTimer(): void {
    if (this.stallTimer !== null) clearTimeout(this.stallTimer);
    this.stallTimer = null;
  }

  /** Let ready I/O run before a due validation, retaining cancellation. */
  private queueStallCheck(check: () => void, delay: number): void {
    const timer = setTimeout(() => {
      setImmediate(() => {
        // Input, exit or a restored frame may have cancelled this deadline
        // after it became due but before the queued validation can run.
        if (this.stallTimer === timer) check();
      });
    }, delay);
    this.stallTimer = timer;
    timer.unref();
  }

  private publishStall(state: StallState | undefined): void {
    if (state) this.clearTypedDraftReport();
    if (state === undefined) this.stallResizeUntil = 0;
    if (this.stallState === state) return;
    this.stallState = state;
    for (const listener of this.stallListeners) listener(state);
  }

  private readStallTranscript(): string {
    const signature = signatureForSession(this) ?? undefined;
    return stallTranscriptContent(this.renderer.framedViewport([...new Set(this.agentModule!.stalls!.flatMap(shape => shape.frameColumns))]),
      this.agentModule!.stalls!, signature);
  }

  /** Both output tasks and due timers must compare before rebasing. */
  private compareStallTranscript(transcript = this.readStallTranscript()): void {
    if (transcript !== '' && transcript !== this.stallTranscript && transcript !== this.stallValidatedTranscript) {
      this.stallTracker.invalidate();
      this.publishStall(undefined);
      this.stallValidationPending = false;
      this.clearStallTimer();
    }
    this.stallTranscript = transcript;
  }

  refreshReadingRules(): void {
    if (this.agentModule?.stalls && !this.exitedFlag && !this.isKilled) this.refreshStall(true);
  }

  private scheduleStall(): void {
    if (this.exitedFlag || this.isKilled) return;
    // Framing anchors, marker ink, footer and transcript ownership can all
    // disappear during a resize. Retain the validated comparison baselines
    // until the fixed deadline, including if an early complete frame returns.
    if (this.stallState !== undefined && this.stallResizeUntil !== 0) return;
    if (!this.stallTracker.tracking) {
      // Coalesce discovery screening too. An ordinary repaint must neither
      // rebuild viewport rows per chunk nor enter validation without ink.
      if (this.stallTimer === null) {
        this.queueStallCheck(() => {
          this.clearStallTimer();
          this.stallNextCheck = Date.now() + 250;
          if (this.hasStallInk(this.renderer.plainViewport())) this.refreshStall();
          // Absence also releases input suppression for a later occurrence.
          else {
            this.stallTracker.observe(null);
            this.stallInk?.checkAbsent();
          }
        }, Math.max(0, this.stallNextCheck - Date.now()));
      }
      return;
    }
    // Physical row changes can be composer presentation. Retain the candidate
    // and clock until coalesced validation compares its canonical identity.
    // Only new transcript text (including busy markers and prompts) clears at
    // once; known cosmetic repaints need no full validation.
    if (this.stallTracker.tracking) {
      const plain = this.renderer.plainViewport();
      const content = this.stallScreen.content(plain, this.agentModule!.stalls!);
      if (content === this.stallContent || content === this.stallValidatedContent) {
        // A native terminal can redraw its pre-resize text after xterm has
        // reflowed padded rows and clipped the viewport. Both are layout.
        this.stallContent = content;
        if (content === this.stallValidatedContent && this.stallState !== undefined) {
          // The invalidating frame has been restored. A pending presentation
          // check is obsolete; a settling candidate still needs its timer.
          this.stallValidationPending = false;
          this.clearStallTimer();
          this.stallTranscript = this.stallValidatedTranscript;
        }
        return;
      }
      // A live dialog can replace only rows inside the old error block. Its
      // text is then omitted from the transcript comparison, even when the
      // user-turn boundary has scrolled out of the viewport.
      if (this.stallState !== undefined && this.stallState.reason !== 'server-lost' &&
        detectPrompt(plain.join('\n'), this.agent) !== null) {
        this.stallTracker.invalidate();
        this.publishStall(undefined);
        this.stallValidationPending = false;
        this.clearStallTimer();
        return;
      }
      this.stallContent = content;
      // A visible turn boundary makes changed transcript text an immediate
      // end. A clipped repaint can expose different panel rows while retaining
      // the same refusal block; leave that case to bounded styled validation.
      const signature = signatureForSession(this);
      const framed = this.renderer.framedViewport([...new Set(this.agentModule!.stalls!.flatMap(shape => shape.frameColumns))]);
      const transcript = stallTranscriptContent(framed, this.agentModule!.stalls!, signature ?? undefined);
      const baseline = this.stallValidatedTranscript;
      const completeTurn = signature !== null && stallTurnVisible(framed, this.agentModule!.stalls!, signature);
      if (completeTurn || (baseline !== undefined && baseline !== '' && transcript.startsWith(`${baseline}\n`))) {
        this.compareStallTranscript(transcript);
      } else if (transcript === this.stallTranscript || transcript === baseline) {
        this.stallTranscript = transcript;
      }
    }
    if (this.stallTimer !== null) return;
    this.queueStallCheck(() => this.refreshStall(), Math.max(0, this.stallNextCheck - Date.now()));
  }

  private hasStallInk(plain: readonly string[]): boolean {
    return this.agentModule!.stalls!.some(shape => this.renderer.hasForeground(
      plain.flatMap((line, row) => (typeof shape.marker.text === 'string' ? line.trimEnd() === shape.marker.text :
        shape.marker.text.test(line.trimEnd())) ? [row] : []), shape.marker.fg));
  }

  private refreshStall(rulesChanged = false): void {
    this.clearStallTimer();
    if (this.exitedFlag || this.isKilled) return;
    const resized = this.stallState !== undefined && this.stallResizeUntil !== 0;
    if (this.stallState !== undefined && this.stallResizeUntil !== 0) {
      const remaining = this.stallResizeUntil - Date.now();
      if (remaining > 0) {
        this.queueStallCheck(() => this.refreshStall(rulesChanged), remaining);
        return;
      }
    }
    this.stallNextCheck = Date.now() + 250;
    const signature = signatureForSession(this);
    if (signature === null) {
      this.stallTracker.observe(null);
      this.publishStall(undefined);
      return;
    }
    const plain = this.renderer.plainViewport();
    const content = this.stallScreen.content(plain, this.agentModule!.stalls!);
    if (!rulesChanged && !resized && this.stallState !== undefined && content === this.stallValidatedContent) {
      // A due validation can beat the deferred output task to a restored
      // frame. Cancel here too, before materialising its styled context.
      this.stallContent = content;
      this.stallTranscript = this.stallValidatedTranscript;
      this.stallValidationPending = false;
      return;
    }
    const ink = this.hasStallInk(plain) && possibleStall(plain, signature);
    let candidate = null;
    if (ink) {
      const { lines, firstVisible } = this.renderer.styledLines({ above: 128, extendWrapped: false });
      candidate = validateStall(lines, signature, false, firstVisible);
      if (candidate !== null && (!('reason' in candidate) || candidate.reason !== 'server-lost') &&
        detectPrompt(plain.join('\n'), this.agent) !== null) candidate = null;
    }
    // A narrow redraw can clip the user turn and expose only a tail of the
    // earlier transcript. The same styled block then owns that visible tail.
    // A new paragraph cannot pass this comparison, and missing ink or a
    // changed block still goes through bounded invalidation below.
    const sameClippedBlock = candidate !== null && 'inconclusive' in candidate &&
      this.stallTracker.matchesBlock(candidate);
    const currentTranscript = this.stallTracker.matchesBlock(candidate) && resized
      ? this.readStallTranscript() : undefined;
    const normaliseTranscript = (value: string) => value.replace(/\s+/gu, ' ').trim();
    const visibleTail = currentTranscript !== undefined && currentTranscript !== '' &&
      this.stallValidatedTranscript !== undefined && normaliseTranscript(this.stallValidatedTranscript)
        .endsWith(normaliseTranscript(currentTranscript));
    if (this.stallTracker.tracking && content !== this.stallContent && content !== this.stallValidatedContent &&
      !sameClippedBlock && !visibleTail) this.compareStallTranscript();
    this.stallContent = content;
    if (candidate !== null) {
      this.stallTranscript = this.readStallTranscript();
      // Keep the complete-context baselines across an inconclusive read: a
      // native redraw on growth can restore that viewport after clipped reflow.
      if (!('inconclusive' in candidate) && (this.stallState === undefined || this.stallTracker.matchesBlock(candidate)) &&
        !(resized && visibleTail)) {
        this.stallValidatedContent = this.stallContent;
        this.stallValidatedTranscript = this.stallTranscript;
      }
    }
    // A partial redraw may temporarily lose the block or composer. Confirm
    // invalidation at the next bounded check; output cannot postpone it.
    if (!rulesChanged && this.stallState !== undefined && !this.stallTracker.matchesBlock(candidate) && !this.stallValidationPending) {
      this.stallValidationPending = true;
      this.queueStallCheck(() => this.refreshStall(), 250);
      return;
    }
    this.stallValidationPending = false;
    this.stallResizeUntil = 0;
    this.publishStall(this.stallTracker.observe(candidate));
    if (!this.stallTracker.tracking) this.stallInk?.checkAbsent();
    const remaining = this.stallTracker.remaining();
    if (remaining !== null) {
      this.queueStallCheck(() => this.refreshStall(), remaining);
    }
  }

  /**
   * The rendered terminal as bytes that rebuild it in a fresh terminal of the
   * same size (design §5): what a viewer receives on connect and after every
   * grid change, in place of any slice of the raw stream. A slice starts
   * mid-frame, and a program that only repaints what changed never puts the
   * rest of its frame back. Every agent CLI repaints that way once its chrome
   * is up, and on Windows every program does as ConPTY relays it. Resolves
   * once every byte received before the call has been parsed, and includes
   * nothing received after it.
   */
  async viewerState(options: SerializeOptions = {}): Promise<string> {
    // Capture cursor visibility at the same output boundary as the renderer.
    const hidden = this.cursorHidden;
    const state = await this.renderer.serialize(options);
    return hidden ? state + CURSOR_HIDE : state;
  }

  /** The filter's styled rows and the viewer replay from one rendered frame. */
  async captureViewerScreen(above: number, scrollback: number): Promise<{
    view: { lines: StyledLine[]; firstVisible: number };
    state: string;
    cols: number;
    rows: number;
  }> {
    const hidden = this.cursorHidden;
    const captured = await this.renderer.capture({ above, scrollback });
    return { ...captured, state: captured.state + (hidden ? CURSOR_HIDE : '') };
  }

  async snapshot(includePromptFrame = false): Promise<ScreenSnapshot & { promptFrame?: PromptFrame }> {
    await this.renderer.flush();
    await this.stallScheduled;
    return this.currentSnapshot(includePromptFrame);
  }

  /** Capture the rendered grid synchronously, including its generation for the prompt scanner. */
  currentSnapshot(includePromptFrame = false): ScreenSnapshot & { promptFrame?: PromptFrame } {
    const inputRevision = this.reportInputRevision;
    const resizeRevision = this.reportResizeRevision;
    const rendered = this.renderer.snapshot();
    // Every look at the screen is evidence for the stale-prompt guard. A
    // snapshot that finds no prompt, or a different one, is what lets a later
    // prompt with identical text count as new rather than as the one just
    // answered, and that includes the ones the daemon's stall scan and verify
    // take.
    const styled = this.renderer.promptStyles(rendered.lines);
    this.stalePrompts.observe(this.stallState?.reason === 'server-lost' ? null :
      detectPrompt(rendered.screen, this.agent, rendered.rows, styled, true, () => rendered.promptRows, rendered.cols)?.signature ?? null);
    return {
      id: this.id,
      label: this.label,
      cols: rendered.cols,
      rows: rendered.rows,
      cursor: rendered.cursor,
      exited: this.exitedFlag,
      ...this.exitDetails,
      screen: rendered.screen,
      ...(includePromptFrame ? { promptFrame: {
        inputRevision, resizeRevision, cells: rendered.promptRows, width: rendered.cols, height: rendered.rows,
        styles: styled ?? (this.agentModule?.createPromptSettler ? this.renderer.styledLines().lines : undefined),
      } } : {}),
    };
  }

  /** Last N lines including scrollback (design §3). */
  async lastLines(count: number): Promise<string[]> {
    await this.renderer.flush();
    return this.renderer.lastLines(count);
  }

  /** Current viewport lines (for `terminal_find`). */
  async viewportLines(): Promise<string[]> {
    await this.renderer.flush();
    await this.stallScheduled;
    return this.renderer.snapshot().lines;
  }

  /**
   * The viewport with `above` lines of scrollback over it, as drawn
   * (`reasoning.ts`). `firstVisible` is where the viewport begins.
   */
  async styledScreen(above = 0): Promise<{ lines: StyledLine[]; firstVisible: number }> {
    await this.renderer.flush();
    return this.renderer.styledLines({ above });
  }

  /** Current rendered rows for a waiter evaluation, which already reads synchronously. */
  styledScreenNow(above = 0): { lines: StyledLine[]; firstVisible: number } {
    return this.renderer.styledLines({ above });
  }

  /**
   * The last `count` lines, scrollback included, as drawn, with up to
   * `context` more lines over them; `firstVisible` is where the `count` begin.
   */
  async styledTail(count: number, context = 0): Promise<{ lines: StyledLine[]; firstVisible: number }> {
    await this.renderer.flush();
    const { lines } = this.renderer.styledLines({ last: count + context });
    return { lines, firstVisible: Math.max(0, lines.length - count) };
  }

  waitFor(condition: WaitCondition, options?: WaitOptions & WaiterInternals): Promise<WaitResult> {
    return waitFor(this, condition, options);
  }

  waitUntilReady(timeout?: number, signal?: AbortSignal): Promise<StartReadyResult> {
    return waitUntilReady(this, timeout, signal);
  }

  /** A question at start completion invalidates an earlier opted-in match. */
  deferReadiness(): void {
    if (this.startupReadiness === undefined || this.readyReasonValue !== 'condition-met') return;
    this.readyFlag = false;
    this.readyReasonValue = 'pending';
    for (const listener of this.readyListeners) listener();
    this.trackStartupReadiness();
  }

  private trackStartupReadiness(): void {
    if (this.startupReadiness === undefined) return;
    // Restart after a question without extending the session's tracking budget.
    void trackReadiness(this, this.startupReadiness, true, this.createdAt.getTime() + MAX_WAIT_TIMEOUT_MS, () => this.nudgeView())
      .then(matched => this.recordReadiness(matched, matched ? 'condition-met' : this.exited ? 'exited' : 'timeout'));
  }

  private recordReadiness(matched: boolean, reason: string): void {
    this.readyFlag = matched;
    this.readyReasonValue = matched ? 'condition-met' : 'never-held';
    if (matched) this.logger.info('session ready', { id: this.id, reason });
    else this.logger.warn('session readiness condition never held', { id: this.id, reason });
    for (const listener of this.readyListeners) listener();
  }

  summary(): SessionSummary {
    const ready = this.ready;
    return {
      id: this.id,
      label: this.label,
      role: this.role,
      purpose: this.purpose,
      startedBy: this.startedBy,
      ...(this.parent === undefined ? {} : { parent: this.parent, parentKind: this.parentKind }),
      parentRevision: this.parentRevision,
      parentStatus: this.parent === undefined ? 'unparented' : 'parented',
      ...(this.starter === undefined ? {} : { starter: this.starter }),
      ...(this.launchOrigin === undefined ? {} : { launchOrigin: this.launchOrigin }),
      agent: this.agent,
      command: this.command,
      args: this.args,
      cwd: this.cwd,
      cols: this.cols,
      rows: this.rows,
      ready,
      ...(this.stallState === undefined ? {} : { stalled: this.stallState }),
      ...(this.deliveryAbort === undefined ? {} : { deliveryAbort: this.deliveryAbort }),
      readyReason: this.readyReason,
      geometryHeld: this.geometryHeldFlag,
      exited: this.exitedFlag,
      ...this.exitDetails,
      watchers: this.watchers,
      createdAt: this.createdAt.toISOString(),
    };
  }

  /**
   * Kill the whole process tree (design §3.1). Commands are shell-wrapped, so
   * killing only the direct child (`cmd.exe`) strands the real application,
   * and orphaned agent CLIs keep running and keep spending paid API tokens.
   *
   * Windows: `taskkill /T /F` walks and kills the tree, then `pty.kill()` runs.
   * node-pty's kill ends no process of its own
   * (`listNothingToKill` in `windowsPtyStart.ts`), and it closes the
   * pseudoconsole, which sends CTRL_CLOSE_EVENT to the processes on the
   * console, only while node-pty still holds the terminal: while the program
   * runs. Once the program exits, its native PTY baton is gone. Closing
   * this terminal's input writer signals EOF to its console host. A later
   * CIM query checks for a remaining host near the spawn time.
   *
   * POSIX: the PTY child is the session leader of its own process group, so
   * signalling the negated pid takes the group down.
   *
   * The OS tree kill runs only while the root is still alive. A session whose
   * program exited on its own is reaped fifteen minutes later, and by then the
   * process group id may have been recycled, so an unconditional `kill(-pid)`
   * could take down something unrelated; on Windows `taskkill` cannot walk a
   * tree from a dead root either. So a grandchild that outlived its parent is
   * left alone rather than guessed at, a residual risk stated in
   * `docs/reference/security-model.md`. Every Windows walk has a narrow
   * race between node-pty closing the process handle and recording the
   * exit code, as well as during taskkill's enumeration.
   */
  kill(): Promise<void> {
    this.killPromise ??= this.killOnce();
    return this.killPromise;
  }

  /** True from the moment a kill begins, including while it waits for a pid. */
  get isKilled(): boolean {
    return this.killPromise !== null;
  }

  private async killOnce(): Promise<void> {
    this.ownerCheck?.abort('ended');
    this.clearTypedDraftReport();
    this.conptyReplies?.stop();
    this.processNames?.release();
    this.expireMail('session-ended');
    this.clearStallTimer();
    this.publishStall(undefined);
    // node-pty creates a Windows terminal's program only once its output
    // worker has connected, a few tens of milliseconds after the spawn
    // returns, and reports pid 0 until then; a start whose connection fails
    // reports an exit instead. The wait keeps the tree kill below from
    // skipping a program that is about to exist (`programPid`).
    const pid = await this.programPid();
    if (this.closingOutput) await this.closingOutput;
    this.logger.info('session kill', { id: this.id, pid });
    const rootBefore = this.platform === 'linux' ? readLinuxProcessIdentity(pid) : null;
    // Taken before the kill. The kill itself makes node-pty record the exit,
    // and that later record must not hide the result of a tree we did walk.
    const exitAlreadyRecorded = recordedExitCode(this.pty) !== undefined;

    if (this.endingProgram !== null) {
      // The session is already ending its program, after an exit with no code.
      await this.endingProgram;
    } else if (!this.programEnded) {
      await this.killTree(pid);
    }

    try {
      this.pty.kill();
    } catch {
      // Already dead: the outcome we wanted.
    }

    // Verify rather than assume. An orphaned agent CLI keeps running and keeps
    // spending paid API tokens, so the fact worth logging is "it died", not
    // "we sent a kill". The probe checks the root process and its tasks.
    // A full descendant walk needs recursive process queries that are far
    // slower than the kill itself (measured in minutes). The root dying is
    // what the caller actually contracted for.
    // Once the program has ended, Windows may have given the pid out again.
    // A pid of 0 means no program was ever created, and on Windows a liveness
    // probe of it answers as though something were there: nothing is probed
    // and no survivor is claimed for it.
    const originalTick = rootBefore?.startTick ?? null;
    let rootAfter = this.platform === 'linux' ? readLinuxProcessIdentity(pid) : null;
    const released = this.platform === 'win32' && this.programEnded;
    let alive = pid > 0 && !released && this.processAlive(pid, originalTick, rootAfter);
    const verificationStarted = performance.now();
    if (alive && this.platform === 'linux' && !exitAlreadyRecorded) {
      const deadline = performance.now() + ROOT_EXIT_VERIFY_MS;
      while (alive && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
        rootAfter = readLinuxProcessIdentity(pid);
        alive = this.processAlive(pid, originalTick, rootAfter);
      }
    }
    if (pid > 0 && !alive) {
      this.logger.info('session tree killed', { id: this.id, pid });
    } else if (pid > 0 && !exitAlreadyRecorded) {
      this.logger.error('session root SURVIVED the kill and may still be running', {
        id: this.id,
        pid,
        verificationMs: Math.round(performance.now() - verificationStarted),
        ...(this.platform === 'linux' ? { stateBefore: rootBefore?.state, stateAfter: rootAfter?.state,
          startTickBefore: rootBefore?.startTick, startTickAfter: rootAfter?.startTick } : {}),
      });
    }

    this.queueConsoleHost();
    await this.renderer.dispose();
  }

  /**
   * Close this session's input writer, then queue the independent
   * Windows host check. A failed start can await its own check.
   */
  private queueConsoleHost(): void {
    if (this.platform !== 'win32') return;
    const window = this.consoleHostWindow;
    if (window === null || this.consoleHostQueued) return;
    this.consoleHostQueued = true;
    const retryRelease = releaseWindowsPtyPipes(this.pty);
    let settle: (result: boolean | SlowConsoleHostQuery) => void = () => undefined;
    this.consoleHostSettlement = new Promise((resolve) => { settle = resolve; });
    this.endConsoleHost({
      id: this.id,
      window,
      log: consoleHostLogger(this.logger, window),
      retryRelease,
      onSettled: settle,
      onQuery: query => {
        // The terminal can publish its exit before our agent error listener runs.
        const cancelled = this.conptyStartCancelled;
        if (cancelled === undefined) return;
        observeSlowConsoleHostQuery(query, reason => {
          this.conptyStartCancelled = undefined;
          settle(cancelled ? reason : false);
        });
      },
    });
  }

  /** The failed start's own host result, including a list too slow for the caller to await. */
  whenConsoleHostSettled(): Promise<boolean | SlowConsoleHostQuery> {
    return this.consoleHostSettlement ?? Promise.resolve(false);
  }

  /**
   * The program's pid, waiting for node-pty's deferred program creation:
   * on Windows the pid is 0 from the spawn until the output worker has
   * connected and the program exists, and a start whose connection fails
   * reports an exit instead of a pid, which ends the wait. POSIX reports the
   * pid at the spawn, so nothing is waited for there.
   */
  private async programPid(): Promise<number> {
    // One full wait per session: once a wait has run out with no program, a
    // later caller (a kill after shutdown's pre-wait) must not spend its budget
    // waiting again. It still reads the pid, so a program created since is
    // walked; with none, the kill skips the tree and node-pty's own pending
    // connection is cancelled by the kill.
    if (this.programWaitExpired) return this.pty.pid;
    const deadline = Date.now() + this.pidWaitMs;
    while (this.pty.pid <= 0 && !this.exitedFlag && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (this.pty.pid <= 0 && !this.exitedFlag) this.programWaitExpired = true;
    return this.pty.pid;
  }

  /**
   * The program's pid once node-pty has created it, or null when the session
   * ended before any program existed: a start whose ConPTY output worker
   * never connected, or one Windows refused the program of. The start
   * contract waits here: a session is reported as started only once its
   * program exists, as node-pty 1.1.0's synchronous spawn guaranteed.
   */
  async startedProgramPid(): Promise<number | null> {
    const pid = await this.programPid();
    return pid > 0 ? pid : null;
  }

  /** Only the pinned node-pty timeout, before a program exists, can be retried. */
  get conptyConnectionTimedOut(): boolean {
    return this.platform === 'win32' && this.exitedFlag && this.pty.pid <= 0 &&
      this.conptyStartError?.message === CONPTY_WORKER_TIMEOUT;
  }

  /**
   * What went wrong, for a start that ended before any program existed
   * (`startedProgramPid` returned null): node-pty 1.1.0's own words for a
   * program Windows would not create, with Windows' code; for the connection
   * bound, which 1.1.0 did not have, what actually ran out.
   */
  startFailure(): string {
    const code = this.exitCodeValue;
    if (code !== null && code > 0) return `Cannot create process, error code: ${String(code)}`;
    if (this.conptyStartError !== null && !this.conptyConnectionTimedOut) return this.conptyStartError.message;
    return 'the ConPTY output worker never connected, so node-pty never created the program';
  }

  /** End a program left running behind a failed output stream or renderer. */
  private async endProgram(): Promise<void> {
    const pid = this.pty.pid;
    if (this.platform === 'win32' && this.programEnded) return;
    if (!this.rendererFault) this.logger.warn('session output failed: ending its program', { id: this.id, pid });
    await this.killTree(pid);
  }

  /**
   * The OS tree kill of `kill()`, for a program that may still be running:
   * `taskkill /T /F` from a live root on Windows, the process group on POSIX.
   * Never rejects.
   */
  private async killTree(pid: number): Promise<void> {
    // A pid of 0 is a program node-pty has not created (its deferred
    // connection) or never created (a failed start): there is no tree, and on
    // Windows a liveness probe of pid 0 answers as though something were
    // there, so the checks below would not say no.
    if (pid <= 0) return;
    if (this.platform === 'win32') {
      // Recheck the original terminal before walking, even if the pid still exists.
      if (this.programEnded || !this.processAlive(pid)) return;
      const failure = await this.treeKiller([pid]);
      if (failure !== null) {
        // Three very different things land here, so report which
        // actually happened.
        //
        // `timedOut` means OUR timeout fired and taskkill was terminated
        // mid-walk. The tree may be half-killed, so this is the one
        // that genuinely warrants attention.
        //
        // A non-zero exit is NOT proof of failure. `taskkill /T` walks
        // a live tree, and descendants routinely die of their own
        // accord (or as a side effect of a parent dying) between
        // enumeration and the kill call; taskkill then reports "not
        // found" for those and exits 128 having successfully killed
        // everything else. Measured: exit 128 alongside 78 SUCCESS
        // lines on a Qoder tree.
        this.logger.warn(
          failure.timedOut
            ? 'tree kill timed out; the process tree may be partially killed'
            : 'taskkill exited non-zero (usually descendants that vanished mid-walk)',
          { id: this.id, pid, ...failure, timeoutMs: TREE_KILL_TIMEOUT_MS },
        );
      }
    } else {
      // SIGKILL outright, with no SIGTERM grace: design §3.1 chooses the
      // process-group kill precisely so that children which ignore SIGTERM
      // cannot survive, and a grace period would hand them the chance back.
      try {
        process.kill(-pid, 'SIGKILL');
      } catch (error) {
        this.logger.warn('process-group kill failed, falling back to pty.kill', {
          id: this.id,
          error: String(error),
        });
      }
    }
  }

  /**
   * Check the original root, including Linux thread count and pid reuse evidence.
   * Signal 0 is the fallback when process identity or thread count cannot be read.
   */
  private processAlive(pid: number, originalTick: string | null = null,
    linuxIdentity = this.platform === 'linux' ? readLinuxProcessIdentity(pid) : null,
    readThreads: (pid: number) => number | null = readLinuxThreadCount): boolean {
    // A changed start tick means the original root exited. A zombie leader
    // alone is insufficient: another thread in its group may still run.
    if (linuxIdentity !== null) {
      if (originalTick !== null && linuxIdentity.startTick !== originalTick) return false;
      if (linuxIdentity.state === 'Z' || linuxIdentity.state === 'X') {
        const threads = readThreads(pid);
        if (threads !== null) return threads > 1;
      }
    }
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      // EPERM means the process EXISTS but we are not allowed to signal it
      // (POSIX). Reporting that as "gone" would make this whole verification
      // dishonest in the one direction that matters: claiming a clean kill
      // over a survivor, which is the failure the probe exists to catch.
      // Only ESRCH ("no such process") is genuine evidence of death.
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  }
}
