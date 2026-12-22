import type { StyledLine } from '../../core/renderer.js';
import { stringWidth } from '../../core/stringWidth.js';
import type { NudgeView } from '../types.js';
import { draftWords } from './lineBreaks.js';
import { matchesTerminalWrap, matchesWrappedDraft } from '../nudgeReading.js';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Pack the next piece if it fits. Spaces at a soft break hang off the preceding row. */
function* wrappedRows(words: readonly string[], width: number): Generator<string> {
  let row = '';
  let cells = 0;
  for (const word of words) {
    const ink = word.replace(/ +$/u, '');
    const inkWidth = stringWidth(ink);
    if (row && cells + inkWidth > width) {
      yield row.replace(/ +$/u, '');
      row = '';
      cells = 0;
    }
    if (inkWidth > width) {
      for (const { segment } of graphemes.segment(ink)) {
        const glyphWidth = stringWidth(segment);
        if (cells > 0 && cells + glyphWidth > width) {
          yield row;
          row = '';
          cells = 0;
        }
        row += segment;
        cells += glyphWidth;
      }
    } else {
      row += ink;
      cells += inkWidth;
    }
    row += word.slice(ink.length);
    cells += word.length - ink.length;
  }
  yield row;
}

export function matchesDraft(rows: readonly StyledLine[], expected: string, view: NudgeView, at: number,
  requireEnd = false, layout: 'ruled' | 'unruled' = 'unruled'): boolean {
  if (!expected) return false;
  const words = draftWords(expected);
  let count = rows.length;
  while (count > 1 && rows[count - 1]!.text.trim() === '') count--;
  // Two cells for the prompt or continuation indent, one for the right margin.
  const width = (view.viewportCols ?? 0) - 3;
  // For wide text outside the line-break table, require the live insertion
  // point and a measured cell or word wrap. Keep the native layout for the
  // repertoire whose punctuation and hanging-space rules are known.
  if (!words && (!view.cursor || !Array.from(expected).some(ch => stringWidth(ch) > 1))) return false;
  if (count === 1) {
    if (rows[0]?.text !== '› ' + expected || (width > 0 && stringWidth(expected) > width)) return false;
  } else {
    if (width < 1) return false;
    const input = rows.slice(0, count);
    // Only an uncontested paste can account for a typed space after the
    // indent on a hard break in older Codex. Check its exact cells below.
    if (input.slice(1).some(row => /^ {3}/u.test(row.text) &&
      (layout === 'ruled' || (!row.wrapped && !view.mailBodyUncontested)))) return false;
    const cursor = view.cursor;
    const atEnd = cursor?.y === at + count - 1 && cursor.x === stringWidth(input[count - 1]!.text);
    const physical = layout === 'unruled' && atEnd && input[0]!.text.startsWith('› ') &&
      matchesTerminalWrap(input, expected, 2, cursor.x);
    const pieces = input.map(row => row.text.slice(2));
    const native = words && [...wrappedRows(words, width)];
    if (!physical && !input.every((row, i) => row.text.startsWith(i ? '  ' : '› '))) return false;
    if (!physical && (!native || native.length !== count || !native.every((piece, i) => pieces[i] === piece))) {
      if (!atEnd) return false;
      // Punctuation in the native repertoire keeps its measured word breaks.
      // A second layout is possible when the editor explicitly fills its cells.
      if (!matchesWrappedDraft(pieces, expected, width, width, words ? 'cells' : 'cells-or-words')) return false;
    }
  }
  // A cursor beyond the visible draft can reveal trailing spaces or a newline.
  // Codex gives a completely full final row an empty row for its insertion point.
  const last = at + count - 1;
  const end = stringWidth(rows[count - 1]!.text);
  const full = end === width + 2;
  // Only the unruled footer has a spacer in addition to any insertion row.
  if (rows.length - count > Number(full) + Number(layout === 'unruled')) return false;
  const cursor = view.cursor;
  if (requireEnd && !(cursor?.y === last && cursor.x === end) &&
    !(full && cursor?.y === last + 1 && cursor.x === 2)) return false;
  if (cursor && cursor.y >= last) {
    if (cursor.y === last) {
      if (cursor.x > end) return false;
    } else if (!full || cursor.y !== last + 1 || cursor.x !== 2) return false;
  }
  // A transcript copy is distinguishable from the selected editor only while
  // its cursor is at the end of this editor. A menu or another field can leave
  // the same text painted below a completed turn without owning its focus.
  let earlierCopy = false;
  for (let i = 0; i < at; i++) {
    if (view.rows[i] !== rows[0]!.text || i + count > at ||
      !rows.slice(1, count).every((line, n) => line.text === view.rows[i + n + 1])) continue;
    if (view.rows.slice(i + count, at).every((between) => between.trim() === '')) return false;
    earlierCopy = true;
  }
  return !earlierCopy || (cursor?.y === last && cursor.x === end);
}
