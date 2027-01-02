import type { DetectedPrompt } from './promptDetector.js';
import { stringWidth } from './stringWidth.js';

export const REPORT_REPAINT_GRACE_MS = 1000;
export const SELECTED_OPTION_MARKER = '⟦SP:selected⟧ ';

/** Text through the last written terminal cell, before selection decoration. */
export interface PromptCellRow {
  text: string;
  wrapped: boolean;
  /** The row was drawn by forward output on a clean viewport. */
  confirmedWrap?: boolean;
  /** The preceding blank filled the row but this row starts its own text. */
  afterBlankWrap?: boolean;
}

type Region = readonly [number, number];
type Drawing = 'rows' | 'chooser' | 'pointer' | 'buttons' | 'panel' | 'grok' | 'hermes' | 'muse'
  | 'clack' | 'clack-select' | 'clack-confirm';
type Wrap = Pick<import('./renderer.js').StyledLine, 'text' | 'confirmedWrap' | 'wrapPadding'>;

interface DecisionRegion {
  bounds: Region;
  drawing: Drawing;
  rule?: string;
  /** Stable text of a recognised first row with a changing counter. */
  heading?: string;
  /** The top description in a scrolling Claude permission lost its left space. */
  restoreMargin?: boolean;
  /** Continuations drawn by the application, with the label column left empty. */
  continuations?: Map<number, number>;
  /** A full-width rule can establish the margin for a text-only reader. */
  margin?: number;
  /** The omission row separates the visible ends. A clipped start puts it just above the pane. */
  command?: { first: number; last: number; omitted?: number; indent?: string; gutter?: boolean; linePrefixes?: ReadonlyMap<number, number> };
  incomplete?: boolean;
}
const regions = new WeakMap<readonly string[], DecisionRegion>();

const claudeCommands = new WeakMap<readonly string[], { region: DecisionRegion; partial: boolean; warning?: Region }>();
export function reportClaudeCommand(options: readonly string[], region: DecisionRegion, partial: boolean, warning?: Region): void {
  claudeCommands.set(options, { region, partial, warning });
}

export interface PermissionPreview { canToggle: boolean }
const previews = new WeakMap<readonly string[], PermissionPreview>();
export function identifyPermissionPreview(options: readonly string[], preview: PermissionPreview): void {
  previews.set(options, preview);
}
export function previewForReport(options: readonly string[]): PermissionPreview | undefined {
  return previews.get(options);
}

/** Rows and controls that belong to the decision, excluding surrounding chrome. */
export function reportRegion(options: readonly string[], first: number, last: number, drawing: Drawing = 'rows',
  rule?: string): DecisionRegion {
  const region = { bounds: [first, last] as const, drawing, rule };
  regions.set(options, region);
  return region;
}

interface Field { kind: 'data' | 'choice' | 'command' | 'padding'; text: string }
/** An absent tail means the head is the complete command. */
interface Command { head: string; tail?: string }
interface DecisionFields {
  fields: Field[];
  command?: Command;
}
export interface VisibleDecision extends DecisionFields {
  family: string;
  exact: string;
  /** Earlier widths can show more of the command than the current drawing. */
  evidence?: Command;
  incomplete?: boolean;
  /** A split makes each right-hand row independent. A full-width box can
   * supply the same reading alongside its ordinary terminal wrap evidence. */
  besidePanel?: true;
  paintedBox?: DecisionFields;
  claude?: {
    fields: Field[]; command: Command; titled: boolean; partial: boolean; gutter: boolean;
    /** The latest permission rows, excluding a verified countdown even on a clipped screen. */
    visible: string;
    /** Preserve actual line boundaries while the column count is unchanged. */
    width: number; printed: Command;
  };
}
const decisions = new WeakMap<readonly string[], VisibleDecision>();

/** A bare vertical bar carries the same information as an empty row. */
export function emptyBoxRow(row: string): boolean {
  return /^ *│? *$/u.test(row);
}

// Grok can leave the shortcut column blank inside an action box.
const GROK_RADIO = /^((?: *(?:│ *)?\d+ +| {2}│ {4})\()([○•●])(?=\) )/u;

function hasRadioCursor(rows: readonly string[], choices: ReadonlySet<number>): boolean {
  if (choices.size < 2) return false;
  let filled = 0;
  for (const index of choices) {
    const radio = GROK_RADIO.exec(rows[index] ?? '');
    if (!radio) return false;
    if (radio[2] !== '○') filled++;
  }
  return filled === 1;
}

