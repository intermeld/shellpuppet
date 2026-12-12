import type { DetectedPrompt } from './promptDetector.js';

export const REPORT_REPAINT_GRACE_MS = 1000;
export const SELECTED_OPTION_MARKER = '⟦SP:selected⟧ ';

/** Text through the last written terminal cell, before selection decoration. */
export interface PromptCellRow {
  text: string;
  wrapped: boolean;
  /** The row was drawn by forward output on a clean viewport. */
  confirmedWrap?: boolean;
}

type Region = readonly [number, number];
type Drawing = 'rows' | 'chooser' | 'pointer' | 'buttons' | 'panel' | 'grok' | 'hermes' | 'clack' | 'muse';
type Wrap = Pick<import('./renderer.js').StyledLine, 'text' | 'confirmedWrap' | 'wrapPadding'>;

interface DecisionRegion {
  bounds: Region;
  drawing: Drawing;
  prose?: Region;
  rule?: string;
}
const regions = new WeakMap<readonly string[], DecisionRegion>();

export interface PermissionPreview { canToggle: boolean }
const previews = new WeakMap<readonly string[], PermissionPreview>();
export function identifyPermissionPreview(options: readonly string[], preview: PermissionPreview): void {
  previews.set(options, preview);
}
export function previewForReport(options: readonly string[]): PermissionPreview | undefined {
  return previews.get(options);
}

/** Everything outside an explicitly identified prose field has significant hard breaks. */
export function reportRegion(options: readonly string[], first: number, last: number, drawing: Drawing = 'rows',
  prose?: Region, rule?: string): void {
  regions.set(options, { bounds: [first, last], drawing, prose, rule });
}

interface Field { kind: 'prose' | 'data' | 'choice'; text: string }
export interface VisibleDecision {
  family: string;
  exact: string;
  fields: Field[];
  permitted?: Field[];
  signature: string;
}
const decisions = new WeakMap<readonly string[], VisibleDecision>();

function choiceText(text: string, drawing: Drawing, multiple: boolean): string {
  if (drawing === 'muse') return text.replace(/^⟩ /u, '  ');
  if (drawing === 'clack') {
    const row = text.replace(/^(│ {2})●(?= )/u, '$1○').replace(/^(│ {2})◼(?= )/u, '$1◻');
    return multiple ? row.replace(/( \/ )[●○](?= )/gu, '$1○') : row;
  }
  if (drawing === 'pointer') return text.replace(/^( *)[❯>](?= )/u, '$1 ');
  if (drawing === 'buttons' || drawing === 'rows' || drawing === 'panel') return text;
  // Only the focus cell is replaced. Spaces on either side belong to the row.
  return text.replace(/^( *(?:│ *)?)[❯›>](?= *(?:\d+\.|\d+ +\([○•●]\)|[[(][a-zA-Z][\])]))/u, '$1 ')
    .replace(/^( *(?:│ *)?\d+ +)\([•●]\)(?= )/u, '$1(○)');
}

/** A filtered screen can have other physical row numbers. An annotated or
 * style-trimmed viewport still has to agree with the cells before using them. */
function matchesCell(text: string, cell: string, choice: boolean): boolean {
  if (text === cell || text === cell.trimEnd()) return true;
  if (!choice || !text.includes(SELECTED_OPTION_MARKER)) return false;
  const unmarked = text.replace(SELECTED_OPTION_MARKER, '');
  return unmarked === cell || unmarked === cell.trimEnd();
}

function confirmedBreak(row: number, first: number, rows: readonly string[], wraps?: readonly Wrap[],
  cells?: readonly PromptCellRow[]): boolean {
  if (row <= first) return false;
  if (cells?.[row]) return cells[row].confirmedWrap === true;
  const previous = rows[row - 1]!;
  return wraps?.[row]?.confirmedWrap === true && wraps[row].text === rows[row]!.trimEnd() &&
    wraps[row - 1]?.text === previous.trimEnd() &&
    previous.length - previous.trimEnd().length >= (wraps[row - 1]?.wrapPadding ?? 0);
}

/** Public dialog signatures may be read from a filtered view. Use cell
 * evidence only when it agrees with the request actually shown there. */
export function buttonRequestRows(rows: readonly string[], first: number, last: number, wraps?: readonly Wrap[],
  cells?: readonly PromptCellRow[]): string[] {
  const request = rows.slice(first, last + 1);
  if (!cells && !wraps) return request;
  const aligned = cells && request.every((text, i) => cells[first + i] && matchesCell(text, cells[first + i]!.text, false));
  const logical: string[] = [];
  for (let row = first; row <= last; row++) {
    const text = aligned ? cells[row]!.text : rows[row]!;
    if (confirmedBreak(row, first, rows, wraps, aligned ? cells : undefined) && !/^ *┃/u.test(text)) {
      logical[logical.length - 1] += text;
    } else logical.push(text);
  }
  return logical;
}

