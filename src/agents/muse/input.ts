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
  if (!match || match[1]!.length < 2) return;
  const column = match[1]!.length;
  const command = match[2]!;
  const marked = !!match[1]!.trim() || line?.spans.some(span => span.from <= column &&
    span.to >= column + command.length && (span.inverse || span.bg !== null ||
      (column === 2 && prompt && span.fg === prompt && span.bold && !span.dim)));
  return { column, command, marked };
}

/** The list follows the slash draft, either inside the Voice rules or
 * immediately under the lower rule. Keep unrelated status rows outside it. */
export function commandList(rows: readonly string[], styled?: readonly StyledLine[], cols?: number) {
  if (!rows.some(row => /^❯[ \u00a0]\//u.test(row))) return;
  const geometry = readFrameGeometry(rows, voiceFrame, cols);
  if ('reason' in geometry) return;
  const { first, bottom } = geometry.frame;
  if (!/^❯[ \u00a0]\//u.test(rows[first]!)) return;
  const inside = first + 1 < bottom;
  const prompt = inside ? styled?.[first]?.spans.find(span => span.from === 0)?.fg : undefined;
  const start = inside ? first + 1 : bottom + 1;
  let end = start;
  let column: number | undefined;
  let aligned = true;
  const marked: string[] = [];
  while (end < (inside ? bottom : rows.length)) {
    const row = choice(rows[end]!, styled?.[end], prompt);
    if (!row) break;
    column ??= row.column;
    // A description padded to the margin wraps the next physical choice.
    // The first choice must still start on a fresh row below the draft.
    if (row.column !== column || (styled?.[end]?.wrapped && (!inside || end === start))) aligned = false;
    if (row.marked) marked.push(row.command);
    end++;
  }
  if (end === start || (inside && end !== bottom)) return;
  return { first, start, end, inside, after: inside ? bottom + 1 : end,
    selected: aligned && marked.length === 1 ? marked[0] : undefined };
}

/** The last choices may fill the viewport before the lower rule is visible.
 * Mask their descriptions for prompt detection only. A write always needs
 * the complete frame, including the lower rule. */
export function promptCommandList(rows: readonly string[], height?: number, cols?: number) {
  if (rows.length === height) {
    for (let start = rows.length - 1; start >= 2 && choice(rows[start]!)?.column === 2; start--) {
      const top = rows[start - 2]!;
      if (TOP_RULE.test(top) && /^❯[ \u00a0]\//u.test(rows[start - 1]!) &&
        (cols === undefined || top.length === cols || top.length === cols - 1)) {
        return { first: start - 1, start, end: rows.length };
      }
    }
  }
  return commandList(rows, undefined, cols);
}
