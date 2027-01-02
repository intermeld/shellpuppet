import type { StyledLine } from '../core/renderer.js';
import { columnOffset, stringWidth } from '../core/stringWidth.js';
import type { NudgeView } from './types.js';

/** The last bar foot and its aligned gutter in a single viewport. */
export function barFrame(view: NudgeView, agent = 'opencode'): { foot: number; gutter: string; end: number } | null {
  if (view.styled !== undefined && (view.styled.length !== view.rows.length ||
    view.styled.some((line, index) => line.text !== view.rows[index]))) return null;
  for (let i = view.rows.length - 1; i >= 0; i--) {
    const match = (agent === 'mimo' ? /^(.*?)╹▀{8,}/u : /^( *)╹▀{8,}/u).exec(view.rows[i]!);
    if (match !== null) return i < 4 ? null : {
      foot: i, gutter: ' '.repeat(stringWidth(match[1]!)) + '┃', end: stringWidth(match[0]),
    };
  }
  return null;
}

/** Keep a glyph whose first cell is inside the conversation, even when
 * its second cell crosses the edge. Discard padding up to the sidebar. */
export function barHistoryText(text: string, end: number): string {
  let cut = columnOffset(text, end);
  if (cut < text.length && stringWidth(text.slice(0, cut)) < end) cut = columnOffset(text, end + 1);
  return text.slice(0, cut).trimEnd();
}

/** Style spans use string offsets, including any marks on the last glyph. */
export function barHistoryLine(line: StyledLine, end: number): StyledLine {
  const text = barHistoryText(line.text, end);
  if (text === line.text) return line;
  return { text, spans: line.spans.filter(span => span.from < text.length)
    .map(span => ({ ...span, to: Math.min(span.to, text.length) })) };
}