export function identifyVisibleDecision(prompt: DetectedPrompt, rows: readonly string[],
  wraps?: readonly Wrap[], cells?: readonly PromptCellRow[], agent = 'generic'): void {
  const { options } = prompt;
  const region = regions.get(options);
  const [first, end] = region?.bounds ?? prompt.rows;
  let last = end;
  // Public snapshots can omit trailing rows made entirely of written spaces.
  // An unbounded decision still owns those cells. Unwritten viewport padding
  // has empty text and does not extend the decision when only the height changes.
  if (region && end === rows.length - 1 && cells &&
      ['rows', 'chooser', 'pointer'].includes(region.drawing)) {
    for (let i = rows.length; i < cells.length; i++) {
      if (cells[i]!.text !== '') last = i;
    }
  }
  const drawing = region?.drawing ?? 'rows';
  const choices = new Set(prompt.optionRows);
  let previousPhysical = false;
  const fields: Field[] = [];
  const physicalRows: [Field['kind'], boolean, string][] = [];
  for (let row = first; row <= last; row++) {
    const choice = choices.has(row);
    const cell = cells?.[row];
    const physical = cell && (row >= rows.length || matchesCell(rows[row]!, cell.text, choice)) ? cell : undefined;
    let text = physical?.text ?? rows[row]!;
    // Raw cells precede selection annotations. With text alone a marker can be
    // literal, so retain it along with all other unverified characters.
    const panel = drawing === 'buttons' || drawing === 'panel';
    const gutter = panel && /^ *┃/u.test(text);
    const bar = drawing === 'grok' && /^ {2}│(?: {2}|$)/u.test(text);
    const soft = !choice && !gutter && !bar && (physical ? previousPhysical && physical.confirmedWrap === true :
      confirmedBreak(row, first, rows, wraps));
    previousPhysical = !!physical;
    if (choice) text = choiceText(text, drawing, choices.size !== prompt.optionRows?.length);
    const previous = fields.at(-1);
    const prose = region?.prose;
    const kind = choice ? 'choice' : soft && previous ? previous.kind :
      prose && row >= prose[0] && row <= prose[1] ? 'prose' : 'data';
    // A style-only count cannot distinguish ASCII spaces from other written
    // whitespace. Without the original characters there is no reusable identity.
    if (!physical && row < last && text.length - text.trimEnd().length < (wraps?.[row]?.wrapPadding ?? 0)) return;
    physicalRows.push([kind, soft, text]);
    // Only a known question panel repeats its fixed left margin on every
    // application-wrapped prose row. Opaque data retains every painted cell.
    if (kind === 'prose' && drawing === 'panel' && gutter) text = text.replace(/^ *┃ {2}/u, '');
    if (soft && previous) previous.text += text;
    else if (kind === 'prose' && previous?.kind === 'prose') previous.text += '\n' + text;
    else fields.push({ kind, text });
  }
  const family = JSON.stringify([agent, drawing, region?.rule]);
  decisions.set(options, { family, exact: JSON.stringify([family, physicalRows]), fields, signature: prompt.signature });
}

const OPERAND_SYNTAX = /[/\\`$|<>"“”]|(?:^|\s)['‘]|\b(?:command|path|target(?: folder)?|operand) *:|[\w-]\.[\w-]/iu;

/** Intersect the two possible readings of each prose break (empty or one
 * space). Keep this intersection for the episode: a later ambiguous wrap
 * cannot turn an already observed space into no space, or vice versa. */
function commonProse(a: string, b: string): string | undefined {
  if (a === b) return a;
  // A question can also quote a path or contain a labelled command. Without
  // separate field boundaries the whole mixed field is literal. Confirmed
  // terminal wraps have already been resolved when the fields were built.
  if (OPERAND_SYNTAX.test(a) || OPERAND_SYNTAX.test(b)) return;
  const common: string[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    let spacesA = 0, breaksA = 0, spacesB = 0, breaksB = 0;
    while (a[i] === ' ' || a[i] === '\n') { if (a[i++] === ' ') spacesA++; else breaksA++; }
    while (b[j] === ' ' || b[j] === '\n') { if (b[j++] === ' ') spacesB++; else breaksB++; }
    const min = Math.max(spacesA, spacesB);
    const max = Math.min(spacesA + breaksA, spacesB + breaksB);
    if (min > max || a[i] !== b[j] ||
        spacesB - spacesA > Math.max(0, breaksA - breaksB) ||
        spacesA - spacesB > Math.max(0, breaksB - breaksA)) return;
    common.push(' '.repeat(min), '\n'.repeat(max - min), a[i] ?? '');
    i++;
    j++;
  }
  return common.join('');
}

export function visibleDecision(options: readonly string[]): VisibleDecision | undefined {
  return decisions.get(options);
}
export function decisionForReport(options: readonly string[]): string | undefined {
  return decisions.get(options)?.exact;
}
export function decisionAtNewWidth(old: VisibleDecision, next: VisibleDecision): VisibleDecision | undefined {
  if (old.family !== next.family || old.fields.length !== next.fields.length) return;
  const permitted: Field[] = [];
  for (const [i, field] of next.fields.entries()) {
    const previous = old.fields[i]!;
    if (previous.kind !== field.kind) return;
    if (field.kind !== 'prose') {
      if (previous.text !== field.text) return;
      permitted.push(field);
      continue;
    }
    const common = commonProse(previous.text, field.text);
    if (common === undefined) return;
    const text = old.permitted ? commonProse(old.permitted[i]!.text, common) : common;
    if (text === undefined) return;
    permitted.push({ kind: 'prose', text });
  }
  return { ...next, permitted };
}

export function matchingButtonReflow(before: readonly string[], oldCols: number, after: readonly string[], cols: number): boolean {
  const a = decisions.get(before), b = decisions.get(after);
  return oldCols !== cols && !!a && !!b && regions.get(before)?.drawing === 'buttons' &&
    regions.get(after)?.drawing === 'buttons' && decisionAtNewWidth(a, b) !== undefined;
}

export function radioLabel(text: string): string {
  return text.replace(/\([•●]\)/gu, '(○)');
}

export function normalise(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
