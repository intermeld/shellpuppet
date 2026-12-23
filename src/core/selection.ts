/** Text-only annotation for a menu choice selected by cell styling. */
import { detectPrompt, SELECTED_OPTION_MARKER } from './promptDetector.js';
import type { DetectedPrompt } from './promptDetector.js';
import type { StyledLine } from './renderer.js';

interface Selection {
  option: number;
  row: number;
  column?: number;
}

/** A style must cover at least half the option's visible text, not just an icon. */
function highlighted(line: StyledLine): boolean {
  const visible = Array.from({ length: line.text.length }, (_, index) => index)
    .filter((index) => line.text.charAt(index).trim() !== '');
  if (visible.length === 0) return false;
  let covered = 0;
  for (const index of visible) {
    if (line.spans.some((span) => span.from <= index && index < span.to && (span.inverse || span.bg !== null))) covered++;
  }
  return covered * 2 >= visible.length;
}

/** A permission button takes the gutter's ink as its background across the whole label. */
function selectedButton(line: StyledLine, row: number, options: string[]): Selection | null {
  const gutter = line.text.indexOf('┃');
  const accent = line.spans.find(span => span.from <= gutter && gutter < span.to)?.fg;
  if (!accent) return null;
  let selected: Selection | null = null;
  for (const [option, label] of options.entries()) {
    const column = line.text.indexOf(label);
    if (column < 0) return null;
    const spans = line.spans.filter(span => span.from < column + label.length && span.to > column);
    if (!spans.some(span => span.bg === accent)) continue;
    if (selected || !spans.every(span => span.bg === accent)) return null;
    selected = { option, row, column };
  }
  return selected;
}

function selectedOption(lines: readonly StyledLine[], detected?: DetectedPrompt | null): Selection | null {
  const prompt = detected === undefined ? detectPrompt(lines.map((line) => line.text).join('\n')) : detected;
  if (prompt?.optionRows === undefined || prompt.optionRows.length < 2) return null;
  const first = prompt.optionRows[0]!;
  const line = lines[first];
  if (line && prompt.optionRows.every(row => row === first)) return selectedButton(line, first, prompt.options);
  const selected = prompt.optionRows.flatMap((row, option) => {
    const line = lines[row];
    return line !== undefined && highlighted(line) ? [{ option, row }] : [];
  });
  // More than one highlighted row is a colour scheme, not a clear selection.
  return selected.length === 1 ? selected[0]! : null;
}

/** Preserve all original text unless one recognised menu row has unique emphasis. */
export function markSelectedOption(lines: readonly StyledLine[], prompt?: DetectedPrompt | null,
  menu: readonly StyledLine[] = lines): string[] {
  const output = lines.map((line) => line.text);
  const selected = selectedOption(menu, prompt);
  if (selected !== null) output[selected.row] = mark(output[selected.row]!, selected.column);
  return output;
}

/** Apply the same marker after reasoning rows have been removed or collapsed. */
export function markFilteredSelectedOption(filtered: readonly string[], source: readonly StyledLine[], agent = 'generic'): string[] {
  const output = [...filtered];
  const selected = selectedOption(source, detectPrompt(source.map(line => line.text).join('\n'), agent));
  if (selected === null) return output;
  const prompt = detectPrompt(output.join('\n'), agent);
  const row = prompt?.optionRows?.[selected.option];
  if (row !== undefined && output[row] === source[selected.row]!.text) {
    output[row] = mark(source[selected.row]!.text, selected.column);
  }
  return output;
}

function mark(text: string, column = 0): string {
  return text.slice(0, column) + SELECTED_OPTION_MARKER + text.slice(column);
}
