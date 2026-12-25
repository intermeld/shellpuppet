import type { StyledLine } from '../../core/renderer.js';
import { stringWidth } from '../../core/stringWidth.js';
import type { ReadingRules } from '../types.js';
import { actionBox, boxBody, permissionControls } from './actionBox.js';
import { composerFrame, composerSpan } from './nudge.js';
import { answerStart, barText, spinner, turnStart } from './reading.js';

const RADIO = /^ {2}│ {2}([123]) \([○•●]\) /;
const FOOTER = /^ {2}1\/3:select\b/i;
const BAR = /^ {2}│/;
const QUESTION = /^ {2}│ {2}> /;
// The box's own marker for a command's first row. A wrap (`:`) cannot start a
// command, and reasoning text can begin with a colon.
const COMMAND_FIRST = /^ {2}│ {2}│ /;
// A row that starts Grok's reasoning inside the bar (`♦ Thinking…`, `♦ Thought for`).
const REASONING_START = /^ {2}│ {2}♦ /;

// Scrollback and partial screens can lack the controls that prove a panel.
// Use a possible divider only to hide reasoning on its right.
const PANEL_ROW = /^.{3,}?│( {2}│.*| {3}[|/\\-] \S.*)$/u;
const CHOICE = /^ {2}│ {2}(?:\d+| ) \([○•●]\) /u;
const panelRow = (text: string) => PANEL_ROW.exec(text)?.[1];

/** Above an input the box is transcript. Keep only its marked rows when
 * the choices and key strip agree. It never claims a live prompt. */
function reasoningRows(lines: readonly StyledLine[]) {
  const rows = lines.map(line => line.text);
  const frame = composerFrame(rows);
  const hidden = new Set<number>();
  if (frame) {
    for (let i = 0; i < frame.top; i++) {
      if (BAR.test(rows[i]!) || PANEL_ROW.test(rows[i]!)) hidden.add(i);
    }
    const before = rows.slice(0, frame.top);
    const box = permissionControls(before);
    if (!box || before.slice(box.footerRow + 1).some(row => row.trim())) return hidden;
    // The nearest question bounds the command. A quote in the thought
    // above it can have exactly the same question and command markers.
    for (let i = box.firstOption - 1; i >= 0; i--) {
      if (boxBody(rows[i]) === undefined || REASONING_START.test(rows[i]!)) break;
      if (!QUESTION.test(rows[i]!)) continue;
      if (!COMMAND_FIRST.test(rows[i + 1]!)) break;
      if (rows[i - 1] === '  │') hidden.delete(i - 1);
      for (let j = i; j <= box.bottom; j++) {
        if (j === i || j >= box.firstOption || rows[j] === '  │' || /^[│:] /u.test(boxBody(rows[j]) ?? '')) hidden.delete(j);
      }
      break;
    }
    return hidden;
  }

  // A live choice can confirm a box before its separator has been drawn.
  // Otherwise a quote and code under a heading are part of the thought.
  const body = rows.map(text => panelRow(text) ?? text);
  let question = -1;
  let live = -1;
  for (const [i, row] of body.entries()) {
    if (QUESTION.test(row)) question = i;
    if (CHOICE.test(row)) live = question;
  }
  let block: 'heading' | 'quote' | undefined;
  for (const [i, row] of body.entries()) {
    if (!BAR.test(row) || row === '  │' || i === live) block = undefined;
    else if (REASONING_START.test(row)) block = 'heading';
    else if (block && QUESTION.test(row) && COMMAND_FIRST.test(body[i + 1] ?? '')) block = 'quote';
    if (block === 'quote') hidden.add(i);
  }
  return hidden;
}

/** Grok lays out its own rows. A bar or spinner can start a block even
 * when the preceding row ran to the right edge, with or without a box. */
