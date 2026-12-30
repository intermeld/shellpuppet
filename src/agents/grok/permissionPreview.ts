import type { AgentModule } from '../types.js';
import { actionBoxFooter } from './actionBox.js';
import { supersedesGrokBox } from './nudge.js';
import { emptyBoxRow, reportRegion } from '../../core/promptText.js';
import { columnOffset, stringWidth } from '../../core/stringWidth.js';

const BAR = /^ {2}│(?: {2}| *$)/u;
const RADIO = /^ {2}│ {2}(?:[1-9]\d*| ) \([○•●]\) \S/u;
const TOGGLE = /^Ctrl[+-]f:(?:expand|collapse)$/iu;
const ACTIVITY = /^ {3,}(?:♦|[|/\\-]) /u;
const QUESTION = /^ {2}│ {2}> /u;
const COMMAND = /^ {2}│ {2}[│:] /u;
const FOLDED = /^ {2}│ {2}(?:(?:…|\.\.\.) (?:\+\d+ lines?|more rows than fit)(?: +\S+ to expand)?|(?:…|\.\.\.) \S+ to expand|\S+ to view command) *$/iu;

/** The hint occupies the gap in the command. Stop before the box actions,
 * explanation and choices, which must still agree in full. */
function commandRows(rows: readonly string[], top: number, end: number, atMargin: (row: number) => boolean) {
  let first = top;
  while (first < end && !COMMAND.test(rows[first]!) && !FOLDED.test(rows[first]!)) first++;
  if (first === end) return;
  if (top === 0 && !BAR.test(rows[top]!)) first = top;
  let omitted: number | undefined;
  let last = first - 1;
  for (let row = first; row < end; row++) {
    const line = rows[row]!;
    if (emptyBoxRow(line)) continue;
    if (FOLDED.test(line)) {
      if (omitted !== undefined) return;
      omitted = row;
    } else if (!COMMAND.test(line) && row !== first && (BAR.test(line) || !atMargin(row))) break;
    last = row;
  }
  if (omitted === undefined && (first === 0 || rows[first]!.startsWith('  │  : '))) omitted = first - 1;
  return { first, last, omitted };
}

function boxStart(rows: readonly string[], first: number, atMargin: (row: number) => boolean, clippedChoices: boolean): number {
  // Blank rows can occur inside the command. A fragment on row zero has
  // no preceding row to prove a wrap, so retain it as well.
  let top = clippedChoices ? 0 : first;
  while (top > 0) {
    const line = rows[top - 1]!;
    if (top > 1 && line.trim() && !BAR.test(line) && !atMargin(top - 1)) break;
    top--;
  }
  // Full-width output can carry the walk past the activity row. Only its
  // unbarred continuations before the command belong to the clock.
  if (top > 0 && ACTIVITY.test(rows[top - 1]!)) top--;
  for (let i = top; i < first; i++) {
    const line = rows[i]!;
    if (ACTIVITY.test(line)) {
      top = i + 1;
      while (top < first && atMargin(top) && !BAR.test(rows[top]!)) top++;
      i = top - 1;
      continue;
    }
    // The first question can open directly below a blank or a bare bar.
    // Trust that boundary regardless of the spinner above it. A later
    // question inside the command cannot start another box.
    if (COMMAND.test(line) || line.includes('$')) break;
    if (QUESTION.test(line)) {
      if (i > top && rows[i - 1]!.trimEnd() === '  │') top = i - 1;
      else if (i > top && !rows[i - 1]!.trim()) top = i;
      break;
    }
  }
  while (top < first && !rows[top]!.trim()) top++;
  return top;
}

/** Use the decision inside the bars. The action clock, status and key strip are outside them. */
export const permissionPreview: NonNullable<AgentModule['permissionPreview']> = (rows, prompt, cells, cols) => {
  const first = prompt.optionRows?.[0];
  if (first === undefined || !RADIO.test(rows[first] ?? '')) return;
  // Locate the sides of the box from the drawing. A row after a full row
  // may belong inside it even when cursor addressing erased the wrap flag.
  // Its text and physical boundary are still recorded separately.
  const widths = rows.map((row, i) => {
    const cell = cells?.[i]?.text;
    return stringWidth(cell !== undefined && cell.trimEnd() === row.trimEnd() ? cell : row);
  });
  // Text-only callers can establish a lower bound on the viewport width.
  const margin = cols ?? widths.reduce((max, width) => Math.max(max, width), 0);
  const atMargin = (row: number) => {
    if (row <= 0) return false;
    if (widths[row - 1] === margin) return true;
    // A double-width character may have moved to the next row one cell early.
    // A joined pictograph can be wider than its first code point.
    const next = rows[row]!;
    return widths[row - 1] === margin - 1 && next.length > 0 && columnOffset(next, 1) === 0;
  };
  let footerRow = rows.length - 1;
  while (footerRow > first && !actionBoxFooter.test(rows[footerRow]!)) {
    if (supersedesGrokBox(rows[footerRow]!) || BAR.test(rows[footerRow]!)) return;
    footerRow--;
  }
  const count = actionBoxFooter.exec(rows[footerRow] ?? '');
  if (!count) return;
  let footerEnd = footerRow + 1;
  while (footerEnd < rows.length && atMargin(footerEnd)) footerEnd++;
  const footer = rows.slice(footerRow, footerEnd).join('').trimEnd();

  // Follow the radios to their closing edge. Status rows on either side of
  // the key strip can change independently, even with the title off screen.
  const total = Number(count[1]);
  let bottom = first, choices = 0;
  for (; bottom < footerRow; bottom++) {
    const line = rows[bottom]!.trimEnd();
    if (emptyBoxRow(line)) {
      if (choices === total || !rows.slice(bottom + 1, footerRow).some(row => RADIO.test(row))) break;
      continue;
    }
    if (RADIO.test(line)) choices++;
    else if (BAR.test(line) || !atMargin(bottom)) return;
  }
  // If the pane starts amongst the choices, keep the entire visible
  // suffix, including a partial label. The total still distinguishes menus.
  const clippedChoices = choices < total && rows.slice(0, first).every(line => line.trim() && !BAR.test(line));
  if (bottom === footerRow || (!clippedChoices && choices !== total) ||
      rows.slice(bottom + 1, footerRow).some(line => !emptyBoxRow(line) && (BAR.test(line) || supersedesGrokBox(line)))) return;

  const top = boxStart(rows, first, atMargin, clippedChoices);
  const region = reportRegion(prompt.options, top, bottom - 1, 'grok', clippedChoices ? count[1] : undefined);
  const body = rows.slice(top, first);
  if (!clippedChoices) region.command = commandRows(rows, top, first, atMargin);
  region.incomplete = clippedChoices || (!region.command && (body.some(line => FOLDED.test(line)) ||
    (top === 0 && rows[top]!.trimEnd() !== '  │' && !QUESTION.test(rows[top]!))));
  if (!prompt.notice && !region.command && !body.some(line => QUESTION.test(line))) return;
  return { canToggle: footer.split('  │  ').some(field => TOGGLE.test(field)) };
};
