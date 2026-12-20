import type { StyledLine } from '../core/renderer.js';
import { stringWidth } from '../core/stringWidth.js';
import type { NudgeView } from './types.js';

/** A failed proof is retained separately from the public nudge reason. */
export type InputProofFailure = 'viewport' | 'frame' | 'ink' | 'marker' | 'continuation' | 'repaint' |
  'cursor' | 'competing-widget';

export interface OwnedInputSpan {
  frame: { top: number; bottom: number };
  marker: { row: number; column: number };
  editable: { row: number; from: number; to: number }[];
  cursor: { x: number; y: number };
  occupied: boolean;
}

export interface InputProof {
  span?: OwnedInputSpan;
  reason?: InputProofFailure;
  busy: boolean;
  competing?: { row: number; kind: 'dialog' | 'input' | 'turn' };
}

export interface FramedInputLayout {
  top: (line: string) => boolean;
  bottom: (line: string) => boolean;
  marker: RegExp;
  markerWidth: number;
  ink: (line: StyledLine) => boolean;
  busy: (line: string) => boolean;
  continuation?: (line: StyledLine) => boolean;
  caret?: (view: NudgeView, first: number, bottom: number) => { x: number; y: number } | undefined;
  repaint?: (rows: readonly string[], bottom: number) => boolean;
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

/** Only a drawn input or dialog, or a new transcript turn, can supersede a frame. */
export function laterWidget(rows: readonly string[], after: number, bareTurn = true,
  styled?: readonly StyledLine[], cursor?: { x: number; y: number }): InputProof['competing'] {
  const highlighted = (row: number) => {
    const text = rows[row]!.trimEnd();
    const first = text.search(/\S/u);
    if (first < 0) return false;
    for (let index = first; index < text.length; index++) {
      if (!styled?.[row]?.spans.some(span => span.from <= index && span.to > index &&
        (span.inverse || span.bg !== null))) return false;
    }
    return true;
  };
  const ownFooter = (row: number) => {
    const text = rows[row] ?? '';
    // These rows follow an editor or an approval's lower rule. Their control
    // glyphs or section separators make them footer ink, never option text.
    return row <= after + 4 && (/^ {2}(?:⏵|⏸|\?|←|↓)/u.test(text) ||
      /^ {2}\S.*(?: · \S+){2,}/u.test(text));
  };
  const option = (row: number): { indent: number; selected: boolean; glyph?: string } | undefined => {
    const text = rows[row]?.trimEnd() ?? '';
    if (!text || ownFooter(row) || /^[─━═└╰]/u.test(text.trimStart())) return;
    const marked = /^(\s*)([>❯⟩›])([ \u00a0]+)(\S.*)$/u.exec(text);
    if (marked) return { indent: marked[1]!.length + 1 + marked[3]!.length,
      selected: true, glyph: marked[2] };
    const plain = /^(\s+)(\S.*)$/u.exec(text);
    if (!plain) return;
    return { indent: plain[1]!.length, selected: highlighted(row) };
  };
  const choiceAt = (row: number) => {
    const selected = option(row);
    if (!selected?.selected) return false;
    const adjacent = [row - 1, row + 1].filter(next => next > after && next < rows.length)
      .map(next => ({ row: next, option: option(next) }))
      .filter((item): item is { row: number; option: NonNullable<ReturnType<typeof option>> } =>
        item.option !== undefined && item.option.indent === selected.indent && !item.option.selected);
    if (adjacent.length === 0) return false;
    // A prompt-shaped custom status row can follow another status row before
    // the agent's footer. It is not a selector merely because indents align.
    if (selected.glyph === '❯' && adjacent.every(item => item.row < row) &&
      !/^\s*❯\s+\d+\./u.test(rows[row]!)) return false;
    return true;
  };
  for (let row = after + 1; row < rows.length; row++) {
    const text = rows[row]!.trimEnd();
    const opening = /(^|\s)([╭┌])[─━═]{2,}/u.exec(text);
    if (opening) {
      return { row: cursor && cursor.y >= row ? cursor.y : row, kind: 'dialog' };
    }
    const numbered = /^(\s*)([1-9]\d*)\. \S/u.exec(text);
    const nextNumbered = /^(\s*)[1-9]\d*\. \S/u.exec(rows[row + 1] ?? '');
    if (numbered && cursor && cursor.y >= row && cursor.y <= row + 1 &&
      nextNumbered?.[1] === numbered[1]) {
      return { row: cursor.y, kind: 'dialog' };
    }
    if (choiceAt(row)) {
      return { row, kind: 'dialog' };
    }
    if (/^[●◆] \S/u.test(text) || (bareTurn && /^❯[ \u00a0]\S/u.test(text))) return { row, kind: 'turn' };
    if (bareTurn && /^❯(?:[ \u00a0]|$)/u.test(text)) {
      return { row, kind: 'input' };
    }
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
  layout: Pick<FramedInputLayout, 'top' | 'bottom' | 'marker'>, viewportCols?: number):
  { frame: { top: number; first: number; bottom: number } } | { reason: 'marker' | 'frame' } {
  let first = -1;
  for (let row = rows.length - 1; row > 0; row--) {
    if (layout.marker.test(rows[row]!) && layout.top(rows[row - 1] ?? '')) { first = row; break; }
  }
  if (first < 0) return { reason: rows.some(row => layout.marker.test(row)) ? 'frame' : 'marker' };
  let bottom = -1;
  for (let row = first + 1; row < rows.length; row++) {
    if (layout.bottom(rows[row]!)) { bottom = row; break; }
  }
  if (bottom < 0 || stringWidth(rows[first - 1]!) !== stringWidth(rows[bottom]!) ||
      (viewportCols !== undefined && (stringWidth(rows[bottom]!) < viewportCols - 1 ||
        stringWidth(rows[bottom]!) > viewportCols))) return { reason: 'frame' };
  return { frame: { top: first - 1, first, bottom } };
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
  const competing = laterWidget(rows, bottom, false, styled, view.cursor);
  if (competing) return { reason: 'competing-widget', busy, competing };
  if (layout.repaint?.(rows, bottom)) return failed('repaint');
  for (let row = candidate + 1; row < bottom; row++) {
    const line = styled?.[row] ?? { text: rows[row]!, spans: [] };
    if (line.text.trim() && !(layout.continuation?.(line) ?? /^ {2}\S/u.test(line.text))) {
      return failed('continuation');
    }
    if (layout.marker.test(line.text)) return failed('continuation');
  }
  const caret = layout.caret ? layout.caret(view, candidate, bottom) : view.cursor;
  const markerColumn = layout.markerWidth;
  if (!caret || caret.y < candidate || caret.y >= bottom || caret.x < markerColumn ||
      caret.x > stringWidth(rows[candidate - 1]!) ||
      (caret.y > candidate && caret.x < 2)) return failed('cursor');
  const physical = view.untrimmedRow?.(caret.y);
  if (physical && (physical.text.trimEnd() !== rows[caret.y] || caret.x > stringWidth(physical.text))) {
    return failed('viewport');
  }
  return { busy, span: {
    frame: { top: candidate - 1, bottom }, marker: { row: candidate, column: markerColumn },
    editable: Array.from({ length: bottom - candidate }, (_, offset) => ({
      row: candidate + offset, from: offset === 0 ? markerColumn : 2,
      to: stringWidth(rows[candidate - 1]!),
    })),
    cursor: caret,
    occupied: rows[candidate]!.slice(markerColumn).trim() !== '' ||
      rows.slice(candidate + 1, bottom).some(row => row.trim() !== ''),
  } };
}
