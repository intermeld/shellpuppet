import type { NudgeReadiness, NudgeView } from '../types.js';
import { busyHint, composer, draftInk, idleHint, ink } from './frame.js';
import type { Composer } from './frame.js';
import { panelAbove } from './panel.js';
import type { StyledLine } from '../../core/renderer.js';
import type { CursorPosition } from '../../core/types.js';
import { cursorTail, matchesTerminalWrap, matchesWrappedDraft } from '../nudgeReading.js';
import { stringWidth } from '../../core/stringWidth.js';
import { inputSpan, type InputProof } from '../structuralInput.js';

const queueTitle = /^ Queue · \d+ queued · \/queue list · Ctrl\+R collapse$/u;
// A busy Hermes can pause mid-paint for two seconds, but after ten seconds
// a hang is as hard to detect as one before the first row appears.
const repaintMs = 10_000;

/** Only this submission can reuse the panel it saw before typing.
 * The draft echo changes the screen clock. A different panel ends the proof. */
export class HermesPanel {
  private held = false;

  private constructor(private readonly initial?: readonly string[], private readonly height = 0) {}

  get changed(): boolean { return this.held; }

  static recent(lines: readonly StyledLine[], top: number, age: number): boolean {
    return age < repaintMs && panelAbove(lines, top) !== undefined;
  }

  static begin(lines: readonly StyledLine[], unchangedMs: number): HermesPanel | undefined {
    const frame = composer(lines, true);
    const first = frame && panelAbove(lines, frame.top);
    if (!frame || first === undefined) return new HermesPanel();
    if (unchangedMs < repaintMs) return;
    const rows = lines.slice(first, frame.top).map(row => JSON.stringify(row));
    return new HermesPanel(rows, frame.bottom - frame.top);
  }

  pending(lines: readonly StyledLine[], top: number, bottom: number): boolean {
    this.held ||= !this.matches(lines, top, bottom);
    return this.held;
  }

  private matches(lines: readonly StyledLine[], top: number, bottom: number): boolean {
    if (!this.initial) return panelAbove(lines, top) === undefined;
    const start = top - this.initial.length;
    // Only growth of this editor can push the first rows out of view.
    // The remaining rows may be too few to recognise as a panel on their own.
    if (start < 0) {
      if (bottom - top - this.height < -start) return false;
    } else if (panelAbove(lines, top) !== start) return false;
    for (let i = Math.max(0, start); i < top; i++) {
      if (JSON.stringify(lines[i]) !== this.initial[i - start]) return false;
    }
    return true;
  }
}

function editor(view: NudgeView, allowCompletion = false) {
  const lines = view.styled;
  if (!lines) return;
  const frame = composer(lines, allowCompletion);
  if (!frame) return;
  const pending = view.pendingPanel?.(frame.top, frame.bottom) ??
    HermesPanel.recent(lines, frame.top, view.unchangedMs ?? 0);
  return pending ? undefined : frame;
}

export function idleMailRetryRows(view: NudgeView) {
  const frame = editor(view);
  return frame?.busy ? undefined : frame;
}

export function confirmQueued(view: NudgeView): boolean {
  const frame = editor(view);
  return frame?.busy === true && view.rows[frame.first] === busyHint &&
    view.rows.slice(0, frame.top).some(row => queueTitle.test(row));
}

/** Check the same editor before typing and when the command is echoed. */
function inputFrame(view: NudgeView) {
  return editor(view, !view.mailbox && (view.proveDraft || view.whenBusy === undefined));
}

/** The status row is Hermes's other resting place for an idle insertion cursor. */
export function inputProof(view: NudgeView, frame = inputFrame(view)): InputProof {
  if (!frame || (frame.busy && view.reminderDisplacement !== true)) return { reason: 'frame', busy: !!frame };
  if (view.styled?.some((line, i) => line.text !== view.rows[i]) ||
      (view.viewportCols !== undefined && stringWidth(view.rows[frame.bottom]!) > view.viewportCols)) {
    return { reason: 'viewport', busy: false };
  }
  const status = frame.bottom + 1;
  const resting = view.cursor?.y === status && view.rows[status]?.startsWith(' ☤ ');
  const caret = resting ? { x: 2, y: frame.first } : view.cursor;
  const proof = inputSpan(view, frame, frame.busy, caret, frame.busy ? 4 : 2, 0);
  if (resting && proof.span && !proof.span.trimmedContent && !view.cursorHidden && !frame.busy &&
      frame.first + 1 === frame.bottom && view.styled && idleHint(view.styled[frame.first]!) &&
      !view.rows.slice(status + 1).some(row => row.trim())) {
    proof.idleCursorRow = status;
  }
  return proof;
}

