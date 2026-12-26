import { stringWidth } from '../../core/stringWidth.js';
import { lastMatchingRow } from '../nudgeReading.js';
import type { NudgeView } from '../types.js';

// A pointer, a radio choice or a slash list can own the keyboard even if
// the terminal still has a visible cursor in the input box.
const CONTROL = /^(?:[❯›>▶→╭┌│]|(?:\d+ +)?\([○•●]\)(?: |$)|\/[\w.:-]+(?: {2,}|$))|\[(?:y\/n|n\/y)\]$/iu;
const SHORTCUT = /\S {2,}\w+\+\w+$/u;

// A hint occupies one or two consecutive rows above a blank separator.
// Its wording and punctuation change independently of the controls.
function hintOnly(rows: readonly string[]) {
  const first = rows.findIndex(row => row.trim());
  if (first < 0) return true;
  const last = lastMatchingRow(rows, /\S/u);
  if (last - first > 1 || last === rows.length - 1) return false;
  const hint = rows.slice(first, last + 1);
  if (hint.length === 2 && hint.every(row => row.startsWith('   /'))) return false;
  return hint.every(row => /^ {3}\S/u.test(row) && !CONTROL.test(row.trimStart()));
}

/** Account for every five-space row above the editor with one complete panel. */
export function welcomePanel(view: NudgeView, before: readonly string[], first: number, frameWidth: number): boolean {
  const top = before[first]!;
  if (!/^ {5}╭─+╮$/u.test(top)) return false;
  // A shortcut box in an answer can be just wide enough for its labels.
  // The welcome panel sits centrally over the two-space input frame.
  const width = stringWidth(top);
  const leftGap = 5 - 2;
  const rightGap = frameWidth - width;
  if (Math.abs(leftGap - rightGap) > 1) return false;
  const bottom = before.indexOf(top.replace('╭', '╰').replace('╮', '╯'), first + 1);
  if (bottom < 0 || !hintOnly(before.slice(bottom + 1))) return false;
  // Only the workspace heading may precede the panel.
  const heading = before.slice(0, first).filter(row => row.trim());
  if (heading.length > 1 || heading.some(row => !/^ {2}[^\s│╭┌>]/u.test(row))) return false;

  let shortcuts = 0;
  const backgrounds = new Set<string | null>();
  for (let row = first + 1; row < bottom; row++) {
    const line = before[row]!;
    if (!/^ {5}│.*│$/u.test(line) || stringWidth(line) !== width) return false;
    const body = line.slice(6, -1).trim();
    if (!body) {
      backgrounds.clear();
      continue;
    }
    if (CONTROL.test(body)) return false;
    if (SHORTCUT.test(body)) shortcuts++;
    // Compare neighbouring labels within each block, independently of
    // the theme. A lone highlighted item contradicts the editor caret.
    const start = line.indexOf(body);
    const spans = view.styled?.[row]?.spans;
    if (spans?.some(span => span.inverse)) return false;
    backgrounds.add(spans?.find(span => span.from <= start && start < span.to)?.bg ?? null);
    if (backgrounds.size > 1) return false;
  }
  return shortcuts >= 2;
}
