/**
 * Whether a session is quiet enough for one fixed nudge line.
 * The module's own reading, prompt detection and a stall the caller has
 * already settled each have to agree. This module types nothing.
 */
import type { AgentModule, NudgeReadiness, NudgeView } from '../agents/types.js';
import { hasNudgePrompt } from './promptDetector.js';
import { claudePanel } from '../agents/claude/panel.js';
import type { StyledLine } from './renderer.js';
import type { StallState } from './types.js';

/** How long a ready screen must stay unchanged before it can be nudged. */
export const NUDGE_QUIET_MS = 1_500;
export const UNCONFIRMED_OWN_LINE = 'unconfirmed-own-line';
export const OCCUPIED_OWN_LINE = 'occupied-own-line';
export const INPUT_OCCUPIED = 'input-occupied';

export type UnreadableReason = 'no-reader' | 'no-viewport' | 'input-box-not-found' | 'input-box-cursor-outside';

export function unreadableInput(reason: string | undefined): reason is UnreadableReason {
  return reason === 'no-reader' || reason === 'no-viewport' ||
    reason === 'input-box-not-found' || reason === 'input-box-cursor-outside';
}

export type NudgeBlock = 'busy' | 'draft' | 'unknown' | UnreadableReason |
  'prompt' | 'plan-panel-open' | 'side-panel-open' | 'stalled' | 'quiet' | 'recent-input' |
  typeof OCCUPIED_OWN_LINE | typeof INPUT_OCCUPIED;

export type NudgeVerdict = { ready: true; queued?: true; suggestion?: string } | { ready: false; reason: NudgeBlock };

export interface NudgeObservation extends NudgeView {
  /** Terminal height. Clipped prompt detection needs it, so a verdict always has it. */
  viewportRows: number;
  /** A stall the session has already settled. Detection is not repeated here. */
  stall?: StallState;
  /** How long the screen has stayed unchanged, in milliseconds. */
  unchangedMs: number;
  /**
   * How long the composer and the rows under it have stayed unchanged. A running
   * turn repaints elsewhere, so a queued nudge waits on this, not the whole screen.
   */
  composerUnchangedMs?: number;
}

/**
 * One viewport for the prompt detector and the composer. Styled text wins
 * when it matches `rows`. A mismatch is refused.
 */
function viewport(observation: NudgeObservation): { rows: readonly string[]; styled?: readonly StyledLine[] } | null {
  const styled = observation.styled;
  if (styled === undefined || styled.length === 0) return { rows: observation.rows };
  if (styled.length !== observation.rows.length) return null;
  for (let i = 0; i < styled.length; i++) {
    if (styled[i]?.text !== observation.rows[i]) return null;
  }
  return { rows: styled.map((line) => line.text), styled };
}

/**
 * Ready only when the module can tell, no prompt is waiting, the session is
 * not stalled, the composer is idle and empty, and the screen has been quiet.
 * A module with no nudge judgement is unknown even if a prompt is showing.
 * The quiet period applies only once everything else says ready.
 */
export function nudgeVerdict(module: AgentModule | undefined, observation: NudgeObservation,
  boxReading?: NudgeReadiness): NudgeVerdict {
  if (module?.nudge === undefined) return { ready: false, reason: 'no-reader' };
  const screen = viewport(observation);
  if (screen === null) return { ready: false, reason: 'no-viewport' };
  const panel = module.name === 'claude' ? claudePanel(screen.rows) : null;
  if (panel) return { ready: false, reason: panel.plan ? 'plan-panel-open' : 'side-panel-open' };
  if (hasNudgePrompt(screen.rows, module, observation.viewportRows, screen.styled, observation.viewportCols,
    observation.expectedDraft || observation.barBefore ? observation : undefined)) return { ready: false, reason: 'prompt' };
  if (module.nudge.blocked?.({ ...observation, rows: screen.rows, styled: screen.styled })) {
    return { ready: false, reason: 'stalled' };
  }
  if (observation.stall !== undefined) return { ready: false, reason: 'stalled' };
  const reading = boxReading ?? module.nudge.readiness({ rows: screen.rows, styled: screen.styled, viewportRows: observation.viewportRows,
    unchangedMs: observation.unchangedMs, pendingPanel: observation.pendingPanel,
    cursor: observation.cursor, cursorHidden: observation.cursorHidden,
    untrimmedRow: observation.untrimmedRow, viewportCols: observation.viewportCols, barBefore: observation.barBefore,
    expectedDraft: observation.expectedDraft, suggestionBeforePaste: observation.suggestionBeforePaste, exactEmpty: observation.exactEmpty,
    whenBusy: observation.whenBusy, queueDraft: observation.queueDraft, mailbox: observation.mailbox,
    runningTurn: observation.runningTurn, requireDraftEnd: observation.requireDraftEnd,
    viewerEchoPending: observation.viewerEchoPending, proseWrap: observation.proseWrap });
  if (reading === 'queue') {
    if (observation.whenBusy === 'skip') return { ready: false, reason: 'busy' };
    if (observation.expectedDraft !== undefined) return { ready: false, reason: 'busy' };
    const quiet = observation.composerUnchangedMs;
    if (quiet === undefined || !Number.isFinite(quiet) || quiet < NUDGE_QUIET_MS) return { ready: false, reason: 'quiet' };
    return { ready: true, queued: true };
  }
  if (reading !== 'ready' && typeof reading !== 'object') {
    return { ready: false, reason: reading === 'unknown' ? 'input-box-not-found' : reading };
  }
  if (observation.expectedDraft !== undefined) return { ready: true };
  if (!Number.isFinite(observation.unchangedMs) || observation.unchangedMs < NUDGE_QUIET_MS) {
    return { ready: false, reason: 'quiet' };
  }
  return typeof reading === 'object' ? { ready: true, suggestion: reading.suggestion } : { ready: true };
}
