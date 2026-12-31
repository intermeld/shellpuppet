/**
 * Shared domain types and defaults for ShellPuppet.
 *
 * Everything here is pure, with no I/O and no Node APIs. The design document
 * (`docs/architecture/design.md`) is the source of truth for the shapes below;
 * section references are given where a type encodes a specific decision.
 */

import type { DetectedPrompt } from './promptDetector.js';

export type { DetectedPrompt };

/** Maximum UTF-8 byte length of a daemon JSON request body. */
export const MAX_BODY_BYTES = 1_000_000;

/** Injected logging interface (design §2.4).
 *
 * `core/` and `client/` never write to stdout or stderr: a stray console line
 * corrupts the MCP stdio protocol. Adapters decide where log output goes: the CLI
 * wires this to the console, the MCP adapter to a file or stderr, the daemon to
 * its own log.
 */
export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/** A logger that discards everything: the safe default where none is injected. */
export const NULL_LOGGER: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

// ---------------------------------------------------------------------- sessions

export const START_PARENT_REFUSAL = 'A start from an agent needs a live parent session. Supply --parent SESSION or start from inside that session.';

/** Options accepted when starting a session (design §3, `terminal_start`). */
export interface SessionOptions {
  /** The real, pre-wrap command: e.g. `goose`, never `cmd.exe /c goose` (§4.3). */
  command: string;
  args?: string[];
  cwd?: string;
  /** The grid to START at. Not a freeze: see `hold`. */
  cols?: number;
  rows?: number;
  /**
   * Hold the grid against viewers (§5). Off by default, because the ordinary
   * case is a human watching in a browser whose window should fill. Turn it on
   * for a run whose output is compared against a known width, where a reflow
   * would invalidate the run and bars are the right answer.
   */
  hold?: boolean;
  label?: string;
  /** True when the label was requested explicitly rather than taken from the program or profile default. */
  labelExplicit?: boolean;
  /**
   * What this session is FOR, in a sentence, shown to the human watching it.
   * A label names the session; a purpose explains why it exists, and
   * when several viewer windows are open at once that is the difference
   * between picking the right one and guessing.
   */
  purpose?: string;
  /**
   * Which client started the session (the audit actor, e.g. `mcp:claude-code`).
   * Set by the daemon from the request's `x-shellpuppet-actor` header rather
   * than from the body, so it cannot be set independently of the audit trail.
   *
   * It is **self-declared, not authenticated**: a client may send whatever
   * actor it likes. This is provenance for a human reading a viewer window,
   * not an identity control, and the same-user model means there is no
   * boundary here to enforce.
   */
  startedBy?: string;
  /**
   * Which agent CLI the session runs, by signature name (`reasoning.ts`):
   * how `hideReasoning` and `terminal_result` read its screen. Needed when
   * the agent is reached through a shell, a wrapper or a launcher script;
   * without it the start command's own name chooses the signature.
   */
  agent?: string;
  /** Text that must appear on screen before the session reports `ready` (§3.1). */
  readyText?: string;
  /** Quiescence (ms of no output) that marks the session `ready` (§3.1). */
  readyQuiet?: number;
  /** Wait for readiness when starting an agent CLI to delegate work to. Off by default. */
  waitReady?: boolean;
  /** Start's readiness wait in ms, default 30,000, capped at 300,000. */
  readyTimeout?: number;
  /**
   * Shell-wrap the command daemon-side (`cmd.exe /c` on Windows). Defaults to
   * true on Windows because direct ConPTY spawns of single-file binaries hang
   * (§7). Applied AFTER policy evaluation: policy always sees the pre-wrap
   * command (§4.3).
   *
   * With `false`, a Windows command must resolve to an `.exe` or a `.com`.
   * A path whose file name contains `:` names an alternate data stream and
   * is refused. A command that contains a path separator and is not absolute
   * is resolved from the session's working directory, and that absolute path
   * is what is checked and started. A bare name is found on PATH. A
   * drive-relative command (`D:app.exe`, `D:dir\app.exe`) is not rewritten.
   */
  shell?: boolean;
  /**
   * Variables set in this session's environment on top of what `sessionEnv`
   * gives it, by name and value (§4.6). The MCP server or the CLI fills it
   * from its own environment, for the names the human allowed in `envNames`
   * or listed for the session's agent in `agents.passEnv`. The values are
   * spawn input only: the session never keeps them, and logs and the audit
   * trail record the names alone.
   */
  env?: Record<string, string>;
  /** The daemon records the authenticated starter separately from the supervisor. */
  starter?: string;
  launchOrigin?: 'agent' | 'dashboard' | 'unattributed';
  parentKind?: 'session' | 'claim';
  parent?: string;
  /** Set internally from a launch profile, never from a client request. */
  launchProfile?: ProfileOrigin;
  role?: 'chair' | 'delegate';
}

