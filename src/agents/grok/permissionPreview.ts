import type { AgentModule } from '../types.js';
import { actionBoxFooter } from './actionBox.js';
import { reportRegion } from '../../core/promptText.js';

const BAR = /^ {2}│(?: {2}| *$)/u;
const RADIO = /^ {2}│ {2}(?:[1-9]\d*| ) \([○•●]\) \S/u;
const TOGGLE = /^Ctrl[+-]f:(?:expand|collapse)$/iu;
/** Use the decision inside the bars. The action clock, status and key strip are outside them. */
export const permissionPreview: NonNullable<AgentModule['permissionPreview']> = (rows, prompt, cells, styled) => {
  const first = prompt.optionRows?.[0];
  if (first === undefined || !RADIO.test(rows[first] ?? '')) return;
  const wrapped = (i: number) => cells?.[i]?.wrapped ?? styled?.[i]?.wrapped ?? false;
  const confirmedWrap = (i: number) => cells?.[i] ? cells[i].confirmedWrap : styled?.[i]?.confirmedWrap;
  let footerRow = rows.length - 1;
  while (footerRow > first && wrapped(footerRow) && !actionBoxFooter.test(rows[footerRow]!) && !BAR.test(rows[footerRow]!)) footerRow--;
  const count = actionBoxFooter.exec(rows[footerRow] ?? '');
  if (!count) return;
  let footer = rows[footerRow]!;
  for (let i = footerRow + 1; i < rows.length && confirmedWrap(i); i++) footer += rows[i]!;
  footer = footer.trimEnd();
  let bottom = footerRow - 1;
  // Some builds put a single status row between the closing bar and the key strip.
  if (/^ {2}[^\s│]/u.test(rows[bottom] ?? '')) bottom--;
  if (rows[bottom]?.trimEnd() !== '  │') return;

  let top = first;
  // Retain a possibly repainted row as evidence even when its boundary cannot be joined.
  while (top > 0 && (BAR.test(rows[top - 1]!) || wrapped(top - 1))) top--;
  // A clock above the first bar can itself run onto a second physical row.
  // A proven continuation of that outside row is also outside the box.
  while (top > 0 && top < first && confirmedWrap(top) && !BAR.test(rows[top]!)) top++;
  const choices = rows.slice(first, bottom).filter((_line, i) => !confirmedWrap(first + i) || BAR.test(rows[first + i]!));
  if (choices.length !== Number(count[1]) || !choices.every(line => RADIO.test(line))) return;
  let heading: number | undefined;
  let command: number | undefined;
  for (let row = top; row < first; row++) {
    const text = rows[row]!;
    if (text.startsWith('  │  > ') && command === undefined) heading = row;
    if (text.startsWith('  │  │ ') || (prompt.notice && text.startsWith('  │  $ '))) command ??= row;
  }
  if (command === undefined && !prompt.notice) return;
  reportRegion(prompt.options, top, bottom - 1, 'grok', heading === undefined ? undefined : [heading, heading]);
  return { canToggle: footer.split('  │  ').some(field => TOGGLE.test(field)) };
};
