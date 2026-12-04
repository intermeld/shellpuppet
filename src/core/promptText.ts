export const REPORT_REPAINT_GRACE_MS = 1000;

/** Text through the last written terminal cell, before selection decoration. */
export interface PromptCellRow {
  text: string;
  wrapped: boolean;
}

type Region = readonly [number, number];
type Wrap = Pick<import('./renderer.js').StyledLine, 'text' | 'wrapped' | 'wrapPadding'>;

const regions = new WeakMap<readonly string[], Region>();
const decisions = new WeakMap<readonly string[], string>();

/** Some prompts own more visible context than the answering or reasoning reader needs. */
export function reportRegion(options: readonly string[], first: number, last: number): void {
  regions.set(options, [first, last]);
}

export function identifyVisibleDecision(options: readonly string[], rows: readonly string[], bounds: Region,
  wraps?: readonly Wrap[], cells?: readonly PromptCellRow[]): void {
  const [first, last] = regions.get(options) ?? bounds;
  const logical: string[] = [];
  for (let row = first; row <= last; row++) {
    const physical = cells?.[row];
    if (physical) {
      if (row > first && physical.wrapped) logical[logical.length - 1] += physical.text;
      else logical.push(physical.text);
      continue;
    }
    const line = rows[row]!.replace(/ +$/u, '');
    const previous = wraps?.[row - 1];
    const current = wraps?.[row];
    if (row > first && current?.wrapped && current.text === line &&
        previous?.text === rows[row - 1]!.replace(/ +$/u, '')) {
      logical[logical.length - 1] += ' '.repeat(previous.wrapPadding ?? 0) + line;
    } else logical.push(line);
  }
  decisions.set(options, JSON.stringify(logical));
}

/** The private identity follows the original options through selection-only copies. */
export function decisionForReport(options: readonly string[]): string | undefined {
  return decisions.get(options);
}

export function radioLabel(text: string): string {
  return text.replace(/\([•●]\)/gu, '(○)');
}

export function normalise(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
