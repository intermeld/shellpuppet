import type { AgentModule } from '../types.js';
import { actionBoxFooter } from './actionBox.js';
import { choiceText, reportRegion } from '../../core/promptText.js';

const BAR = /^ {2}│(?: {2}| *$)/u;
const RADIO = /^ {2}│ {2}(?:[1-9]\d*| ) \([○•●]\) \S/u;
const TOGGLE = /^Ctrl[+-]f:(?:expand|collapse)$/iu;
const FOLD = /^(?:(?:(?:…|\.\.\.)(?: \+?\d+ (?:more )?lines?)?\s+)?Ctrl[+-]F to (?:expand|view command)|… more rows than fit)$/iu;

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
  const logicalRows = (start: number, end: number): string[] => {
    const lines: string[] = [];
    for (let i = start; i < end; i++) {
      let line = cells?.[i]?.text ?? rows[i]!;
      // Repainted bar rows can retain xterm's old soft-wrap flag. Only a
      // continuation without a new bar belongs to the preceding physical row.
      while (i + 1 < end && confirmedWrap(i + 1)) {
        const next = cells?.[i + 1]?.text ?? rows[i + 1]!;
        if (BAR.test(next)) break;
        line += (cells?.[i] ? '' : ' '.repeat(styled?.[i]?.wrapPadding ?? 0)) + next;
        i++;
      }
      // Command cell text ends at the last written cell, including a written space.
      const commandRow = /^ {2}│ {2}[│:$] /u.test(line);
      lines.push(commandRow && cells?.[i] ? line : line.replace(/ +$/u, ''));
    }
    return lines;
  };
  const choices = logicalRows(first, bottom);
  if (choices.length !== Number(count[1]) || !choices.every(line => RADIO.test(line))) return;

  for (let i = top; i < first; i++) {
    if (wrapped(i) && !confirmedWrap(i) && !BAR.test(rows[i]!)) {
      reportRegion(prompt.options, top, bottom - 1, 'chooser');
      return;
    }
  }
  const body = logicalRows(top, first);
  // The command marker also identifies a scrolled box whose headline has gone.
  // A later question-shaped operand still belongs to that command.
  const commandAt = body.findIndex(line => line.startsWith('  │  │ ') ||
    (prompt.notice && line.startsWith('  │  $ ')));
  if (commandAt < 0 && !prompt.notice) return;
  // Some folded boxes show just the headline and a control to reveal the command.
  const titleOnly = commandAt < 0 ? body.findIndex(line => line.startsWith('  │  > ')) : -1;
  const contentAt = commandAt < 0 ? titleOnly + 1 : commandAt;
  let heading = contentAt;
  while (heading > 0 && BAR.test(body[heading - 1]!) && !body[heading - 1]!.startsWith('  │  ♦ ')) {
    heading--;
    if (body[heading]!.startsWith('  │  > ')) break;
  }
  while (heading < contentAt && body[heading] === '  │') heading++;
  const command: string[] = [];
  let cursor = contentAt;
  for (; cursor < body.length; cursor++) {
    const line = body[cursor]!;
    if (line.startsWith('  │  │ ')) command.push(line.slice(7));
    else if (line.startsWith('  │  $ ')) command.push(line.slice(5));
    else if (line.startsWith('  │  : ') && command.length) command[command.length - 1] += line.slice(7);
    else break;
  }
  const foldedRows = FOLD.test(body[cursor]?.slice(5) ?? '');
  if (foldedRows) cursor++;
  const toggle = footer.split('  │  ').find(field => TOGGLE.test(field));
  const title = body.slice(heading, contentAt);
  const controls = JSON.stringify([title, body.slice(cursor), choices.map(choiceText)]);
  return { controls, command: command.join('\n'), clipped: foldedRows || /:expand$/iu.test(toggle ?? ''), canToggle: !!toggle };
};
