import type { AgentSignature, CompiledSignature, LineTest } from '../core/reasoning.js';
import type { DialogSignature } from '../core/dialogs.js';
import type { DetectedPrompt } from '../core/promptDetector.js';
import type { PermissionPreview, PromptCellRow, ReadPromptRows } from '../core/promptText.js';
import type { CursorPosition } from '../core/types.js';
import type { CellStyle, StyledLine } from '../core/renderer.js';
import type { InputProof } from './structuralInput.js';

export type ProgramMatch = string;
export type AgentSource = 'explicit' | 'program' | 'fallback';
export interface VerifyTiming { baseMs: number; perCharacterMs: number; maxMs: number }
/** Reserved for a later, explicitly configured safety adapter. */
export interface SafetyAdapter { readonly kind: string }

export interface PromptLine { text: string; index: number }
export interface PromptRows {
  kind: 'rows';
  styledHeading?: RegExp;
  numbered?: RegExp;
  pointer?: RegExp;
  /** A module's input row, which must not seed a pointer chooser. */
  composer?: RegExp;
  footer?: RegExp;
  marker?: RegExp;
  busy?: RegExp;
  keyHint?: RegExp;
  questionPrefix?: RegExp;
  commandRegion?: (raw: string[], firstOption: number, questionRow: number | undefined) => {
    firstRow: number; commandText?: string; notice?: DetectedPrompt['notice'];
  } | undefined;
  clackMessage?: (raw: string[], index: number) => { lines: string[]; firstRow: number } | undefined;
}
export type PromptShape =
  | { kind: 'dialog'; signature: DialogSignature }
  | { kind: 'menu'; order: number; detect: (raw: string[], lines: PromptLine[], tail: PromptLine[], busy: (text: string) => boolean,
      viewportRows?: number, styled?: readonly StyledLine[], promptBelow?: (row: number) => boolean,
      wrapped?: ReadonlySet<number>) => DetectedPrompt | null }
  | PromptRows;

export interface PromptSettler {
  settle(prompt: DetectedPrompt | null, screen: string, now: number, styled?: readonly StyledLine[], observe?: boolean): DetectedPrompt | null;
  /** Whether the same screen can become answerable when a settling clock ends. */
  pending?(now: number): boolean;
}
export interface ReadingContext {
  matches: (line: StyledLine, test: CompiledSignature['composer']) => boolean;
  ink: (line: StyledLine) => CellStyle[];
  ranges: (lines: readonly StyledLine[], signature: CompiledSignature, limit: number) => [number, number][];
}
export interface ReadingRules {
  /** A framed reader locates its own status row and the completion that closes the answer. */
  composerFrame?: (lines: readonly StyledLine[]) =>
    { top: number; first: number; bottom: number; busy: boolean; summary?: number } | undefined;
  /** Hidden row ranges for a reader that can positively identify only framed output. */
  hiddenRanges?: (lines: readonly StyledLine[], limit: number, firstVisible: number) => [number, number][];
  /** Transcript rows identified by their enclosing layout, even when they resemble controls. */
  reasoningRows?: (lines: readonly StyledLine[]) => ReadonlySet<number>;
  /** Earliest possible answer row for a completed turn with a distinct closing frame. */
  answerFloor?: (lines: readonly StyledLine[], limit: number) => number;
  /** Accept a closing summary immediately above an answer in a known turn. */
  trailerBeforeAnswer?: (line: StyledLine) => boolean;
  /** Prepare independently framed rows before reading answers or hiding reasoning. */
  contentRegion?: (lines: readonly StyledLine[]) => readonly StyledLine[];
  /** A completed turn can establish boundaries that a screen filter cannot assume. */
  resultRegion?: (lines: readonly StyledLine[]) => readonly StyledLine[];
  /** Rows owned by a live frame, even if its controls were painted on physical wraps. */
  claimPromptRows?: (lines: readonly StyledLine[], prompt: DetectedPrompt | null) => readonly [number, number] | null;
  composerSpan?: (rows: readonly string[]) => [number, number] | undefined;
  composer?: (lines: readonly StyledLine[], index: number, signature: CompiledSignature, context: ReadingContext) => boolean;
  busyWithoutComposer?: boolean;
  busy?: (lines: readonly StyledLine[], turnStart: number, chrome: number, signature: CompiledSignature, context: ReadingContext) => boolean;
  pendingComposer?: boolean;
  /** Live answer content, outside tools and quotations; missing turn context is inconclusive. */
  liveContent?: (lines: readonly StyledLine[], turnStart: number, candidate: number, context: ReadingContext) => boolean | 'inconclusive';
  /** Remove a side panel only when the surrounding frame establishes its columns. */
  inputRegion?: (lines: readonly StyledLine[], composer: number) => readonly StyledLine[];
}

