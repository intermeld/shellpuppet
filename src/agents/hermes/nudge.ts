import type { NudgeReadiness, NudgeView } from '../types.js';
import { busyHint, composer, CREAM, ink } from './frame.js';
import type { Composer } from './frame.js';
import type { CellStyle, StyledLine } from '../../core/renderer.js';
import type { CursorPosition } from '../../core/types.js';
import { stringWidth } from '../../core/stringWidth.js';

const queueTitle = /^ Queue · \d+ queued · \/queue list · Ctrl\+R collapse$/u;

export function mailboxLine(view: NudgeView, full: string, ids: readonly string[], messageWidth?: number, messageLine = full): string {
  const { cursor, viewportCols } = view;
  if (!cursor || viewportCols === undefined) return messageLine;
  // Hermes reserves the last column. A painted rule can lag behind a resize.
  const room = viewportCols - 1 - cursor.x;
  if ((messageWidth ?? stringWidth(messageLine)) > room && ids.every(id => /^m[0-9]+$/u.test(id))) {
    const pronoun = ids.length === 1 ? 'it' : 'them';
    const compact = `[ShellPuppet] ${ids.join(', ')} waiting: read ${pronoun} with session_inbox`;
    if (stringWidth(compact) <= room) return compact;
  }
  if (full === messageLine) return messageLine;
  // A space at the hard wrap can disappear from the painted draft.
  const frame = view.styled && composer(view.styled);
  const rule = frame && view.rows[frame.bottom];
  return rule && stringWidth(full) <= Math.min(room, stringWidth(rule) - cursor.x) ? full : messageLine;
}

function draftInk(s: CellStyle, busy: boolean): boolean {
  return (s.fg === null || (!busy && s.fg === CREAM)) && !s.bold && !s.dim && !s.italic && !s.inverse;
}

export function confirmQueued(view: NudgeView): boolean {
  const frame = view.styled && composer(view.styled);
  return frame?.busy === true && view.rows[frame.first] === busyHint &&
    view.rows.slice(0, frame.top).some(row => queueTitle.test(row));
}

/** The progress caption and clocks animate independently of the input widget. */
export function composerBlock(rows: readonly string[], cursor?: CursorPosition): string {
  if (rows.at(-3) !== busyHint) return JSON.stringify([rows, cursor]);
  const title = rows.find(row => queueTitle.test(row));
  return JSON.stringify([busyHint, rows.at(-2), rows.at(-4)?.match(/─+ ([^─]+) ─$/u)?.[1],
    rows.at(-1)?.includes('enter interrupt'), title, cursor]);
}

/** Join only physical wraps. Padding at a soft wrap and spaces before the cursor belong to the draft. */
function exactDraft(view: NudgeView, lines: readonly StyledLine[], frame: Composer): boolean {
  const cursor = view.cursor;
  const last = frame.bottom - 1;
  if (cursor?.y !== last || view.expectedDraft === undefined) return false;
  const physical = view.untrimmedRow?.(last);
  let tail = lines[last]!.text;
  if (physical) {
    const width = view.untrimmedRow?.(frame.bottom)?.text.length;
    if (!width || cursor.x > width) return false;
    const end = physical.text.length - (width - cursor.x);
    if (end < tail.length || physical.text.slice(end).trim() !== '') return false;
    tail = physical.text.slice(0, end);
  } else if (!/^[\x20-\x7e❯]*$/u.test(tail) || cursor.x !== tail.length) {
    return false;
  }
  let text = '';
  for (let i = frame.first; i <= last; i++) {
    const row = lines[i]!;
    const from = i === frame.first ? (frame.busy ? 4 : 2) : 0;
    if (row.text.length > from && !ink(row, from, row.text.length, s => draftInk(s, frame.busy))) return false;
    text += (i === last ? tail : row.text + ' '.repeat(row.wrapPadding ?? 0)).slice(from);
  }
  return text === view.expectedDraft;
}

export function readiness(view: NudgeView): NudgeReadiness {
  const lines = view.styled;
  if (!lines || lines.length !== view.rows.length || lines.some((l, i) => l.text !== view.rows[i])) return 'unknown';
  const frame = composer(lines);
  if (!frame) return 'unknown';
  const first = lines[frame.first]!;
  if (frame.busy) {
    if (lines.some(line => queueTitle.test(line.text))) return 'busy';
    if (view.expectedDraft !== undefined) return view.queueDraft && exactDraft(view, lines, frame) ? 'ready' : 'busy';
    if (view.cursor?.y !== frame.first || view.cursor.x !== 4 || frame.bottom !== frame.first + 1 ||
        first.text !== busyHint || !ink(first, 0, first.text.length, s => s.fg === '#b8860b' && s.italic)) return 'busy';
    return 'queue';
  }
  if (!frame.idle || view.queueDraft) return 'unknown';
  if (view.expectedDraft !== undefined) return exactDraft(view, lines, frame) ? 'ready' : 'draft';
  if (frame.bottom !== frame.first + 1) return 'draft';
  if (view.cursor?.y !== frame.first) return 'unknown';
  const body = first.text.slice(2);
  if (body === '') return view.cursor.x > 2 ? 'draft' : 'unknown';
  if (view.cursor.x === 2 && ['#888888', '#b8860b'].some(fg =>
    ink(first, 2, first.text.length, s => s.fg === fg && s.italic && !s.bold && !s.dim && !s.inverse))) return 'ready';
  return ink(first, 2, first.text.length, s => draftInk(s, false)) ? 'draft' : 'unknown';
}