/** Keep a caller value a single literal shell word and disallow option prefixes. */
export function validResumeId(id: unknown): id is string {
  return typeof id === 'string' && id.length >= 1 && id.length <= 128 &&
    /^[A-Za-z0-9]/.test(id) && !/[^A-Za-z0-9-]/.test(id);
}

export interface ProfileOrigin {
  profile: string;
  folder: string;
  folderChoice: { folder?: string; rootIndex?: number; folderPath?: string };
  resumeId?: string;
}

/** An ended session with no code used to mean only a broken output stream.
 * Keep that wire representation for older clients and mark an unknown code. */
export interface SessionExit {
  exitCode: number | null;
  exitCodeUnknown?: true;
  fault?: string;
}

/** One session's public state, as returned by `terminal_list`. */
export interface SessionSummary extends SessionExit {
  /** An idle input box still holds text typed through the client. Only lists carry the age. */
  unsent?: true;
  unsentMs?: number;
  /** Sampled age of the visible text on live /sessions rows only. */
  unchangedMs?: number;
  /** Live messaging name, when the daemon has registered this session. */
  name?: string;
  id: string;
  label: string;
  role?: 'chair' | 'delegate';
  /** What the session is for; empty when the caller did not say. */
  purpose: string;
  /** The audit actor that started it, e.g. `mcp:claude-code`, `cli`. */
  startedBy: string;
  starter?: string;
  launchOrigin?: SessionOptions['launchOrigin'];
  parentKind?: 'session' | 'claim';
  parentRevision?: number;
  parentStatus?: 'parented' | 'unparented';
  parent?: string;
  /** The agent resolved at start, or generic for a shell or unknown program. */
  agent: string | null;
  command: string;
  args: string[];
  /** Absolute working directory passed to the PTY at start. */
  cwd: string;
  cols: number;
  rows: number;
  ready: boolean;
  /** A settled provider error at the end of an idle turn. */
  stalled?: StallState;
  /** A guarded delivery typed into the composer but could not send Enter. */
  deliveryAbort?: { source: 'schedule' | 'nudge'; name?: string; reason: string; acceptedChars?: number };
  /**
   * Why `ready` holds the value it does. `ready: true` alone is ambiguous and
   * easily read as a green light to start typing: when the caller supplies no
   * `readyText`/`readyQuiet`, readiness is not being tracked at all, and a
   * bare `true` says nothing about whether the program can accept input.
   *
   * - `not-tracked`: no readiness condition was given. `ready` is true by
   *   convention only; **do not** treat it as safe to type.
   * - `pending`: a condition was given and has not held yet.
   * - `condition-met`: the condition held; this is the only affirmative one.
   * - `never-held`: the condition timed out without holding.
   */
  readyReason: 'not-tracked' | 'pending' | 'condition-met' | 'never-held';
  /**
   * True when the grid is HELD: no viewer may change it, so a viewer whose
   * window is a different shape scales its text and letterboxes rather than
   * reflowing the session (§5). False is the ordinary case: the session's
   * grid follows whichever viewport is driving it.
   */
  geometryHeld: boolean;
  exited: boolean;
  /** Number of connected viewer/WebSocket clients. */
  watchers: number;
  createdAt: string;
}