function choiceText(text: string, drawing: Drawing, radioCursor: boolean): string {
  if (drawing === 'muse') return text.replace(/^⟩ /u, '  ');
  // Hermes also uses bracketed numbers and checkboxes. Only the pointer
  // moves with focus, the check mark belongs to the decision.
  if (drawing === 'hermes') return text.replace(/^(│ +)❯(?= )/u, '$1 ');
  if (drawing === 'clack-select' || drawing === 'clack-confirm') {
    const row = text.replace(/^(│ {2})●(?= )/u, '$1○');
    return drawing === 'clack-confirm' ? row.replace(/( \/ )●(?= )/u, '$1○') : row;
  }
  if (drawing === 'pointer') return text.replace(/^( *)[❯>](?= )/u, '$1 ');
  if (drawing === 'buttons' || drawing === 'rows' || drawing === 'panel' || drawing === 'clack') return text;
  // Only the focus cell is replaced. Spaces on either side belong to the row.
  if (radioCursor) return text.replace(GROK_RADIO, '$1○');
  return text.replace(/^( *(?:│ *)?)[❯›>](?= *(?:\d+\.|\d+ +\([○•●]\)|[[(][a-zA-Z][\])]))/u, '$1 ');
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

export type ReadPromptRows = (rows: readonly string[], first: number, last: number) => readonly string[];

/** Reassemble terminal-confirmed continuations for the detector signature.
 * A filtered view must agree with the original cells before using them. */
export function logicalPromptRows(rows: readonly string[], first: number, last: number, wraps?: readonly Wrap[],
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
  wraps?: readonly Wrap[], cells?: readonly PromptCellRow[], agent = 'generic', countdown?: Region, cols?: number,
  besidePanel = false): void {
  const decision = readDecision(prompt, rows, wraps, cells, agent, countdown, cols);
  if (!decision) return;
  decisions.set(prompt.options, decision);
  const claude = claudeCommands.get(prompt.options);
  if (claude?.region.command && claude.region.margin) {
    const alternate = readDecision(prompt, rows, wraps, cells, agent, countdown ?? claude.warning, cols, claude.region);
    if (alternate?.command) {
      const { head, tail } = alternate.command;
      // A shared prefix could conceal a different target. Require a visible
      // ending with command data, even if the top has scrolled out of sight.
      if (tail === undefined ? head.trim() : /[\p{L}\p{N}][^\p{L}\p{N}]+[\p{L}\p{N}]/u.test(tail)) {
        const { first, last, omitted, gutter } = claude.region.command;
        const lines = (from: number, to: number) => from > to ? '' : rows.slice(from, to + 1)
          .filter(row => !emptyBoxRow(row)).map(row => '\n' + (gutter ? row.replace(/^ │/u, '│') : row) + '\n').join('');
        const printed = omitted === undefined ? { head: lines(first, last) } :
          { head: lines(first, omitted - 1), tail: lines(omitted + 1, last) };
        decision.claude = { visible: alternate.exact, fields: alternate.fields.filter(field => field.kind !== 'padding'),
          command: alternate.command,
          titled: claude.region.heading !== undefined, partial: claude.partial, gutter: !!gutter, width: claude.region.margin, printed };
      }
    }
  }
  if (besidePanel) {
    decision.besidePanel = true;
    return;
  }
  const region = regions.get(prompt.options);
  if (region?.drawing !== 'grok' || !cells || !cols) return;
  // A continuous paint can make xterm link every bar to the previous row.
  // Require the entire box through its closing bar. An unbarred continuation
  // can contain real spaces, so it keeps only the original interpretation.
  const [first, last] = region.bounds;
  if (cells[last + 1]?.text.trimEnd() !== '  │') return;
  for (let i = first; i <= last; i++) {
    const cell = cells[i];
    if (!cell?.text.startsWith('  │') || stringWidth(cell.text) !== cols || !cells[i + 1]?.confirmedWrap) return;
  }
  const independent = cells.map(cell => ({ text: cell.text, wrapped: false }));
  const box = readDecision(prompt, rows, wraps, independent, agent, countdown, cols);
  if (box) decision.paintedBox = { fields: box.fields, command: box.command };
}

function readDecision(prompt: DetectedPrompt, rows: readonly string[], wraps: readonly Wrap[] | undefined,
  cells: readonly PromptCellRow[] | undefined, agent: string, countdown?: Region, cols?: number,
  region = regions.get(prompt.options)): VisibleDecision | undefined {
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
  // A continuous Muse repaint joins even the heading and every choice.
  // Read those rows separately so padding stays out of the command.
  // A wrap within the command alone keeps its written spaces.
  const continuousMuse = agent === 'muse' && drawing === 'muse' && region?.margin && cells?.[last] &&
    cells.slice(first, last + 1).every(cell => cell.confirmedWrap && stringWidth(cell.text) === region.margin);
  if (continuousMuse && cells) {
    cells = cells.map(({ text }) => ({ text, wrapped: false }));
  }
  const choices = new Set(prompt.optionRows);
  const radioCursor = (drawing === 'grok' || (drawing === 'chooser' && agent === 'grok')) && hasRadioCursor(rows, choices);
  let previousPhysical = false;
  const fields: Field[] = [];
  const span = region?.command;
  const stagedMuse = drawing === 'muse' && span !== undefined;
  let incomplete = region?.incomplete;
  const firstBar = span?.linePrefixes?.keys().next().value;
  // Before Muse repaints, the Voice rule and the application's command
  // slices still have their old width, even if the terminal has split them.
  const commandMargin = firstBar !== undefined ? region?.margin ?? cols : cols ?? region?.margin;
  // At the painted width a full row can carry the terminal straight into
  // Muse's indent. During reflow the same spaces can be literal command text.
  const paintedSlice = (row: number) => firstBar !== undefined && commandMargin === cols &&
    region?.continuations?.has(row);
  const paddedMenu = span && firstBar !== undefined && [first, span.last + 1, ...choices].some(row =>
    (cells?.[row]?.text ?? rows[row])?.endsWith(' '));
  let wrappedWidth = 0;
  const optionalSeparators = drawing === 'muse' || ((drawing === 'pointer' || drawing === 'chooser') &&
    ['agy', 'claude', 'codex', 'qoder'].includes(agent));
  const edgePadding = optionalSeparators || drawing === 'grok' || drawing === 'hermes' || drawing === 'panel' ||
    (drawing === 'buttons' && (agent === 'opencode' || agent === 'mimo'));
  const command: Command | undefined = span && { head: '', tail: span.omitted === undefined ? undefined : '' };
  const physicalRows: string[] = [];
  for (let row = first; row <= last; row++) {
    if (drawing === 'chooser' && countdown && row === countdown[0]) {
      row = countdown[1];
      previousPhysical = false;
      continue;
    }
    const choice = choices.has(row);
    const cell = cells?.[row];
    const physical = cell && (row >= rows.length || matchesCell(rows[row]!, cell.text, choice)) ? cell : undefined;
    let text = (row === first ? region?.heading : undefined) ?? physical?.text ?? rows[row]!;
    if (row === 0 && region?.restoreMargin) text = ' ' + text;
    // Ignore empty gutters and blank rows throughout both drawings.
    // Retain a written blank that filled the margin as wrap evidence,
    // separate from the question it pushed onto the next row.
    if ((agent === 'claude' || agent === 'grok') && !choice && emptyBoxRow(text)) {
      if (text && !text.trim() && (physical ? cells?.[row + 1]?.afterBlankWrap : text.length === cols)) {
        fields.push({ kind: 'padding', text });
      }
      previousPhysical = false;
      continue;
    }
    if (region?.rule === 'claude-permission' && text.length === region.margin && /^╌+$/u.test(text)) text = '╌';
    // Raw cells precede selection annotations. With text alone a marker can be
    // literal, so retain it along with all other unverified characters.
    const panel = drawing === 'buttons' || drawing === 'panel';
    const gutter = panel && /^ *┃/u.test(text);
    const bar = drawing === 'grok' && /^ {2}│(?: {2}|$)/u.test(text);
    const soft = !choice && !gutter && !bar && !paintedSlice(row) &&
      (physical ? previousPhysical && physical.confirmedWrap === true : confirmedBreak(row, first, rows, wraps));
    previousPhysical = !!physical;
    if (choice) text = choiceText(text, drawing, radioCursor);
    const previous = fields.at(-1);
    const inCommand = span && row >= span.first && row <= span.last;
    const sourceLine = firstBar !== undefined && row >= firstBar && inCommand && row !== span.omitted;
    // A style-only count cannot distinguish ASCII spaces from other written
    // whitespace. Without the original characters there is no reusable identity.
    if (!physical && row < last && text.length - text.trimEnd().length < (wraps?.[row]?.wrapPadding ?? 0)) return;
    if (edgePadding && (text === '' || text.endsWith(' '))) {
      // Muse fills even independently painted slices to the margin. Keep
      // explicit spaces in unpadded text and every argument slice.
      const explicit = sourceLine && !paddedMenu && !physical;
      const sliced = span && !span.gutter && (row > span.last || explicit) && region?.continuations?.has(row + 1);
      const wrapsNext = row < last && !paintedSlice(row + 1) &&
        (cells?.[row + 1]?.afterBlankWrap || confirmedBreak(row + 1, first, rows, wraps, cells));
      if (!sliced && !wrapsNext) {
        // Muse also pads the last argument row short of the margin.
        // Spaces at the end of a short source line belong to the command.
        const padded = sourceLine ? paddedMenu || stringWidth(text) === commandMargin :
          stagedMuse || (physical && stringWidth(physical.text) === cols);
        if (padded) text = text.replace(/ +$/u, '');
        const beforeChoices = drawing === 'buttons' && row + 1 === prompt.optionRows?.[0];
        if ((optionalSeparators || beforeChoices) && !choice && !soft && text === '') {
          previousPhysical = false;
          continue;
        }
      }
    }
    physicalRows.push(text);
    const indent = region?.continuations?.get(row);
    if (inCommand && row === span.first) fields.push({ kind: 'command', text: span.indent ?? '' });
    if (inCommand && row === span.omitted) continue;
    let join = soft ? '' : '\n';
    if (!soft && indent !== undefined && previous && !choice && text.startsWith(' '.repeat(indent))) {
      // Claude breaks between words. Muse can also break
      // mid-word at the margin and slices its argument list by column.
      const prior = physicalRows.at(-2)!;
      text = text.slice(indent);
      const width = inCommand ? wrappedWidth + stringWidth(prior) : undefined;
      const wordBreak = drawing === 'pointer' || drawing === 'chooser' || (inCommand && width !== commandMargin);
      // With one column left Muse can carry the separator onto the next row.
      const carried = sourceLine && width !== undefined && width + 1 === commandMargin && text.startsWith(' ');
      join = wordBreak && !carried && !prior.endsWith(' ') ? ' ' : '';
    }
    if (inCommand && command) {
      wrappedWidth = firstBar !== undefined && soft ? wrappedWidth + stringWidth(physicalRows.at(-2)!) : 0;
      const part = span.omitted !== undefined && row > span.omitted ? 'tail' : 'head';
      if (span.gutter) {
        // Strip only the gutter. A single space after the bar starts
        // a command line. A wrap supplies its own word separator.
        text = text.replace(/^ ?│ /u, '');
        join = text.startsWith(' ') ? '' : '\n';
        if (!join && command[part]?.endsWith(' ')) text = text.slice(1);
      }
      // A terminal wrap can put a literal copy of the gutter at column one.
      const prefix = span.linePrefixes?.get(row);
      if (!soft && prefix !== undefined) text = text.slice(prefix);
      // A stale wrap alone cannot establish either a continuation or a new source line.
      if (firstBar !== undefined && row !== span.first && !soft && prefix === undefined && indent === undefined) incomplete = true;
      if (drawing === 'grok' && /^ {2}│ {2}[│:] /u.test(text)) {
        if (text[5] === ':') {
          // Only a continuation of this command can turn the painted
          // final dot of its preceding slice back into a space.
          command[part] = (command[part] ?? '').replace(/·$/u, ' ');
          join = '';
        }
        text = text.slice(7);
      }
      const start = row === span.first || (span.omitted !== undefined && row === span.omitted + 1 && prefix === undefined);
      // Retain the command margin as a field. At a cut the first visible
      // row needs the same one space as an aligned continuation above it.
      if (start && span.indent && text.startsWith(span.indent)) text = ' ' + text.slice(span.indent.length);
      command[part] += (start ? '' : join) + text;
    } else if (join !== '\n' && previous && previous.kind !== 'command') previous.text += join + text;
    else fields.push({ kind: choice ? 'choice' : 'data', text });
  }
  // An all-empty answer group must stay distinct from a normalised cursor.
  const family = JSON.stringify([agent, drawing, region?.rule, radioCursor]);
  return { family, exact: JSON.stringify([family, physicalRows]), fields, command, incomplete };
}

export function visibleDecision(options: readonly string[]): VisibleDecision | undefined {
  return decisions.get(options);
}
export function decisionForReport(options: readonly string[]): string | undefined {
  return decisions.get(options)?.exact;
}

/** Retain the strongest evidence across a series of widths. A shorter
 * preview must not hide a contradiction with a previously visible row. */
function commonCommand(a: Command, b: Command): Command | undefined {
  if (a.tail === undefined && b.tail === undefined) return a.head === b.head ? b : undefined;
  if (a.tail === undefined || b.tail === undefined) {
    const [full, short] = a.tail === undefined ? [a, b] : [b, a];
    if (full.head.startsWith(short.head) && full.head.endsWith(short.tail!)) return full;
    return;
  }
  const head = a.head.length > b.head.length ? a.head : b.head;
  const tail = a.tail.length > b.tail.length ? a.tail : b.tail;
  if (head.startsWith(a.head) && head.startsWith(b.head) && tail.endsWith(a.tail) && tail.endsWith(b.tail)) return { head, tail };
}

/** Compare a clipped, folded or wrapped Claude command against the rows seen
 * during this wait. Only the start of a drawing without its title can be
 * absent. The command boundary, explanation, question and choices line up
 * from the bottom. Keep this evidence even on an exact repaint. */
export function sameClaudeCommand(old: VisibleDecision, next: VisibleDecision, resized = false): VisibleDecision | undefined {
  const a = old.claude, b = next.claude;
  if (!a || !b || a.gutter !== b.gutter) return;
  // A complete command can still have a gutter on every wrapped row.
  if (!a.partial && !b.partial && (!a.gutter || a.width === b.width)) return;
  const [long, short] = a.fields.length >= b.fields.length ? [a, b] : [b, a];
  const offset = long.fields.length - short.fields.length;
  if (offset && short.titled) return;
  // The retained evidence can be longer than an exact repaint of a clipped
  // view. Losing a heading or more command rows needs a resize of its own.
  if (!resized && !b.titled && a.visible !== b.visible) {
    if (a.fields.length > b.fields.length) return;
    if (b.command.tail !== undefined && (a.command.head.length > b.command.head.length ||
        (a.command.tail?.length ?? 0) > b.command.tail.length)) return;
  }
  if (!short.fields.every((field, i) => field.kind === long.fields[offset + i]!.kind &&
      field.text === long.fields[offset + i]!.text)) return;
  const printed = a.width === b.width ? commonCommand(a.printed, b.printed) : b.printed;
  if (!printed) return;
  // Even across widths a fold can only shorten a line at a word boundary.
  const left = a.command.head, right = b.command.head;
  const [prefix, longer] = left.length < right.length ? [left, right] : [right, left];
  if (prefix && longer.length > prefix.length && !/\s/u.test(prefix.at(-1)! + longer[prefix.length])) return;
  if (a.gutter) {
    // A clipped ending must start at a line break or include the whole
    // run of spaces. A suffix alone could hide a changed leading space.
    const x = a.command.tail ?? left, y = b.command.tail ?? right;
    const [ending, text] = x.length < y.length ? [x, y] : [y, x];
    const before = text.at(-ending.length - 1);
    if (before && (ending.startsWith(' ') ? before === ' ' : before !== '\n')) return;
  }
  const command = commonCommand(a.command, b.command);
  if (command) return { ...next, claude: { ...b, fields: long.fields, titled: long.titled, command, printed } };
}

export function decisionAtNewWidth(old: VisibleDecision, next: VisibleDecision): VisibleDecision | undefined {
  // Compare like drawings across a split, keeping the new width's own exact
  // cells for subsequent redraws. Two ordinary screens keep their old rules.
  const before = next.besidePanel ? old.paintedBox ?? old : old;
  const after = old.besidePanel ? next.paintedBox ?? next : next;
  if (old.incomplete || next.incomplete || old.family !== next.family) return;
  const left = before.fields.filter(field => field.kind !== 'padding');
  const right = after.fields.filter(field => field.kind !== 'padding');
  if (left.length !== right.length || !left.every((field, i) =>
    field.kind === right[i]!.kind && field.text === right[i]!.text)) return;
  if (!before.command && !after.command) return next;
  if (!before.command || !after.command) return;
  const evidence = commonCommand(old.evidence ?? before.command, after.command);
  if (evidence) return after.command.tail === undefined ? next : { ...next, evidence };
}

export function decisionAtKnownWidth(old: VisibleDecision, next: VisibleDecision, exact: string): VisibleDecision | undefined {
  if (next.exact !== exact) return;
  return next.command?.tail === undefined ? next : { ...next, evidence: old.evidence ?? old.command };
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
