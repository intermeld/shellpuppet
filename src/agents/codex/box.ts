import type { StyledLine } from '../../core/renderer.js';
import { bodyStyles, turnIsBusy } from '../nudgeReading.js';
import type { NudgeView } from '../types.js';
import { matchesDraft } from './draft.js';
import { WELCOME } from './nudge.js';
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

/** The welcome heading paints the product name in bold and the version in dim ink. */
function welcomeHeading(row: StyledLine): boolean {
  return WELCOME.test(row.text) && !row.spans.some(span => span.inverse) &&
    row.spans.some(span => span.from === 5 && span.to === 17 && span.bold) &&
    row.spans.some(span => span.from === 17 && span.to === row.text.length && span.dim);
}

/** A selected choice also starts with the turn glyph. Keep it above the busy check. */
function slashMenuTop(view: NudgeView, end: number, body: string): number | undefined {
  const lines = view.styled!;
  if (!body.startsWith('/')) {
    for (let i = end - 1; i >= 0 && lines[i]!.text.trim(); i--) {
      if (/^(?:› | {2})\/\S/u.test(lines[i]!.text)) return undefined;
    }
    return end;
  }
  const boundary = lines.findIndex(welcomeHeading);
  if (boundary < 0 || boundary >= end) return undefined;
  let selected = false;
  for (let i = boundary + 1; i < end; i++) {
    const row = lines[i]!;
    // Untrimmed cells retain the selection ink even when the whole row is spaces.
    const inverse = (view.untrimmedRow?.(i) ?? row).spans.some(span => span.inverse);
    const choice = /^(› | {2})(\/\S+) {2,}\S/u.exec(row.text);
    if (!choice) {
      // The folder and wrapped descriptions are indented. Any other content makes the menu uncertain.
      if (inverse || (row.text.trim() && !/^ {3,}\S/u.test(row.text))) return undefined;
      continue;
    }
    if (choice[1] === '› ') {
      if (selected || choice[2] !== body || !row.spans.length || !row.spans.every(span => span.inverse)) return undefined;
      selected = true;
    } else if (inverse) return undefined;
  }
  return selected ? boundary + 1 : undefined;
}

/** Match all the rows between the two rules, including the insertion point on the last row. */
export function matchBox(view: NudgeView, body: string, previous: ReadonlySet<string> | null): boolean | undefined {
  const frame = box(view);
  if (!frame) {
    // The legacy composer can check the draft once the slash menu has proved its selection.
    const cursor = view.cursor;
    if (body.startsWith('/') && (!view.styled || !cursor || view.rows[cursor.y] !== '› ' + body ||
      slashMenuTop(view, cursor.y, body) === undefined)) return false;
    return undefined;
  }
  const { at, end, focused } = frame;
  const lines = view.styled!;
  const cursor = view.cursor;
  if (!focused || cursor?.y !== end - 1) return false;
  const input = lines.slice(at, end);
  const first = input[0]!;
  const menuTop = slashMenuTop(view, at - 1, body);
  if (menuTop === undefined || turnIsBusy(lines, reading, menuTop)) return false;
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