/** An evidenced error at the end of an idle turn, never a phrase search. */
export interface StallSignature {
  reason: string;
  /** Fixed product wording. Never supplied by the terminal. */
  description: string;
  /** Complete visible marker row, excluding trailing space, before styled reads. */
  marker: { text: string | RegExp; fg: string[] };
  /** Controls on the completed footer only; group 1 retains its semantic prefix. */
  cosmetic?: RegExp;
  /** Framing shared with the module's answer reader, independent of body text. */
  contentRegion?: ReadingRules['contentRegion'];
  chrome: LineTest[];
  /** Columns whose ink establishes row ownership for cheap invalidation. */
  frameColumns: number[];
  before: LineTest;
  /** Some versions omit the neutral introduction above the coloured error. */
  beforeOptional?: boolean;
  rows: LineTest[];
  /** The general error message may occupy several red-gutter rows. */
  flexibleMessage?: boolean;
  /** A long error can leave only its coloured body visible above the footer. */
  clippedBody?: boolean;
  footer: LineTest;
  composer: LineTest;
  /** Mode row immediately before the closing edge, for partial redraw ownership. */
  composerStatus?: LineTest;
  /** Allowed non-blank rows of the idle composer, including placeholders. */
  idle: LineTest[];
  /** A styled suggestion with the shortcut's opening parenthesis at the inset right edge. */
  idleClipped?: { row: LineTest; rightInset: number };
  /** Positional rows immediately below the closing edge; later rows are output. */
  bottom: LineTest[];
  /** Read painted shortcut cells without altering the transcript or input. */
  bottomText?: (row: string) => string;
  /** A live modal banner may interrupt a busy turn without an idle footer. */
  overlay?: { message: LineTest; background: string; centreOffset: number };
}

/**
 * What a module can tell about typing into the composer it already describes.
 * `queue` is a running turn whose composer is visible and empty, for a program
 * that takes a submitted line while it works (queued or handed to the turn).
 */
/** A suggestion is replaceable text in a positively identified idle composer. */
export type NudgeReadiness = 'ready' | { suggestion: string } | 'busy' | 'queue' | 'draft' | 'unknown' |
  'input-box-cursor-outside';

/** Visible queue markers, the subset attached to this line, and the current editor's acknowledgement. */
export interface QueueTranscript {
  markers: number;
  matching: number;
  atEditor: boolean;
  /** Viewport rows from the first input row up to, but excluding, the bottom rule. */
  editorRows?: { first: number; bottom: number };
}

/** A single edit and the length that its next repaint must reduce. */
export type RetainedDraftEdit =
  | { key: '\x7f'; suffixLength: number }
  | { key: '\x15'; bodyLength: number };

export interface ProseRow {
  text: string;
  separator?: boolean;
  /** Exact start of the next row when a space can open it. */
  next?: number;
}

/** Predicted text rows for one direct write, independent of the current screen. */
export interface ProseWrap {
  body: string;
  widths: Map<number, { words: readonly ProseRow[]; breaks?: readonly ProseRow[] }>;
}

/**
 * One visible viewport. Plain rows are enough for a recorded transcript.
 * When styled rows are set, their text is that same viewport: the ink tells
 * the recorded placeholder from a draft. A difference is not judged.
 */
