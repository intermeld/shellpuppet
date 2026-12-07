import type { StyledLine } from '../../core/renderer.js';
import { bodyStyles, lastMatchingRow, readingReadiness } from '../nudgeReading.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import { matchesDraft } from './draft.js';
import { reading } from './reading.js';

/** Dim placeholder on an idle Codex composer. The status row under it is not text. */
const PLACEHOLDER = 'Ask Codex to do anything';

/**
 * Codex draws its model and context below the composer, sometimes followed
 * by a shortcuts hint. The 80-column captures show only the model line.
 */
const MODEL_STATUS = /^ {2}GPT-\S+ x?high(?: fast)?\s+·\s+Context \d+% left\s+·\s+weekly \d+% left\b/u;
const SHORTCUTS = /^\s*(?:← for agents\s+·\s+)?\? for shortcuts\s*$/u;
const BUSY_SHORTCUTS = /^ {2}(?:← for agents · )?\? for shortcuts(?: +⚠ \d+ warnings? · f2 to view)?$/u;
const TAB_HINT = '  tab to queue message';
const WORKING = /^• Working \([^)]*esc to interrupt\)/u;

export function composerBlock(rows: readonly string[]): string {
  const at = lastMatchingRow(rows, /^› /u);
  return rows.slice(Math.max(0, at)).join('\n');
}

/** While an answer streams, the work line disappears. The focused editor
 * stays in place and typing reveals which submit key the turn will take. */
export function idlePane(view: NudgeView, mailbox?: boolean): string | undefined {
  if (!mailbox || view.whenBusy === 'skip' || view.cursor?.x !== 2) return undefined;
  const at = view.cursor.y;
  const row = view.styled?.[at];
  const below = view.rows.slice(at + 3).filter(text => text.trim() !== '');
  if (row?.text !== '› ' + PLACEHOLDER || !placeholderInk(row) || view.rows[at + 1] !== '' ||
    !MODEL_STATUS.test(view.rows[at + 2] ?? '') ||
    !(below.length === 0 || (below.length === 1 && BUSY_SHORTCUTS.test(below[0]!)))) return undefined;
  return composerBlock(view.rows);
}

export function queuedLine(view: NudgeView, line: string): boolean {
  const start = view.rows.lastIndexOf('• Queued follow-up inputs');
  if (start < 0) return false;
  for (let i = start + 1; view.rows[i]?.startsWith('  ↳ '); i++) {
    if (view.rows[i] === '  ↳ ' + line) return true;
  }
  return false;
}

/**
 * A status-shaped row in a draft has the real footer below it. The footer
 * itself can be followed only by blank rows and the shortcuts hint.
 */
function isFooter(line: StyledLine, below: readonly StyledLine[]): boolean {
  if (!SHORTCUTS.test(line.text) && !MODEL_STATUS.test(line.text)) return false;
  return below.every((row) => row.text.trim() === '' || SHORTCUTS.test(row.text) || BUSY_SHORTCUTS.test(row.text));
}

function placeholderInk(line: StyledLine): boolean {
  const body = bodyStyles(line);
  return body.length > 0 && body.every((style) => style.dim);
}

export function readiness(view: NudgeView): NudgeReadiness {
  const at = lastMatchingRow(view.rows, /^› /u);
  const status = view.rows.findIndex((row, i) => i > at && MODEL_STATUS.test(row));
  const hints = view.rows.slice(status + 1).filter(row => row.trim() !== '');
  const busyFooter = status > at && hints.length <= 1 &&
    (hints.length === 0 || hints[0] === TAB_HINT || BUSY_SHORTCUTS.test(hints[0]!));
  const tab = hints[0] === TAB_HINT;
  const active = at >= 0 && busyFooter && (tab || view.rows.slice(0, at).some(row => WORKING.test(row)));
  const editor = view.cursor;
  const queue = active && editor !== undefined && (view.expectedDraft === undefined
    ? editor.y === at && editor.x === 2 && hints[0] !== TAB_HINT
    : hints[0] === TAB_HINT && editor.y >= at && editor.y < status);
  // The hint stays up while the work line repaints between steps. Enter at
  // this point would steer the current turn.
  if (active && tab && (!view.queueDraft || !queue || view.whenBusy === 'skip')) return 'busy';
  return readingReadiness(view, reading, {
    // The cursor owns the live input row when that row bears the marker.
    // Otherwise the shared matcher keeps its previous bottom-up selection.
    selectComposer: (lines, current, composer) => {
      const at = current.cursor?.y;
      return at !== undefined && lines[at]?.wrapped !== true && composer.test(lines[at]?.text ?? '') ? at : undefined;
    },
    placeholder: PLACEHOLDER,
    placeholderInk,
    matchesDraft,
    queueWhileBusy: queue,
    composerFramed: queue,
    status: (line, below) => (active && MODEL_STATUS.test(line.text) &&
      below.every(row => !row.text.trim() || row.text === TAB_HINT || BUSY_SHORTCUTS.test(row.text))) || isFooter(line, below),
  });
}