function contentRegion(lines: readonly StyledLine[], result = false): readonly StyledLine[] {
  const rows = lines.map(line => line.text);
  const frame = composerFrame(rows);
  const box = frame ? null : permissionControls(rows);
  let start = lines.length;
  let end = 0;
  // Only the whole frame establishes boundaries for ordinary transcript rows.
  if (box) {
    start = box.firstOption;
    while (start > 0 && BAR.test(rows[start - 1]!)) start--;
    if (start < box.firstOption && lines.slice(Math.max(1, start), box.footerRow + 1).every(line => line.wrapped)) {
      end = box.footerRow + 1;
    }
  } else if (frame && lines[frame.top]!.wrapped && lines[frame.first]!.wrapped && lines[frame.bottom]!.wrapped) {
    start = frame.top;
    end = frame.bottom + 1;
    // Only the input frame gives us a width to distinguish padding
    // from genuine continuations above the box.
    while (start > 0 && lines[start]!.wrapped) start--;
    while (lines[end]?.wrapped) end++;
  }
  const width = frame && stringWidth(rows[frame.top]!);
  let panelBlock: 'command' | 'reasoning' | undefined;
  return lines.map((line, i) => {
    const right = panelRow(line.text);
    // A marked command can have plain continuations before its radios.
    if (right) {
      if (COMMAND_FIRST.test(right)) panelBlock = 'command';
      else if (spinner.test(right) || REASONING_START.test(right)) panelBlock = 'reasoning';
      else if (panelBlock === 'command') {
        if (right === '  │') panelBlock = undefined;
      } else if (right !== '  │') panelBlock = barText.test(right) ? 'reasoning' : undefined;
      if (right === '  │' && QUESTION.test(panelRow(rows[i + 1] ?? '') ?? '')) {
        return { text: line.text, spans: line.spans };
      }
      if (panelBlock === 'reasoning') return { text: right, spans: [] };
    } else if (line.text) panelBlock = undefined;
    if (!line.wrapped) return line;
    const above = lines[i - 1];
    // A time or a scroll bar can reach the margin on any row. A request
    // always starts a new turn, even when only its marker has appeared.
    if (turnStart.test(line.text) || (result && (/^ {5}Worked for /u.test(line.text) ||
        (above && turnStart.test(above.text) && answerStart.test(line.text))))) {
      return { text: line.text, spans: line.spans };
    }
    const inkToEdge = above && width && stringWidth(above.text) >= width;
    const inRun = i >= start && i < end;
    // Outside a repaint a real wrap can resemble a spinner. Only the
    // result reader follows further wraps up to a closing Worked for row.
    let next = i + 1;
    if (result && !inRun && spinner.test(line.text) && above && answerStart.test(above.text)) {
      while (lines[next]?.wrapped && !/^ {5}\S/u.test(rows[next]!) &&
             !BAR.test(rows[next]!) && !spinner.test(rows[next]!)) next++;
    }
    const answerWrap = !inRun && inkToEdge && !above.wrapPadding && answerStart.test(above.text) &&
      /^ {5}(?:Worked for |> )/u.test(rows[next] ?? '');
    const painted = inRun && (!frame || i >= frame.top || !inkToEdge);
    // Keep the action box's wrap evidence for the ink checks below.
    const bar = BAR.test(line.text) && ((frame && i < frame.top) || barText.test(line.text) || boxBody(line) === undefined);
    const separate = !line.text || bar || i === frame?.top ||
      (spinner.test(line.text) ? !answerWrap : painted);
    return separate ? { text: line.text, spans: line.spans } : line;
  });
}

export const readingRules: ReadingRules = {
  contentRegion,
  reasoningRows,
  resultRegion: lines => contentRegion(lines, true),
  composerSpan,
  claimPromptRows: (lines, prompt) => {
    if (composerFrame(lines.map(line => line.text))) return null;
    const action = actionBox(lines);
    if (action) return [action.top, action.bottom];
    // The question and first command arrive before the choices. Keep the
    // command's own rows until the next heading, spinner or end of the box.
    if (!prompt) {
      let last = lines.length - 1;
      for (let i = last; i >= 0; i--) {
        const row = lines[i]!;
        // Once choices appear the usual ink and footer checks must pass.
        if (CHOICE.test(row.text)) return null;
        if (QUESTION.test(row.text)) {
          if (i >= last || !COMMAND_FIRST.test(lines[i + 1]!.text)) return null;
          return [lines[i - 1]?.text === '  │' ? i - 1 : i, last];
        }
        if (REASONING_START.test(row.text) || spinner.test(row.text) ||
            (!BAR.test(row.text) && !row.wrapped)) last = i - 1;
      }
      return null;
    }
    const options = prompt.optionRows;
    if (options?.length !== 3 || options.some((row, i) => RADIO.exec(lines[row]?.text ?? '')?.[1] !== String(i + 1))) return null;
    const firstOption = options[0]!;
    const lastOption = options[2]!;
    const footer = lines.findIndex((line, index) => index > lastOption && FOOTER.test(line.text));
    if (footer < 0 || lines.slice(footer + 1).some((line) => !line.wrapped && line.text.trim() !== '')) return null;

    // Walk the box's bar upwards from its live radios. Physical wraps are
    // part of their parent row, even when they have no bar in column three.
    let above = firstOption - 1;
    while (above >= 0 && (lines[above]!.wrapped || BAR.test(lines[above]!.text))) {
      // A bare bar immediately before a marked command closes off the
      // transcript even if the question itself has gone.
      if (lines[above]!.text === '  │' && COMMAND_FIRST.test(lines[above + 1]!.text)) break;
      above--;
    }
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
    return [lines[above]?.text === '  │' ? above : above + 1, footer];
  },
};
