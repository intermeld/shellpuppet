import type { StyledLine } from '../../core/renderer.js';
import type { ReadingRules } from '../types.js';
import { actionBox, permissionControls } from './actionBox.js';
import { composerFrame, composerSpan } from './nudge.js';

const RADIO = /^ {2}│ {2}([123]) \([○•●]\) /;
const FOOTER = /^ {2}1\/3:select\b/i;
const BAR = /^ {2}│/;
const QUESTION = /^ {2}│ {2}> /;
// The box's own marker for a command's first row. A wrap (`:`) cannot start a
// command, and reasoning text can begin with a colon.
const COMMAND_FIRST = /^ {2}│ {2}│ /;
// A row that starts Grok's reasoning inside the bar (`♦ Thinking…`, `♦ Thought for`).
const REASONING_START = /^ {2}│ {2}♦ /;

/** Grok can paint even blank rows to the right edge. The three independent
 * composer rows then look like continuations of the same line. */
function contentRegion(lines: readonly StyledLine[]): readonly StyledLine[] {
  if (!lines.some(line => line.wrapped)) return lines;
  const rows = lines.map(line => line.text);
  const frame = composerFrame(rows);
  let start: number;
  let end: number;
  if (frame) {
    if (!lines[frame.top]!.wrapped || !lines[frame.first]!.wrapped || !lines[frame.bottom]!.wrapped) return lines;
    start = frame.top;
    end = frame.bottom + 1;
  } else {
    // A permission box replaces the composer. Its bar, choices and key strip
    // must form a single run of wraps. The first screen row can start fresh.
    const box = permissionControls(rows);
    if (!box) return lines;
    start = box.firstOption;
    while (start > 0 && BAR.test(rows[start - 1]!)) start--;
    end = box.footerRow + 1;
    if (start === box.firstOption || lines.slice(Math.max(1, start), end).some(line => !line.wrapped)) return lines;
  }
  // Stop at hard breaks so genuine wraps elsewhere in scrollback survive.
  while (start > 0 && lines[start]!.wrapped) start--;
  while (lines[end]?.wrapped) end++;
  return lines.map((line, i) => i >= start && i < end ? { text: line.text, spans: line.spans } : line);
}

export const readingRules: ReadingRules = {
  contentRegion,
  composerSpan,
  claimPromptRows: (lines, prompt) => {
    const action = actionBox(lines);
    if (action) return [action.top, action.bottom];
    const options = prompt?.optionRows;
    if (options?.length !== 3 || options.some((row, i) => RADIO.exec(lines[row]?.text ?? '')?.[1] !== String(i + 1))) return null;
    const firstOption = options[0]!;
    const lastOption = options[2]!;
    const footer = lines.findIndex((line, index) => index > lastOption && FOOTER.test(line.text));
    if (footer < 0 || lines.slice(footer + 1).some((line) => !line.wrapped && line.text.trim() !== '')) return null;

    // Walk the box's bar upwards from its live radios. Physical wraps are
    // part of their parent row, even when they have no bar in column three.
    let above = firstOption - 1;
    while (above >= 0 && (lines[above]!.wrapped || BAR.test(lines[above]!.text))) above--;
    const run = lines.slice(above + 1, firstOption);

    // This claim is only for a box whose question has scrolled away. With a
    // question-shaped row on screen, reasoning text and the question cannot
    // be told apart reliably, so the ordinary claim decides, unchanged. With
    // none, a reasoning start left in the run means the rows cannot be
    // trusted. Otherwise the run must begin with a command's first-row marker:
    // reasoning sits above the question, so any other row at the top of the
    // run may be reasoning, and then nothing is claimed.
    if (run.some((line) => QUESTION.test(line.text) || REASONING_START.test(line.text))) return null;
    if (!COMMAND_FIRST.test(run[0]?.text ?? '')) return null;
    return [above + 1, footer];
  },
};
