import { submittingText } from '../input.js';
import { readFrameGeometry } from '../structuralInput.js';
import type { StyledLine } from '../../core/renderer.js';

/** Muse needs a short pause after text before its submitting Enter. */
export const MUSE_SUBMIT_DELAY_MS = 400;

export function museSubmittingText(data: string): boolean {
  return submittingText(data);
}

export const TOP_RULE = /^── Voice input \(Alt\+V to start\) ─+$/u;
export const BOTTOM_RULE = /^─{10,}$/u;
export const voiceFrame = {
  top: (text: string) => TOP_RULE.test(text),
  bottom: (text: string) => BOTTOM_RULE.test(text),
  marker: /^❯(?:[ \u00a0]|$)/u,
};

/** Muse 1.5.1 makes the selected command bold in the prompt's colour.
 * The description can have its own emphasis, so check the whole token. */
function choice(text: string, line?: StyledLine, prompt?: string | null) {
  const match = /^( *(?:[⟩❯›>] +)?)(\/[\w.:-]+)(?: +|$)/u.exec(text);
  if (!match) return;
  const column = match[1]!.length;
  const command = match[2]!;
  const marked = !!match[1]!.trim() || line?.spans.some(span => span.from <= column &&
    span.to >= column + command.length && (span.inverse || span.bg !== null ||
      (column === 2 && prompt && span.fg === prompt && span.bold && !span.dim)));
  return { column, command, marked, description: match[0].length };
}

/** With no space below, Muse draws upwards from the Voice rule into
 * transcript space. Indentation alone cannot distinguish a quoted command.
 * Recognise the palette runs even in a partial paint, but require the full
 * column layout and exactly one marked token before trusting a selection. */
function aboveVoice(rows: readonly string[], styled: readonly StyledLine[] | undefined,
  top: number, prompt: string | null | undefined) {
  let start = top;
  let description: number | undefined;
  let aligned = true;
  const marked: string[] = [];
  while (start > 0) {
    const text = rows[start - 1]!;
    const line = styled?.[start - 1];
    const indent = line?.spans[0];
    const row = choice(text, line, prompt);
    if (!row) {
      // Even a partially drawn token can occupy the row next to Voice.
      if (indent?.fg !== 'p242' || !/^ {2}\//u.test(text)) break;
      aligned = false;
      start--;
      continue;
    }
    const { column, command } = row;
    const end = column + command.length;
    const token = line?.spans.find(span => span.from === column && span.to >= end);
    const label = line?.spans.find(span => span.from === row.description && span.fg === 'p246');
    // A plain transcript line has none of the list's gutter, token or
    // description ink. Text-only prompt readers can only check the layout.
    const layout = column === 2 && row.description >= end + 2 && row.description < text.length;
    const ink = indent?.fg === 'p242' || label || (layout && (token?.fg === 'p252' || token?.fg === prompt && token?.bold));
    if (line?.spans.length ? !ink : !layout) break;
    start--;
    description ??= row.description;
    if (!layout || row.description !== description || indent?.fg !== 'p242' || indent.to !== 2 ||
      !label || !token || token.dim || token.inverse || token.bg !== null ||
      (row.marked ? !token.bold || token.fg !== prompt : token.fg !== 'p252' || token.bold)) aligned = false;
    if (row.marked) marked.push(command);
  }
  if (start === top) return;
  return { start, end: top, selected: aligned && marked.length === 1 ? marked[0] : undefined };
}

/** The list can sit above Voice, inside the rules, or under the lower rule. */
export function commandList(rows: readonly string[], styled?: readonly StyledLine[], cols?: number) {
  if (!rows.some(row => /^❯[ \u00a0]\//u.test(row))) return;
  const geometry = readFrameGeometry(rows, voiceFrame, cols);
  if ('reason' in geometry) return;
  const { top, first, bottom } = geometry.frame;
  if (!/^❯[ \u00a0]\//u.test(rows[first]!)) return;
  const inside = first + 1 < bottom;
  const prompt = styled?.[first]?.spans.find(span => span.from === 0)?.fg;
  const above = aboveVoice(rows, styled, top, prompt);
  const start = inside ? first + 1 : bottom + 1;
  let end = start;
  let column: number | undefined;
  let aligned = true;
  const marked: string[] = [];
  while (end < (inside ? bottom : rows.length)) {
    const row = choice(rows[end]!, styled?.[end], inside ? prompt : undefined);
    if (!row || row.column < 2) break;
    column ??= row.column;
    // A description padded to the margin wraps the next physical choice.
    // The first choice must still start on a fresh row below the draft.
    if (row.column !== column || (styled?.[end]?.wrapped && (!inside || end === start))) aligned = false;
    if (row.marked) marked.push(row.command);
    end++;
  }
  if (end === start && above) return { ...above, first, inside: false, after: bottom + 1 };
  if (end === start || (inside && end !== bottom)) return;
  return { first, start, end, inside, after: inside ? bottom + 1 : end,
    selected: !above && aligned && marked.length === 1 ? marked[0] : undefined };
}

/** The last choices may fill the viewport before the lower rule is visible.
 * Mask their descriptions for prompt detection only. A write always needs
 * the complete frame, including the lower rule. */
export function promptCommandList(rows: readonly string[], height?: number, cols?: number, styled?: readonly StyledLine[]) {
  if (rows.length === height) {
    for (let start = rows.length - 1; start >= 2 && choice(rows[start]!)?.column === 2; start--) {
      const top = rows[start - 2]!;
      if (TOP_RULE.test(top) && /^❯[ \u00a0]\//u.test(rows[start - 1]!) &&
        (cols === undefined || top.length === cols || top.length === cols - 1)) {
        return { first: start - 1, start, end: rows.length };
      }
    }
  }
  return commandList(rows, styled, cols);
}
