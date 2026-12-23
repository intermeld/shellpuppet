import { SELECTED_OPTION_MARKER, type PromptCellRow } from '../../core/promptText.js';
import type { StyledLine } from '../../core/renderer.js';
import { stringWidth } from '../../core/stringWidth.js';
import type { NudgeView } from '../types.js';
import { hasActionBoxFooter } from './actionBox.js';
import { composerFrame } from './nudge.js';

/** A divider is a terminal column. Wide characters on its left can put it
 * at a different string offset on every row. Selection labels are not cells. */
function unmarked(text: string) {
  return text.startsWith(SELECTED_OPTION_MARKER) ? text.slice(SELECTED_OPTION_MARKER.length) : text;
}

/** On a short screen even the first row may contain the box's own bars. */
function divider(lines: readonly string[], first: number, last: number) {
  let columns = new Map<number, number[]>();
  for (let i = first; i <= last; i++) {
    const text = unmarked(lines[i]!);
    if (!text.includes('│')) return;
    const bars = new Map<number, number[]>();
    let column = 0;
    for (let start = 0; start < text.length;) {
      const bar = text.indexOf('│', start);
      if (bar < 0) break;
      column += stringWidth(text.slice(start, bar));
      const offsets = i === first ? [] : columns.get(column);
      if (offsets) {
        offsets[i] = bar + 1;
        bars.set(column, offsets);
      }
      column++;
      start = bar + 1;
    }
    if (!bars.size) return;
    columns = bars;
  }
  return columns.size === 1 ? [...columns][0] : undefined;
}

/** Read only a full-height split beside Grok's controls. A bar confined to
 * the transcript, including a column in a table or diff, is ordinary text. */
export function grokPanel(lines: readonly string[], first = 0) {
  let last = lines.length - 1;
  while (last >= first && !lines[last]!.trim()) last--;
  if (last - first < 3) return;
  const split = divider(lines, first, last);
  if (!split) return;
  const [column, offsets] = split;
  if (column <= 2) return; // Column three belongs to the transcript's own bar.
  const rows = [...lines];
  for (let i = first; i <= last; i++) {
    const text = unmarked(lines[i]!);
    rows[i] = (text === lines[i] ? '' : SELECTED_OPTION_MARKER) + text.slice(offsets[i]);
  }
  const visible = rows.slice(first, last + 1).map(unmarked);
  const approval = hasActionBoxFooter(visible) && visible.some(row => /^ {2}│ {2}\d+ \([○•●]\) /u.test(row));
  if (!approval && !composerFrame(visible)) return;

  const styled = (line: StyledLine, i: number): StyledLine => {
    const start = offsets[i];
    if (start === undefined) return line;
    // A full-width write can mark the left pane as wrapped. The transcript
    // begins afresh on the other side of each newly painted divider.
    return { text: line.text.slice(start), spans: line.spans.flatMap(span => span.to <= start ? [] :
      [{ ...span, from: Math.max(0, span.from - start), to: span.to - start }]) };
  };
  const cell = (line: PromptCellRow, i: number): PromptCellRow => offsets[i] === undefined ? line :
    { text: line.text.slice(offsets[i]), wrapped: false };
  return { rows, width: column + 1, styled, cell };
}

/** Keep text, ink, raw cells and the caret in the same editor coordinates. */
export function grokView<T extends NudgeView>(view: T): T {
  if (view.styled?.some((line, i) => line.text !== view.rows[i])) return view;
  const panel = grokPanel(view.rows);
  if (!panel) return view;
  const { cursor, viewportCols, untrimmedRow } = view;
  return { ...view, rows: panel.rows, styled: view.styled?.map(panel.styled),
    viewportCols: viewportCols === undefined ? undefined : viewportCols - panel.width,
    cursor: cursor && { ...cursor, x: cursor.x - panel.width },
    untrimmedRow: untrimmedRow && ((y: number, underline?: boolean) => {
      const line = untrimmedRow(y, underline);
      return line && panel.styled(line, y);
    }) };
}