/** The progress caption and clocks animate independently of the input widget. */
export function composerBlock(rows: readonly string[], cursor?: CursorPosition): string {
  if (rows.at(-3) !== busyHint) return JSON.stringify([rows, cursor]);
  const title = rows.find(row => queueTitle.test(row));
  return JSON.stringify([busyHint, rows.at(-2), rows.at(-4)?.match(/─+ ([^─]+) ─$/u)?.[1],
    rows.at(-1)?.includes('enter interrupt'), title, cursor]);
}

/** Both the painted rules and the insertion point belong to this input widget. */
function exactDraft(view: NudgeView, lines: readonly StyledLine[], frame: Composer): boolean {
  const cursor = view.cursor;
  const last = frame.bottom - 1;
  if (cursor?.y !== last || view.expectedDraft === undefined) return false;
  const prefix = frame.busy ? 4 : 2;
  const pieces: string[] = [];
  for (let i = frame.first; i <= last; i++) {
    const row = lines[i]!;
    const from = i === frame.first ? prefix : 0;
    if (row.text.length > from && !ink(row, from, row.text.length, s => draftInk(s, frame.busy))) return false;
    if (i === last && cursor.x < stringWidth(row.text)) return false;
    pieces.push((i === last ? cursorTail(row.text, cursor.x) : row.text).slice(from));
  }
  const width = stringWidth(lines[frame.bottom]!.text);
  const terminal = matchesTerminalWrap(lines.slice(frame.first, frame.bottom), view.expectedDraft, prefix, cursor.x);
  if (terminal !== undefined) return terminal;
  if (matchesWrappedDraft(pieces, view.expectedDraft, width, width - prefix)) return true;
  // A trimmed boundary can hide a space. Require every continued row to fill
  // the viewport with visible text and the cursor to follow the visible tail.
  const cols = view.viewportCols;
  return cols === width + 1 && cursor.x === stringWidth(lines[last]!.text) &&
    pieces.slice(0, -1).every((piece, i) => stringWidth(piece) === (i === 0 ? cols - prefix : cols)) &&
    pieces.join('') === view.expectedDraft;
}

export function readiness(view: NudgeView): NudgeReadiness {
  const lines = view.styled;
  if (!lines || lines.length !== view.rows.length || lines.some((l, i) => l.text !== view.rows[i])) return 'unknown';
  const frame = inputFrame(view);
  if (!frame) return 'unknown';
  const first = lines[frame.first]!;
  if (frame.busy) {
    if (view.reminderDisplacement === true && view.whenBusy === 'queue' && view.expectedDraft === undefined &&
      (first.text !== busyHint || frame.bottom !== frame.first + 1) &&
      ink(first, 4, first.text.length, s => draftInk(s, true))) return 'draft';
    if (lines.some(line => queueTitle.test(line.text))) return 'busy';
    if (view.expectedDraft !== undefined) return view.queueDraft && exactDraft(view, lines, frame) ? 'ready' : 'busy';
    if (view.cursor?.y !== frame.first || view.cursor.x !== 4 || frame.bottom !== frame.first + 1 ||
        first.text !== busyHint || !ink(first, 0, first.text.length, s => s.fg === '#b8860b' && s.italic)) return 'busy';
    return 'queue';
  }
  if (view.queueDraft) return 'unknown';
  const proof = inputProof(view, frame);
  if (!proof.span) return proof.reason === 'cursor' ? 'input-box-cursor-outside' : 'unknown';
  if (view.expectedDraft !== undefined) return exactDraft(view, lines, frame) ? 'ready' : 'draft';
  if (frame.bottom !== frame.first + 1) return 'draft';
  const { x } = proof.span.cursor;
  const body = first.text.slice(2);
  if (body === '') return x > 2 ? 'draft' : 'unknown';
  if (x === 2 && idleHint(first)) return 'ready';
  return ink(first, 2, first.text.length, s => draftInk(s, false)) ? 'draft' : 'unknown';
}
