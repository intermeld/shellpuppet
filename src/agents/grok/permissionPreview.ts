import type { AgentModule } from '../types.js';
import { actionBoxFooter } from './actionBox.js';
import { reportRegion } from '../../core/promptText.js';
import { stringWidth } from '../../core/stringWidth.js';

const BAR = /^ {2}│(?: {2}| *$)/u;
const RADIO = /^ {2}│ {2}(?:[1-9]\d*| ) \([○•●]\) \S/u;
const TOGGLE = /^Ctrl[+-]f:(?:expand|collapse)$/iu;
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
    const firstCodePoint = rows[row]!.codePointAt(0);
    return widths[row - 1] === margin - 1 && firstCodePoint !== undefined && stringWidth(String.fromCodePoint(firstCodePoint)) === 2;
  };
  let footerRow = rows.length - 1;
  while (footerRow > first && atMargin(footerRow) && !actionBoxFooter.test(rows[footerRow]!) && !BAR.test(rows[footerRow]!)) footerRow--;
  const count = actionBoxFooter.exec(rows[footerRow] ?? '');
  if (!count) return;
  const footer = rows.slice(footerRow).join('').trimEnd();
  let bottom = footerRow - 1;
  // Some builds put a single status row between the closing bar and the key strip.
  if (/^ {2}[^\s│]/u.test(rows[bottom] ?? '')) bottom--;
  const edge = rows[bottom]?.trimEnd();
  if (edge !== '  │' && edge !== '') return;

  let top = first;
  // Retain a possibly repainted row as evidence even when its boundary cannot be joined.
  while (top > 0 && (BAR.test(rows[top - 1]!) || atMargin(top - 1))) top--;
  // A wrapped tail of the activity row has no marker of its own. The row above
  // it is the clock or the spinner, indented by at least three spaces.
  if (/^ {3,}(?:♦|[|/\\-]) /u.test(rows[top - 1] ?? '')) {
    while (top < first && !BAR.test(rows[top]!)) top++;
  }
  // A clipped box can leave a wrapped command above the first visible bar.
  if (edge === '' && rows[top - 1]?.trimEnd() !== '') return;
  const choices = rows.slice(first, bottom).filter((line, i) => !atMargin(first + i) || BAR.test(line));
  if (choices.length !== Number(count[1]) || !choices.every(line => RADIO.test(line))) return;
  if (!prompt.notice && !rows.slice(top, first).some(text => text.startsWith('  │  │ '))) return;
  reportRegion(prompt.options, top, bottom - 1, 'grok');
  return { canToggle: footer.split('  │  ').some(field => TOGGLE.test(field)) };
};
