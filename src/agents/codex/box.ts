import type { StyledLine } from '../../core/renderer.js';
import { isSlashDraft } from '../input.js';
import { bodyStyles, turnIsBusy } from '../nudgeReading.js';
import type { NudgeView } from '../types.js';
import { matchesDraft } from './draft.js';
import { reading } from './reading.js';

export const pastePlaceholder = /^› (\[Pasted Content (?<chars>\d+(?:,\d{3})*) chars\])\s*$/u;
const model = /^ {2}GPT-\S+ (?:default|minimal|low|medium|x?high)(?: fast)? +· +\S/iu;
const shortcuts = /^ {2}(?:← for agents · )?\? for shortcuts(?: +⚠ \d+ warnings? · f2 to view)?$/u;

function rule(row: StyledLine | undefined, cols: number | undefined): boolean {
  const ink = row?.spans[0];
  return row !== undefined && row.text.length === cols && /^─+$/u.test(row.text) &&
    row.spans.length === 1 && ink?.from === 0 && ink.to === cols && (ink.fg === '#808080' || ink.fg === 'p8');
}

// ConPTY can mark every separately painted row after a full-width rule as wrapped.
function box(view: NudgeView) {
  const { styled, viewportCols } = view;
  if (!styled) return undefined;
  let at = styled.length - 1;
  while (at >= 0 && !(rule(styled[at - 1], viewportCols) && /^›(?: |$)/u.test(styled[at]!.text))) at--;
  if (at < 0) return undefined;
  const end = styled.findIndex((row, i) => i > at && rule(row, viewportCols));
  const footer = end < 0 ? [] : styled.slice(end + 1).filter(row => row.text.trim());
  const focused = end > at && view.cursor !== undefined && view.cursor.y >= at && view.cursor.y < end &&
    footer.length <= 2 && footer.every((row, i) =>
      (i === 0 && model.test(row.text)) || (i === footer.length - 1 && shortcuts.test(row.text)));
  return { at, end, focused };
}

export function boxVisible(view: NudgeView): boolean {
  return box(view)?.focused === true;
}

/** The focused ruled editor is empty only with Codex's exact dim placeholder. */
export function emptyBox(view: NudgeView, placeholder: string): boolean {
  const frame = box(view);
  const lines = view.styled;
  if (!frame?.focused || !lines || frame.end !== frame.at + 1 ||
    view.cursor?.y !== frame.at || view.cursor.x !== 2 || view.cursorHidden === true ||
    view.rows.length !== lines.length || lines.some((line, i) => line.text !== view.rows[i])) return false;
  const footer = lines.slice(frame.end + 1).filter(line => line.text.trim());
  if (footer.length === 0 ? frame.end !== lines.length - 1 :
    lines[frame.end + 1] !== footer[0] || !model.test(footer[0]!.text)) return false;
  const editor = lines[frame.at]!;
  const above = lines[frame.at - 2];
  const ink = bodyStyles(editor);
  return editor.text === '› ' + placeholder && ink.length > 0 && ink.every(style => style.dim) &&
    !(above?.text.startsWith('› /') && above.spans.some(span => span.inverse)) &&
    !turnIsBusy(lines, reading, frame.at);
}

/** Match all the rows between the two rules, including the insertion point on the last row. */
export function matchBox(view: NudgeView, body: string, previous: ReadonlySet<string> | null): boolean | undefined {
  if (isSlashDraft(body)) return undefined;
  const frame = box(view);
  if (!frame) return undefined;
  const { at, end, focused } = frame;
  const lines = view.styled!;
  const cursor = view.cursor;
  if (!focused || cursor?.y !== end - 1) return false;
  const input = lines.slice(at, end);
  const first = input[0]!;
  const above = lines[at - 2];
  if ((above?.text.startsWith('› /') && above.spans.some(span => span.inverse)) || turnIsBusy(lines, reading, at)) return false;
  const ink = bodyStyles(first);
  if (ink.some(style => style.dim || style.inverse)) return false;
  const placeholder = pastePlaceholder.exec(first.text);
  if (placeholder) {
    const label = placeholder[1]!;
    if (input.length !== 1 || !previous || previous.has(label) || first.text !== '› ' + label || cursor.x !== first.text.length ||
      !ink.length || !ink.every(style => style.fg === 'p6') || /\p{Cc}/u.test(body.replace(/[\r\n]/gu, ''))) return false;
    const count = Number(placeholder.groups!['chars']!.replaceAll(',', ''));
    return count === Array.from(body).length || count === Array.from(body.replaceAll('\r\n', '\n')).length;
  }
  return matchesDraft(input, body, view, at, true);
}