export interface NudgeView {
  /** Screen age for distinguishing a partial repaint from settled output. */
  unchangedMs?: number;
  /** A session can recognise a settled panel across an edit of the draft below it. */
  pendingPanel?: (editorTop: number, editorBottom: number) => boolean;
  /** Physical viewport height, including blank rows after the footer. */
  viewportRows?: number;
  /** Terminal width in cells, when known. */
  viewportCols?: number;
  /** Cursor and optional physical cells from the same viewport as the text. */
  cursor?: CursorPosition;
  cursorHidden?: boolean;
  untrimmedRow?: (y: number, includeUnderline?: boolean) => StyledLine | undefined;
  /** The focused, empty bar and conversation immediately before direct typing. */
  barBefore?: { agent: string; end: number; gutter: string; above: readonly StyledLine[]; touching?: string[] };
  rows: readonly string[];
  styled?: readonly StyledLine[];
  /** Exact daemon line allowed in the composer during a delayed submission. */
  expectedDraft?: string;
  proseWrap?: ProseWrap;
  /** A viewer key still awaited a repaint when this write began. */
  viewerEchoPending?: boolean;
  /** Omitted before paste. Afterwards only these same suggestion rows can qualify, or null for an ordinary paste. */
  suggestionBeforePaste?: string | null;
  /** Require an insertion point at the end of the expected draft. */
  requireDraftEnd?: boolean;
  /** A scheduled write needs the reason a busy composer blocks this particular run. */
  whenBusy?: 'skip' | 'queue';
  /** Only the reminder ownership check asks whether busy input is a person's draft. */
  reminderDisplacement?: boolean;
  /** Prove a draft for the distinct key that queues it during a running turn. */
  queueDraft?: boolean;
  /** A mailbox submit may need a stronger turn boundary than a composer read. */
  mailbox?: boolean;
  /** A previously observed Codex work row still belongs to the current turn. */
  runningTurn?: boolean;
  /** Every PTY write since this mailbox body belongs to the same attempt. */
  mailBodyUncontested?: boolean;
  /** Require a blank composer or the module's exact known placeholder. */
  exactEmpty?: boolean;
  /** Before direct typing, check for a draft or match our own for an edit only. */
  proveDraft?: boolean;
}