type EndDetails = Pick<SessionExit, 'exitCodeUnknown' | 'fault'>;

export function howSessionEnded(exitCode: number | null, details: EndDetails = {}): string {
  if (exitCode !== null) return `code ${String(exitCode)}`;
  return details.fault ?? (details.exitCodeUnknown ? 'exit code unknown' : 'its output failed');
}

export function listedState(session: SessionExit & { exited: boolean }): string {
  if (!session.exited) return 'live';
  if (session.exitCode !== null) return `exited(${String(session.exitCode)})`;
  if (!session.exitCodeUnknown && !session.fault) return 'ended(output failed)';
  return `ended(${howSessionEnded(null, session)})`;
}

/** Explain an end without a code outside the CLI or MCP screen or answer. */
export function sessionEndLine(payload: Record<string, unknown>): string {
  if (payload['exited'] !== true || payload['exitCode'] !== null) return '';
  return `Session ended (${howSessionEnded(null, payload)}).`;
}

export const MAX_UNCHANGED_MINUTES = Math.floor(Number.MAX_SAFE_INTEGER / 60_000);

function unsentLabel(ms: number): string {
  return `UNSENT ${String(Math.floor(ms / 1000))}s`;
}

export function listedReadiness(session: Pick<SessionSummary, 'stalled' | 'ready' | 'unsentMs'>): string {
  if (session.unsentMs !== undefined) return unsentLabel(session.unsentMs);
  if (session.stalled) return stallLine(session.stalled);
  return session.ready ? 'ready' : 'NOT-READY';
}

export function waitingLabel(waitingMs: number, unsentMs?: number): string {
  return unsentMs === undefined ? `WAITING ${String(Math.round(waitingMs / 1000))}s` : unsentLabel(unsentMs);
}

export function unchangedMinutes(value: string): number | undefined {
  const minutes = Number(value);
  return /^\d+$/u.test(value) && minutes > 0 && minutes <= MAX_UNCHANGED_MINUTES ? minutes : undefined;
}

/** Keep recent updates out of the compact CLI and MCP lists. */
export function unchangedLabel(ms?: number): string {
  if (ms === undefined || ms < 60_000) return '';
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  const parts = [];
  if (hours) parts.push(String(hours) + 'h');
  if (minutes % 60) parts.push(String(minutes % 60) + 'm');
  return '  unchanged ' + parts.join(' ');
}

/** Cursor position within the visible viewport. */
export interface CursorPosition {
  x: number;
  y: number;
}

/** The rendered screen, as returned by `terminal_snapshot` and `terminal_wait`. */
export interface ScreenSnapshot extends SessionExit {
  id: string;
  label: string;
  cols: number;
  rows: number;
  cursor: CursorPosition;
  exited: boolean;
  /** Text screen, including any selection annotation, with trailing blanks trimmed. */
  screen: string;
}

// ------------------------------------------------------------------------ waiting

/**
 * A wait condition (design §3, `terminal_wait`). Choose `text`, `regex`,
 * `quiet`, or supervision with `prompt` and/or `stalled`.
 */
export interface WaitCondition {
  /** Case-insensitive substring to await on the rendered screen. */
  text?: string;
  /** Case-insensitive regular expression (source string) to await. */
  regex?: string;
  /** Quiescence: resolve once no output has arrived for this many milliseconds. */
  quiet?: number;
  /**
   * Resolve when the screen shows a permission prompt waiting on a human.
   * The supervision condition: an agent supervising another agent CLI wants
   * to be woken when that CLI needs an answer rather than poll snapshots
   * hoping to catch one. Same heuristic the daemon's stall alerts use, so
   * what this waits for and what `daemon.log` announces cannot drift apart.
   */
  prompt?: boolean;
  /** An idle provider error; may be combined with prompt. */
  stalled?: boolean;
}

/** Safe to publish to every reader: no screen text or detector identity. */
export interface StallState {
  reason: string;
  description: string;
  since: string;
}

export function stallLine(stall: StallState): string {
  return `STALLED ${stall.reason} since ${stall.since}: ${stall.description}`;
}

