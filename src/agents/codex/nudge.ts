import type { StyledLine } from '../../core/renderer.js';
import { bodyStyles, lastMatchingRow, readingReadiness, turnIsBusy } from '../nudgeReading.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import { emptyBox, mailBox, matchBox } from './box.js';
import { matchesDraft } from './draft.js';
import { reading } from './reading.js';

/** Dim placeholder on an idle Codex composer. The status row under it is not text. */
const PLACEHOLDER = 'Ask Codex to do anything';

/**
 * Codex draws its model and context below the composer, sometimes followed
 * by a shortcuts hint. The 80-column captures show only the model line.
 */
const MODEL_STATUS = /^ {2}GPT-\S+ (?:default|minimal|low|medium|x?high)(?: fast)?\s+·\s+Context \d+% left\s+·\s+weekly \d+% left\b/u;
const SHORTCUTS = /^\s*(?:← for agents\s+·\s+)?\? for shortcuts\s*$/u;
const BUSY_SHORTCUTS = /^ {2}(?:← for agents · )?\? for shortcuts(?: +⚠ \d+ warnings? · f2 to view)?$/u;
const TAB_HINT = '  tab to queue message';
const WORKING = /^• Working \([^)]*esc to interrupt\)/u;
const COMPLETED = /^ {2}Worked for \d+[a-z]+(?: \d+[a-z]+)* • \d{2}:\d{2}$/u;
const QUOTA = /^ +⚠ weekly limit: \d+% left · \/status$/u;
const WELCOME = /^ {2}>_ OpenAI Codex \(v[\d.]+\)$/u;
const QUOTA_NOTICE = /^⚠ Heads up, you have less than \d+% of your weekly limit left\. Run \/status for a breakdown\.$/u;

export function composerBlock(rows: readonly string[]): string {
  const at = lastMatchingRow(rows, /^› /u);
  return rows.slice(Math.max(0, at)).join('\n');
}

/** While an answer streams, the work line disappears. The focused editor
 * stays in place and typing reveals which submit key the turn will take. */
