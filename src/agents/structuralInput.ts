import type { StyledLine } from '../core/renderer.js';
import { stringWidth } from '../core/stringWidth.js';
import type { NudgeView } from './types.js';

/** A failed proof is retained separately from the public nudge reason. */
export type InputProofFailure = 'viewport' | 'frame' | 'ink' | 'marker' | 'continuation' |
  'cursor' | 'competing-widget';

export interface OwnedInputSpan {
  frame: { top: number; bottom: number };
  marker: { row: number; column: number };
  editable: { row: number; from: number; to: number }[];
  cursor: { x: number; y: number };
  occupied: boolean;
  trimmedContent: boolean;
}

export interface InputProof {
  span?: OwnedInputSpan;
  /** A recognised resting row outside the editable area, only before typing. */
  idleCursorRow?: number;
  reason?: InputProofFailure;
  busy: boolean;
  competing?: { row: number; kind: 'dialog' | 'input' | 'turn' };
}

export interface FramedInputLayout {
  top: (line: string) => boolean;
  bottom: (line: string) => boolean;
  marker: RegExp;
  markerWidth: number;
  allowUnequalWidth?: boolean;
  ink: (line: StyledLine) => boolean;
  busy: (line: string) => boolean;
  continuation?: (line: StyledLine) => boolean;
  caret?: (view: NudgeView, first: number, bottom: number) => { x: number; y: number } | undefined;
}

/** Compare rule cells across both edges of one frame, excluding any label. */
export function matchingRuleInk() {
  let first: StyledLine['spans'][number] | undefined;
  return (line: StyledLine, allowDefault = false) => {
    if (!line.spans.length) return true;
    for (const { index } of line.text.matchAll(/[┌╭┐╮└╰┘╯─━]/gu)) {
      const cell = line.spans.find(span => span.from <= index && index < span.to);
      if (allowDefault && cell?.fg === null && cell.bg === null &&
        !cell.bold && !cell.dim && !cell.italic && !cell.inverse) continue;
      first ??= cell;
      if (!cell || cell.inverse || cell.fg !== first?.fg || cell.bg !== first.bg) return false;
    }
    return true;
  };
}

/** Some editors paint one reverse-video insertion cell independently of the terminal cursor. */
export function paintedCaret(view: NudgeView, first: number, bottom: number) {
  let found: { x: number; y: number } | undefined;
  for (let y = first; y < bottom; y++) {
    const line = view.untrimmedRow?.(y, true) ?? view.styled?.[y];
    if (!line) continue;
    for (const span of line.spans) {
      if (!span.inverse) continue;
      if (found || span.to - span.from !== 1 || line.text.slice(span.from, span.to) !== ' ') return;
      found = { x: stringWidth(line.text.slice(0, span.from)), y };
    }
  }
  return found;
}

/** A later box, complete editor or transcript answer can supersede an older region. */
export function laterWidget(rows: readonly string[], after: number, bareTurn = true): InputProof['competing'] {
  for (let row = after + 1; row < rows.length; row++) {
    const text = rows[row]!.trimEnd();
    const opening = /(^|\s)([╭┌])[─━═]{2,}/u.exec(text);
    if (opening) return { row, kind: 'dialog' };
    if (!bareTurn) continue;
    if (/^── Voice input \(Alt\+V to start\) ─+$/u.test(text) &&
      /^❯(?:[ \u00a0]|$)/u.test(rows[row + 1] ?? '') &&
      rows.slice(row + 2).some(lower => /^─{10,}$/u.test(lower) &&
        stringWidth(lower) === stringWidth(text))) return { row: row + 1, kind: 'input' };
    if (/^[●◆] \S/u.test(text)) return { row, kind: 'turn' };
  }
  return undefined;
}

/** OpenCode and MiMo close a reply with the mode, model and elapsed time. */
export const COMPLETED_REPLY = /^ {5}(?:▣ {2})?[^\s·][^·]* · [^·]+ · \d+(?:\.\d+)?\p{L}+(?:\s|$)/u;

/** A reply can end with an indented example before its completion footer. */
export function laterCompletedReply(rows: readonly string[], after: number, trailer = COMPLETED_REPLY):
  { first: number; footer: number } | undefined {
  for (let footer = rows.length - 1; footer > after + 1; footer--) {
    if (!trailer.test(rows[footer]!)) continue;
    let first = footer - 1;
    while (first > after && (!rows[first]!.trim() || /^ {6}/u.test(rows[first]!))) first--;
    if (first > after && /^ {5}[^\s▣]/u.test(rows[first]!)) return { first, footer };
  }
  return undefined;
}

/** Opaque status and dialogs do not make a menu historical. */
export function menuIsHistorical(rows: readonly string[], after: number): boolean {
  let row = after;
  for (;;) {
    const later = laterWidget(rows, row);
    if (!later) return false;
    if (later.kind !== 'dialog') return true;
    row = later.row;
  }
}

