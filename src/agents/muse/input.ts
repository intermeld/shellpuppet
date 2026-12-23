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

/** A completion starts in the same column on every row. Only a pointer
 * or a highlight covering the command itself can select that row. */
function choice(text: string, line?: StyledLine) {
  const match = /^( *(?:[⟩❯›>] +)?)(\/[\w.:-]+)(?: +|$)/u.exec(text);
  if (!match || match[1]!.length < 2) return;
  const column = match[1]!.length;
  const command = match[2]!;
  const marked = !!match[1]!.trim() || line?.spans.some(span => span.from <= column &&
    span.to >= column + command.length && (span.inverse || span.bg !== null));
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
  const start = inside ? first + 1 : bottom + 1;
  let end = start;
  let column: number | undefined;
  let aligned = true;
  const marked: string[] = [];
  while (end < (inside ? bottom : rows.length)) {
    const row = choice(rows[end]!, styled?.[end]);
    if (!row) break;
    column ??= row.column;
    if (row.column !== column || styled?.[end]?.wrapped) aligned = false;
    if (row.marked) marked.push(row.command);
    end++;
  }
  if (end === start || (inside && end !== bottom)) return;
  return { first, start, end, inside, selected: aligned && marked.length === 1 ? marked[0] : undefined };
}