export interface WaitOptions {
  /** Overall timeout in ms. Defaults to 60,000, clamped to 300,000 (§3.1). */
  timeout?: number;
  /**
   * For text, regex and prompt conditions: resolve after the condition has
   * held on every poll for this many ms (0 = resolve immediately). A poll
   * without a match restarts the interval; other screen output does not.
   */
  debounce?: number;
  /**
   * Only count what comes AFTER the caller's last input.
   *
   * - text/regex, default false: ignore matches at or before the echo of the
   *   last input, so a pattern that describes the expected output cannot be
   *   satisfied by the prompt that asked for it. That closes the echo trap at
   *   the tool rather than restating it in prose.
   * - prompt, default TRUE: the prompt that was showing when the last input
   *   was sent counts as answered until the screen has been seen without it;
   *   a supervisor never wants the question it has just answered handed back.
   *   Pass false to accept whatever prompt is on screen.
   */
  matchAfterInput?: boolean;
  /**
   * Stop waiting because nobody is listening any more. The daemon aborts a
   * wait whose HTTP client has gone: the poll would otherwise run to its full
   * timeout, taking a renderer snapshot every tick for an answer no one will
   * read. Resolves `{ matched: false, reason: 'aborted' }` and clears the poll
   * timer.
   */
  signal?: AbortSignal;
}

export type WaitReason =
  | 'text'
  | 'regex'
  | 'quiet'
  | 'prompt'
  | 'stalled'
  | 'prompt-typed'
  | 'exited'
  | 'timeout'
  | 'aborted';

export interface WaitResult {
  matched: boolean;
  reason: WaitReason;
  waitedMs: number;
  /** The rendered screen at the moment the wait resolved. */
  screen: string;
  /**
   * The prompt that satisfied a `prompt` condition, with its question and
   * options, so the caller can decide the answer without a second round trip
   * to read the screen it already has. The rows the reasoning filter uses,
   * and why the detector called the screen live, stay off this object.
   * Absent for every other condition.
   */
  prompt?: Pick<DetectedPrompt, 'question' | 'options' | 'signature' | 'selectedOption'>;
  stalled?: StallState;
  /**
   * Why the wait did NOT match, when the waiter can say more than the reason,
   * e.g. quiet timed out because the program has not painted anything yet.
   * The waiter's own words, never screen content. Absent on a match.
   */
  detail?: string;
}

/** Present on a start response only when waitReady was requested. */
export interface StartReadyResult {
  reason: 'condition-met' | 'prompt' | 'exited' | 'timeout' | 'aborted';
  waitedMs: number;
  prompt?: WaitResult['prompt'];
}

/** Shared wording for CLI and MCP, excluding untrusted question text. */
export function startReadyLine(result: StartReadyResult, exitCode: number | null, readyReason: unknown,
  details: EndDetails = {}): string {
  switch (result.reason) {
    case 'condition-met': return 'Started and ready: the readiness condition held.';
    case 'prompt': return 'Started, waiting for an answer to this question:';
    case 'exited': return `Started, then ${details.exitCodeUnknown ? 'ended' : 'exited'} (${howSessionEnded(exitCode, details)}).`;
    case 'timeout': return 'Started, not ready yet: the time limit ran out. The session is still running.' +
      (readyReason === 'pending' ? ' Its readiness is still tracked.' :
        readyReason === 'never-held' ? ' Readiness tracking has ended.' : '');
    case 'aborted': return 'Started; the readiness wait was cancelled.';
  }
}

// ------------------------------------------------------------------------- policy

export type PolicyMode = 'allow-all' | 'allowlist' | 'denylist';

/** Command policy configuration (design §4.3): `policy` in `config.json`. */
export interface PolicyConfig {
  mode: PolicyMode;
  /** Regex sources matched against the pre-wrap command line (allowlist mode). */
  allow?: string[];
  /** Regex sources matched against the pre-wrap command line. */
  deny?: string[];
  /** Maximum concurrent live sessions. No limit when unset. */
  maxSessions?: number;
  /**
   * Set ONLY by the daemon's config validation (never by users) when the
   * policy section was structurally invalid: it compiles to a policy that
   * refuses every command with this reason. A policy that cannot be evaluated
   * as written must not be guessed at.
   */
  configError?: string;
}