/** Internal harness data and the few detector walks not yet expressed as data. */
export interface AgentModule {
  name: string;
  programs: ProgramMatch[];
  reading: AgentSignature;
  prompts: PromptShape[];
  /** Stable command and controls of a framed permission prompt with a changing preview. */
  permissionPreview?: (rows: readonly string[], prompt: DetectedPrompt, cells?: readonly PromptCellRow[],
    cols?: number) => PermissionPreview | undefined;
  permissionViewKey?: string;
  /** Bound a permission dialog and identify its countdown when ink is available. */
  permissionCountdown?: (rows: readonly string[], prompt: DetectedPrompt, readRows: ReadPromptRows,
    styled?: readonly StyledLine[], cols?: number) => readonly [number, number] | undefined;
  /** A recognisable but incomplete menu whose text could fool the shared row heuristics. */
  incompleteMenu?: (rows: readonly string[]) => boolean;
  input?: {
    /** The live editor and its surrounding interface, including an occupied editor. */
    composerVisible?: (view: NudgeView) => boolean;
    submit?: {
      key: string;
      /** Omitted submit may use this module's existing guarded submit path. */
      auto?: boolean;
      /** Reserved for a future agent-owned, turn-correlated acceptance event. */
      acceptance?: (inputId: string, turnId: string) => boolean;
      delayMs?: number;
      matches?: (data: string) => boolean;
      /** Minimum pause for a pasted line, scaled by its length where measured. */
      perCharacterMs?: number;
      /** Quiet time after the draft is visible, before Enter. */
      quietMs?: number;
      /** Time for the composer to settle after Enter. */
      settleMs?: number;
      /** Extra time after the minimum pause to wait for a painted, quiet draft. */
      maxWaitMs?: number;
      /** A composer replacement: group 1 is the placeholder; named group chars is its length, if shown. */
      pastePlaceholder?: RegExp;
      /** Allow an ordinary composer (outside matchBox) to prove a paste for these bodies. */
      pastePlaceholderBody?: RegExp;
      /** Additional editor geometry recognised for plain-text submissions. */
      boxVisible?: (view: NudgeView) => boolean;
      /** An editor that can hide earlier rows needs a clean start and a stable final check. */
      scrolls?: boolean;
      /** Visible prose keeps the ordinary retry policy. A true result proves a box
       * that takes one Enter. A folded paste or scrolled tail also needs an unchanged
       * paint and input queue. A partial match only explains a refusal. */
      matchBox?: (view: NudgeView, body: string, previous: ReadonlySet<string> | null) =>
        boolean | 'visible' | 'label' | 'folded' | 'partial' | undefined;
    };
    resizeBehindSubmit?: boolean;
    verifyMs?: VerifyTiming;
  };
  readiness?: {
    /** Alternative literal ready signals recorded in agent-profiles.md. */
    readyText?: string[];
    /** A composer whose position matters as well as its text. */
    readyScreen?: (screen: string, view?: () => NudgeView) => boolean;
    readyQuietMs?: number;
    settleMs?: number;
  };
  /**
   * Whether this program's screen is idle with an empty composer.
   * Absent means the module cannot tell, and the session is never judged ready.
   */
  nudge?: {
    readiness(view: NudgeView): NudgeReadiness;
    /** Structural evidence for a later core reason split; this does not change public reason strings. */
    inputProof?(view: NudgeView): InputProof;
    /** A transient status below an otherwise readable editor that forbids delivery. */
    blocked?(view: NudgeView): boolean;
    /** Keep the full recent-input hold even if the composer repaints after a clear or submit key. */
    waitAfterPersonInput?: boolean;
    /** Evidence required before sending the first key to an idle mailbox composer. */
    requireIdleMailEcho?: boolean | 'at-caret';
    /** Editor rows and preceding prompt for observing an idle mailbox Enter until the recipient reads. */
    idleMailEditor?(view: NudgeView): { first: number; bottom: number; prompt?: string } | undefined;
    /** Require a fresh paint inside these editor rows before retrying an idle mailbox Enter. */
    idleMailRetryRows?(this: void, view: NudgeView): { first: number; bottom: number } | undefined;
    /** Queue by Enter on an exact busy editor and compare its transcript receipts across the key. */
    queueTranscript?(view: NudgeView, line: string): QueueTranscript;
    queueKey?: string;
    /** The queue key can leave its body in the idle composer when the turn finishes. */
    queueKeyMayRetainDraft?: boolean;
    /** Positive acknowledgement when the busy queue has its own display. */
    confirmQueued?(view: NudgeView): boolean;
    /** The busy queue paints a receipt identifying the submitted line. */
    queuedLine?(view: NudgeView, line: string): boolean;
    /** Which key a focused, exact mailbox draft staged during a turn can take. */
    stagedDraft?: (view: NudgeView, line: string) => 'idle' | 'queue' | 'clear' | undefined;
    /** Prove one editing key for the retained draft in this frame. */
    retainedDraft?(view: NudgeView, line: string, previous?: RetainedDraftEdit): RetainedDraftEdit | undefined;
    /** Recognise the body in the framed editor without authorising a key. */
    ownsMailDraft?(view: NudgeView, line: string): boolean;
    /** The composer and footer text to compare across paints while a turn runs. */
    composerBlock?: (rows: readonly string[], cursor?: CursorPosition) => string;
    /** A separately framed idle pane whose neighbours can repaint without holding up input. */
    idlePane?: (view: NudgeView, mailbox?: boolean) => string | undefined;
  };
  /** Conversation id exported to a child tool by this agent, when available. */
  resumeIdMarkers?: readonly string[];
  env?: { sessionMarkers: string[] };
  safety?: SafetyAdapter;
  stalls?: StallSignature[];
  matchesProgram?: (pattern: ProgramMatch, program: string) => boolean;
  createPromptSettler?: () => PromptSettler;
  readingRules?: ReadingRules;
}