/** Text geometry is shared with prompt masking, which receives no terminal cursor. */
export function readFrameGeometry(rows: readonly string[],
  layout: Pick<FramedInputLayout, 'top' | 'bottom' | 'marker' | 'allowUnequalWidth'>, viewportCols?: number):
  { frame: { top: number; first: number; bottom: number } } | { reason: 'marker' | 'frame' } {
  let foundCandidate = false;
  for (let row = rows.length - 1; row > 0; row--) {
    if (!layout.marker.test(rows[row]!) || !layout.top(rows[row - 1] ?? '')) continue;
    foundCandidate = true;
    const bottom = rows.findIndex((line, index) => index > row && layout.bottom(line));
    if (bottom < 0 || (!layout.allowUnequalWidth && stringWidth(rows[row - 1]!) !== stringWidth(rows[bottom]!)) ||
        (viewportCols !== undefined && (stringWidth(rows[bottom]!) < viewportCols - 1 ||
          stringWidth(rows[bottom]!) > viewportCols))) continue;
    return { frame: { top: row - 1, first: row, bottom } };
  }
  return { reason: foundCandidate || rows.some(row => layout.marker.test(row)) ? 'frame' : 'marker' };
}

/** A result reader has no cursor, so it can claim only the latest painted frame. */
export function framedResultComposer(lines: readonly StyledLine[], index: number,
  layout: Pick<FramedInputLayout, 'top' | 'bottom' | 'marker' | 'ink'>,
  laterTurn: RegExp, laterMenu?: RegExp): boolean | undefined {
  const rows = lines.map(line => line.text);
  if (!rows.some((row, at) => layout.marker.test(row) && layout.top(rows[at - 1] ?? ''))) return;
  const geometry = readFrameGeometry(rows, layout);
  if ('reason' in geometry) return false;
  const { top, first, bottom } = geometry.frame;
  if (index !== first || !layout.ink(lines[top]!) || !layout.ink(lines[bottom]!)) return false;
  return !rows.slice(bottom + 1).some(row => laterTurn.test(row) || laterMenu?.test(row)) &&
    laterWidget(rows, bottom, false) === undefined;
}

/** Read one viewport. Unknown rows outside the frame carry no negative evidence. */
export function readFramedInput(view: NudgeView, layout: FramedInputLayout): InputProof {
  let busy = view.rows.some(layout.busy);
  const failed = (reason: InputProofFailure): InputProof => ({ reason, busy });
  const { rows, styled } = view;
  if (styled && (styled.length !== rows.length || styled.some((line, i) => line.text !== rows[i]))) {
    return failed('viewport');
  }
  const geometry = readFrameGeometry(rows, layout, view.viewportCols);
  if ('reason' in geometry) return failed(geometry.reason);
  const { first: candidate, bottom } = geometry.frame;
  const olderTurn = rows.slice(0, candidate).map(row => /^❯[ \u00a0]\S/u.test(row)).lastIndexOf(true);
  if (olderTurn >= 0) busy = rows.slice(olderTurn + 1).some(layout.busy);
  if (styled && (!layout.ink(styled[candidate - 1]!) || !layout.ink(styled[bottom]!))) return failed('ink');
  const competing = laterWidget(rows, bottom, false);
  if (competing) return { reason: 'competing-widget', busy, competing };
  for (let row = candidate + 1; row < bottom; row++) {
    const line = styled?.[row] ?? { text: rows[row]!, spans: [] };
    if (line.text.trim() && !(layout.continuation?.(line) ?? /^ {2}\S/u.test(line.text))) {
      return failed('continuation');
    }
    if (layout.marker.test(line.text)) return failed('continuation');
  }
  const caret = layout.caret ? layout.caret(view, candidate, bottom) : view.cursor;
  return inputSpan(view, geometry.frame, busy, caret, layout.markerWidth, 2, layout.marker);
}

/** Prove the caret against the editor's own left margin on each row. */
export function inputSpan(view: NudgeView, { first, bottom }: { first: number; bottom: number },
  busy: boolean, caret: NudgeView['cursor'], markerColumn: number, continuation: number, marker?: RegExp): InputProof {
  const { rows } = view;
  const width = stringWidth(rows[first - 1]!);
  const margin = (row: number) => row === first ? markerColumn : continuation;
  if (!caret || caret.y < first || caret.y >= bottom || caret.x > width ||
      caret.x < margin(caret.y)) return { reason: 'cursor', busy };
  // Content trimmed from a styled row belongs to the draft. The frame and
  // caret remain valid, but the visible text alone cannot prove an exact line.
  let trimmedContent = false;
  for (let row = first; row < bottom; row++) {
    const cells = view.untrimmedRow?.(row);
    if (!cells) continue;
    const visible = rows[row]!;
    if (!cells.text.startsWith(visible) || (row === caret.y && caret.x > stringWidth(cells.text))) {
      return { reason: 'viewport', busy };
    }
    const start = row === first ? Math.max(markerColumn, visible.length) : visible.length;
    if (start > visible.length && marker && !marker.test(cells.text.slice(0, start))) return { reason: 'marker', busy };
    if (/[^ ]/u.test(cells.text.slice(start))) trimmedContent = true;
  }
  return { busy, span: {
    frame: { top: first - 1, bottom }, marker: { row: first, column: markerColumn },
    editable: Array.from({ length: bottom - first }, (_, offset) => ({
      row: first + offset, from: margin(first + offset), to: width,
    })),
    cursor: caret,
    trimmedContent,
    occupied: trimmedContent || rows[first]!.slice(markerColumn).trim() !== '' ||
      rows.slice(first + 1, bottom).some(row => row.trim() !== ''),
  } };
}
