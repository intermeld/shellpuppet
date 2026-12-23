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

/** null is a real terminal default. Undefined means the cell was not read. */
export function foreground(line: StyledLine | undefined, column: number) {
  return line?.spans.find(span => span.from <= column && column < span.to)?.fg;
}

function voiceInks(lines: readonly StyledLine[] | undefined, top: number) {
  const rule = lines?.[top], input = lines?.[top + 1];
  return {
    gutter: foreground(rule, 0), description: foreground(rule, 3),
    marker: foreground(input, 0), draft: foreground(input, 2),
  };
}

/** Muse 1.5.1 makes the selected command bold in the prompt's colour.
 * The description can have its own emphasis, so check the whole token. */
function choice(text: string, line?: StyledLine, prompt?: string | null) {
  const match = /^( *(?:[⟩❯›>] +)?)(\/[\w.:-]+)(?: +|$)/u.exec(text);
  if (!match) return;
  const column = match[1]!.length;
  const command = match[2]!;
  const marked = !!match[1]!.trim() || line?.spans.some(span => span.from <= column &&
    span.to >= column + command.length && (span.inverse || span.bg !== null ||
      (column === 2 && prompt !== undefined && span.fg === prompt && span.bold && !span.dim)));
  return { column, command, marked, description: match[0].length };
}

type VoiceInks = ReturnType<typeof voiceInks>;

/** A single plain line can be a quoted command in the transcript.
 * Only exclude it when the editor distinguishes ordinary text from
 * the list columns. In monochrome the layout alone must hold Enter. */
function ordinaryText(line: StyledLine | undefined, ink: VoiceInks) {
  const colours = Object.values(ink);
  if (colours.includes(undefined) || new Set(colours).size !== colours.length) return false;
  const span = line?.spans[0];
  return line?.spans.length === 1 && !!span && span.from === 0 && span.to === line.text.length &&
    !span.bold && !span.inverse && !span.dim && !span.italic && span.bg === null &&
    (span.fg === null || span.fg === ink.draft) && span.fg !== ink.gutter && span.fg !== ink.description;
}

/** Muse can change one or two cells within a description, including
 * spaces. Look across the column instead of depending on a span boundary. */
function descriptionInk(line: StyledLine, start: number, ink: string | null | undefined) {
  let matching = 0;
  for (const span of line.spans) {
    if (span.fg === ink && span.to > start) matching += span.to - Math.max(start, span.from);
  }
  return matching > 0 && line.text.length - start - matching <= 2;
}

/** With no space below, Muse draws upwards from the Voice rule. Identify
 * candidates by layout before testing their ink. An unfamiliar drawing
 * must withhold Enter even if the draft itself looks exact. */
function aboveVoice(rows: readonly string[], styled: readonly StyledLine[] | undefined,
  top: number, ink: VoiceInks) {
  let start = top;
  let description: number | undefined;
  let aligned = true;
  const marked: string[] = [];
  while (start > 0) {
    const text = rows[start - 1]!;
    const line = styled?.[start - 1];
    const indent = line?.spans[0];
    const row = choice(text, line, ink.marker);
    if (!row) {
      // Even a partially drawn token can occupy the row next to Voice.
      if (!/^ {2}\/(?: +|$)/u.test(text)) break;
      aligned = false;
      start--;
      continue;
    }
    const { column, command } = row;
    const end = column + command.length;
    const token = line?.spans.find(span => span.from <= column && span.to >= end);
    const layout = text.startsWith('  /') && row.description >= end + 2 && row.description < text.length;
    const gutter = indent?.from === 0 && indent.to === 2 && indent.fg === ink.gutter && ink.gutter !== ink.draft;
    if (!layout && !(column >= 2 && gutter)) break;
    if (ordinaryText(line, ink) &&
      (start !== top || !/^ {2}\/[\w.:-]+ {2,}\S/u.test(rows[start - 2] ?? ''))) break;
    start--;
    description ??= row.description;
    // An exact draft can change to the marker ink. On a reduced palette
    // the other columns can also merge. Bold still marks the whole token.
    const columns = ink.gutter === ink.description ||
      (indent?.fg === ink.gutter && line && descriptionInk(line, row.description, ink.description));
    const validToken = token && !token.dim && !token.inverse && token.bg === null && (row.marked
      ? token.bold && token.fg === ink.marker
      : !token.bold && (ink.marker === ink.draft || token.fg === ink.draft));
    if (!layout || row.description !== description || !columns || !validToken) aligned = false;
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
  const ink = voiceInks(styled, top);
  const above = aboveVoice(rows, styled, top, ink);
  const start = inside ? first + 1 : bottom + 1;
  let end = start;
  let column: number | undefined;
  let aligned = true;
  const marked: string[] = [];
  while (end < (inside ? bottom : rows.length)) {
    const row = choice(rows[end]!, styled?.[end], inside ? ink.marker : undefined);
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
