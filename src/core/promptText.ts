import type { DetectedPrompt } from './promptDetector.js';
import { stringWidth } from './stringWidth.js';

export const REPORT_REPAINT_GRACE_MS = 1000;
export const SELECTED_OPTION_MARKER = '⟦SP:selected⟧ ';

/** Text through the last written terminal cell, before selection decoration. */
export interface PromptCellRow {
  text: string;
  wrapped: boolean;
}

type Region = readonly [number, number];
type Drawing = 'rows' | 'chooser' | 'buttons' | 'prose';
type Wrap = Pick<import('./renderer.js').StyledLine, 'text' | 'wrapped' | 'wrapPadding'>;

const regions = new WeakMap<readonly string[], { bounds: Region; drawing: Drawing }>();
const decisions = new WeakMap<readonly string[], string>();
const buttonRequests = new WeakMap<readonly string[], { question: string; rows: string[] }>();

/** A permission box may show only the first lines of the command it describes. */
export interface PermissionPreview {
  controls: string;
  command: string;
  clipped: boolean;
  canToggle: boolean;
}
const previews = new WeakMap<readonly string[], PermissionPreview>();

export function identifyPermissionPreview(options: readonly string[], preview: PermissionPreview): void {
  previews.set(options, preview);
  decisions.set(options, JSON.stringify([preview.controls, preview.command, preview.clipped]));
}

export function previewForReport(options: readonly string[]): PermissionPreview | undefined {
  return previews.get(options);
}

export function showsCommand(preview: PermissionPreview, command: string): boolean {
  return preview.command === command || (preview.clipped &&
    (preview.command ? command.startsWith(preview.command + '\n') : preview.canToggle));
}

/** A fold or resize can expose additional complete lines of the same command. */
export function matchingPreviews(a: PermissionPreview, b: PermissionPreview, resized: boolean): boolean {
  if (a.controls !== b.controls) return false;
  if (a.command === b.command) return true;
  if (!resized && a.clipped === b.clipped) return false;
  return showsCommand(a, b.command) || showsCommand(b, a.command);
}

/** Some prompts own more visible context than the answering or reasoning reader needs. */
export function reportRegion(options: readonly string[], first: number, last: number, drawing: Drawing = 'rows'): void {
  regions.set(options, { bounds: [first, last], drawing });
}

/** A reader that knows every field of its dialog can supply them directly. */
export function reportFields(options: readonly string[], fields: readonly string[]): void {
  decisions.set(options, JSON.stringify([fields, options]));
}

/** Strip only focus marks at the start of a recognised choice, never glyphs in its label. */
export function choiceText(line: string): string {
  return line.replace(/^\s*(?:│\s*)?(?:[❯›⟩>] +)?/u, '')
    .replace(/^(\d+ )\([•●]\)(?= )/u, '$1(○)');
}

export function identifyVisibleDecision(prompt: DetectedPrompt, rows: readonly string[],
  wraps?: readonly Wrap[], cells?: readonly PromptCellRow[]): void {
  const { options } = prompt;
  if (decisions.has(options)) return;
  const region = regions.get(options);
  const [first, last] = region?.bounds ?? prompt.rows;
  const logical: { row: number; text: string }[] = [];
  const choices = new Set(prompt.optionRows);
  for (let row = first; row <= last; row++) {
    const physical = cells?.[row];
    const line = physical?.text ?? rows[row]!.replace(/ +$/u, '');
    const previous = wraps?.[row - 1];
    const current = wraps?.[row];
    const wrapped = physical?.wrapped ?? (current?.wrapped && current.text === line &&
      previous?.text === rows[row - 1]!.replace(/ +$/u, ''));
    // A freshly painted panel can retain xterm's wrap flag. Its left
    // gutter starts a new row even when the old drawing wrapped there.
    const newGutter = region?.drawing === 'buttons' && /^ *┃/u.test(line);
    if (row > first && wrapped && !newGutter && !choices.has(row)) {
      logical[logical.length - 1]!.text += (physical ? '' : ' '.repeat(previous?.wrapPadding ?? 0)) + line;
    } else logical.push({ row, text: line });
  }
  // Button captions and the headline come from the signature match. The
  // private request between them can distinguish identical sets of controls.
  if (region?.drawing === 'buttons') {
    const request = logical.map(line => line.text.replace(/^ *┃(?: {2})?/u, '').replace(/ +$/u, ''));
    while (request[0] === '') request.shift();
    while (request.at(-1) === '') request.pop();
    decisions.set(options, JSON.stringify([prompt.question, request, options]));
    buttonRequests.set(options, { question: prompt.question, rows: request });
    return;
  }
  if (region?.drawing === 'prose') {
    // Join application-wrapped words within the question and each choice.
    // Preserve choice boundaries even if two adjacent labels read as one.
    const fields: string[][] = [[]];
    for (const line of logical) {
      if (choices.has(line.row)) fields.push([]);
      const words = line.text.replace(/^ *┃ {2}/u, '').trim();
      if (words && words !== '┃') fields.at(-1)!.push(choices.has(line.row) ? choiceText(words) : words);
    }
    decisions.set(options, JSON.stringify(fields.map(words => words.join(' '))));
    return;
  }
  const text = logical.filter(line => !(region?.drawing === 'chooser' && /^[ ─━═]*[─━═][ ─━═]*$/u.test(line.text)))
    .map(line => region?.drawing === 'chooser' && choices.has(line.row) ? choiceText(line.text).trimEnd() : line.text);
  decisions.set(options, JSON.stringify(text));
}

/** The private identity follows the original options through selection-only copies. */
export function decisionForReport(options: readonly string[]): string | undefined {
  return decisions.get(options);
}

/** OpenCode draws a five-column inset on both sides of a full-width request.
 * A short hard line stays significant. Only a word which would overflow the
 * panel, or a token split at its right edge, can be a visual continuation. */
function* requestCharacters(rows: readonly string[], cols: number): Generator<string | null> {
  const width = cols - 10;
  for (const [index, text] of rows.entries()) {
    const previous = rows[index - 1];
    if (previous !== undefined) {
      const word = /^\S+/u.exec(text)?.[0];
      const used = stringWidth(previous);
      const couldWrap = word && used <= width && used + 1 + stringWidth(word) > width;
      yield couldWrap ? null : '\n';
    }
    yield* text;
  }
}

export function matchingButtonReflow(before: readonly string[], oldCols: number, after: readonly string[], cols: number): boolean {
  const old = buttonRequests.get(before), current = buttonRequests.get(after);
  if (!old || !current || old.question !== current.question || before.length !== after.length ||
      before.some((label, i) => label !== after[i])) return false;
  const left = requestCharacters(old.rows, oldCols), right = requestCharacters(current.rows, cols);
  let a = left.next(), b = right.next();
  while (!a.done && !b.done) {
    // The other drawing shows whether the wrap fell inside a token or consumed a space.
    if (a.value === b.value) {
      a = left.next();
      b = right.next();
    } else if (a.value === null) {
      a = left.next();
      if (b.value === ' ' || b.value === '\n') b = right.next();
    } else if (b.value === null) {
      b = right.next();
      if (a.value === ' ' || a.value === '\n') a = left.next();
    } else return false;
  }
  return a.done === b.done;
}

export function radioLabel(text: string): string {
  return text.replace(/\([•●]\)/gu, '(○)');
}

export function normalise(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