export interface PolicyDecision {
  allowed: boolean;
  /** Human-readable explanation, present whenever the command is refused. */
  reason?: string;
  /** The rule (regex source) that decided the outcome, where one did. */
  rule?: string;
}

// ------------------------------------------------------------------ environment

/**
 * Session environment hygiene (design §4.6, ADR-008). The daemon's own
 * environment is whatever the first client that auto-started it had. `clean`,
 * the default, passes a minimal functional set; an array passes that set plus
 * the named variables; `passthrough` hands all of the daemon's environment
 * (possibly including API keys) to every session, and has to be chosen by name.
 * `TERM`/`COLORTERM` are always injected regardless.
 */
export type SessionEnvMode = 'passthrough' | 'clean' | string[];

/** Names a session can carry. An ordinary environment object would swallow `__proto__`. */
export function isEnvName(name: unknown): name is string {
  if (typeof name !== 'string' || name === '__proto__') return false;
  return process.platform === 'win32'
    ? name.length > 0 && !name.includes('=') && !name.includes('\0')
    : /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

/**
 * Names reserved for a connected feature's own credential (ADR-007). No
 * connected feature ships yet, so nothing is reserved today. A feature that
 * reads a credential from a named variable adds that name here; no session
 * environment carries it, whatever `sessionEnv` says, and a launch profile
 * cannot copy it with `envFromDaemon` either.
 */
export const RESERVED_FEATURE_CREDENTIALS: ReadonlySet<string> = new Set();

export const CLAIM_ENV_NAMES: ReadonlySet<string> = new Set(['SHELLPUPPET_CLAIM', 'SHELLPUPPET_CLAIM_SECRET']);

/** Strip caller-held proofs before spawning a daemon, including a start wrapper. */
export function removeClaimCredentials(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env)) {
    if (CLAIM_ENV_NAMES.has(name.toUpperCase())) delete env[name];
  }
}

/** Per-session values are assigned by the daemon, never copied from a caller. */
export const SESSION_IDENTITY_ENV_NAMES: ReadonlySet<string> = new Set([
  ...CLAIM_ENV_NAMES,
  'SHELLPUPPET_SESSION',
  'SHELLPUPPET_SESSION_TOKEN',
  'SHELLPUPPET_PROFILE_AGENT',
  'SHELLPUPPET_DAEMON_INSTANCE',
  'SHELLPUPPET_CLI',
  'SHELLPUPPET_HOME',
]);
export const SESSION_IDENTITY_ENV_RULE = 'The daemon assigns the session identity variables and its home for each session; they cannot be passed.';

// ----------------------------------------------------------------------- defaults

/** The grid a session starts with when the caller names none. */
export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 34;

/** Scrollback depth for the headless renderer and the viewer (design §5). */
export const DEFAULT_SCROLLBACK = 5000;

/**
 * Wait timeout defaults (design §3.1): some agent CLIs take tens of seconds to
 * first paint and emit nothing meanwhile, so the default is deliberately generous.
 */
export const DEFAULT_WAIT_TIMEOUT_MS = 60_000;
/** Leaves room for startup overhead within a sixty-second MCP client budget. */
export const DEFAULT_START_READY_TIMEOUT_MS = 30_000;
export const MAX_WAIT_TIMEOUT_MS = 300_000;
export const WAIT_POLL_INTERVAL_MS = 80;

/**
 * How long any one evaluation of a caller's regular expression may take
 * (`regexBudget.ts`). A screen is a few thousand characters, so a sane pattern
 * finishes in microseconds; this is the point at which a pattern is assumed to
 * be backtracking rather than searching. It applies per evaluation for a wait
 * (up to two a poll with matchAfterInput), once to a whole find and once per
 * rule for a policy decision, so a policy with several rules may take several
 * budgets to decide.
 */
export const REGEX_BUDGET_MS = 250;