export function idlePane(view: NudgeView, mailbox?: boolean): string | undefined {
  if (!mailbox || view.whenBusy === 'skip' || view.cursor?.x !== 2) return undefined;
  const frame = mailBox(view);
  if (frame && ruledTurn(view, frame.at, frame.footer) && emptyBox(view, PLACEHOLDER)) return composerBlock(view.rows);
  const at = view.cursor.y;
  const row = view.styled?.[at];
  const below = view.rows.slice(at + 3).filter(text => text.trim() !== '');
  if (row?.text !== '› ' + PLACEHOLDER || !dimInk(row) || view.rows[at + 1] !== '' ||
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

function dimInk(line: StyledLine): boolean {
  const body = bodyStyles(line);
  return body.length > 0 && body.every((style) => style.dim);
}

/** The input marker also occurs in transcripts and custom shell prompts. */
export function composerVisible(view: NudgeView): boolean {
  const { cursor, styled } = view;
  if (!cursor || !styled) return false;
  let at = styled.length - 1;
  while (at >= 0 && (styled[at]!.wrapped || !/^›(?: |$)/u.test(styled[at]!.text))) at--;
  const editor = styled[at];
  if (!editor) return false;
  if (cursor.y === at && editor.text === '› ' + PLACEHOLDER && dimInk(editor)) return true;
  for (let i = at + 1; i < styled.length; i++) {
    const row = styled[i]!;
    if (!row.wrapped && (MODEL_STATUS.test(row.text) || BUSY_SHORTCUTS.test(row.text) || SHORTCUTS.test(row.text))) {
      if (cursor.y < i && styled.slice(i + 1).every(line => !line.text.trim() ||
        BUSY_SHORTCUTS.test(line.text) || line.text === TAB_HINT)) return true;
    }
    if (!row.wrapped && row.text.trim() && !row.text.startsWith('  ')) return false;
  }
  // A short viewport can end inside the editor, before the blank spacer and footer.
  // Codex paints its own continuation indent. A shell wrapping a glyph prompt does not.
  return cursor.y > at && cursor.y < styled.length && cursor.x >= 2 &&
    styled.slice(at + 1, cursor.y + 1).every(row => !row.wrapped && row.text.startsWith('  ')) &&
    styled.slice(cursor.y + 1).every(row => !row.text.trim() || row.text.startsWith('  '));
}

function lastTurnRow(view: NudgeView, composer: number): number {
  let end = composer - 1;
  while (end >= 0 && (!view.rows[end]!.trim() || QUOTA.test(view.rows[end]!))) end--;
  return end;
}

function completionTrailer(view: NudgeView, end: number): boolean {
  const trailer = view.styled?.[end];
  return trailer !== undefined && COMPLETED.test(trailer.text) && dimInk(trailer);
}

/** The latest turn must have ended, or the initial welcome must still be on screen. */
function idleTurn(view: NudgeView, composer: number): boolean {
  const end = lastTurnRow(view, composer);
  if (end < 0) return false;
  if (completionTrailer(view, end)) return true;
  const history = view.rows.slice(0, end + 1);
  const help = history.indexOf('  /review - review any changes and find issues');
  if (help < 0 || !history.slice(0, help).some(row => WELCOME.test(row)) || history.some(row => row.startsWith('› '))) return false;
  return history.slice(help + 1).every(row => !row.trim() || row === '• Daybreak is on for new turns.' || QUOTA_NOTICE.test(row));
}

/** A ruled input needs positive proof: a visible completed turn or the start-up art. */
function ruledTurn(view: NudgeView, composer: number, footer: 'model' | 'clipped'): boolean {
  const end = lastTurnRow(view, composer - 1);
  if (completionTrailer(view, end)) return footer === 'model';
  const history = view.rows.slice(0, composer - 1);
  const welcome = history.findIndex(row => WELCOME.test(row));
  if (welcome < 0 || !history.slice(0, welcome).every(row => !row.trim())) return false;
  const folder = history[welcome + 1];
  if (!folder || !/^ {5}(?:[A-Za-z]:\\[^\p{Cc}?]*|\/[^\p{Cc}?]*|[\p{L}\p{N}._-]+)$/u.test(folder)) return false;
  return history.slice(welcome + 2).every(row => !row.trim() || /^[ \u2800-\u28ff]+$/u.test(row) || QUOTA_NOTICE.test(row));
}

/** Inspect the same editor immediately before submitting or erasing its owned line. */
export function stagedDraft(view: NudgeView, line: string): 'idle' | 'queue' | 'clear' | undefined {
  const { rows, styled } = view;
  const at = lastMatchingRow(rows, /^› /u);
  const status = lastMatchingRow(rows, MODEL_STATUS);
  if (!styled || at < 0 || view.cursor?.y !== status - 2 || rows[status - 1] !== '') return undefined;
  const hints = rows.slice(status + 1).filter(row => row.trim());
  if (hints.length > 1 || (hints[0] && hints[0] !== TAB_HINT && !BUSY_SHORTCUTS.test(hints[0]))) return undefined;
  if (!matchesDraft(styled.slice(at, status), line, view, at, true)) return undefined;
  if (hints[0] === TAB_HINT) return 'queue';
  if (completionTrailer(view, lastTurnRow(view, at))) {
    const history = rows.slice(0, at);
    if (!history.slice(lastMatchingRow(history, /^› /u) + 1).some(row => WORKING.test(row))) return 'idle';
  }
  return 'clear';
}

export function readiness(view: NudgeView): NudgeReadiness {
  const at = lastMatchingRow(view.rows, /^› /u);
  if (at < 0) return 'unknown';
  const frame = mailBox(view);
  if (!view.queueDraft && frame && !turnIsBusy(view.styled!, reading, frame.at) &&
    ruledTurn(view, frame.at, frame.footer)) {
    if (view.expectedDraft !== undefined) {
      const exact = matchBox(view, view.expectedDraft, null);
      if (exact !== undefined) return exact ? 'ready' : 'draft';
    } else if (emptyBox(view, PLACEHOLDER)) {
      return 'ready';
    }
  }
  const status = view.rows.findIndex((row, i) => i > at && MODEL_STATUS.test(row));
  const hints = view.rows.slice(status + 1).filter(row => row.trim() !== '');
  const busyFooter = status > at && hints.length <= 1 &&
    (hints.length === 0 || hints[0] === TAB_HINT || BUSY_SHORTCUTS.test(hints[0]!));
  const tab = hints[0] === TAB_HINT;
  const active = busyFooter && (tab || view.rows.slice(0, at).some(row => WORKING.test(row)));
  const editor = view.cursor;
  const queue = active && editor !== undefined && (view.expectedDraft === undefined
    ? editor.y === at && editor.x === 2 && hints[0] !== TAB_HINT
    : hints[0] === TAB_HINT && editor.y >= at && editor.y < status);
  if (view.mailbox && (view.queueDraft || !idleTurn(view, at))) {
    if (view.expectedDraft === undefined) return idlePane(view, true) !== undefined ? 'queue' : 'busy';
    if (!view.queueDraft || !queue || !tab) return 'busy';
  }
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
    placeholderInk: dimInk,
    matchesDraft,
    queueWhileBusy: queue,
    composerFramed: queue,
    status: (line, below) => (active && MODEL_STATUS.test(line.text) &&
      below.every(row => !row.text.trim() || row.text === TAB_HINT || BUSY_SHORTCUTS.test(row.text))) || isFooter(line, below),
  });
}
