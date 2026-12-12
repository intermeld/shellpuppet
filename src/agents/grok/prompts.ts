import type { PromptRows, PromptShape } from '../types.js';
import { reportRegion, normalise, radioLabel } from '../../core/promptText.js';
import { actionBox } from './actionBox.js';

/**
 * Grok's permission question row: two spaces, the bar, two spaces, `>`,
 * then a space. With or without a question mark, that row is the question
 * the box is asking. The composer is `│ >` with one space and does not match.
 */
const GROK_BOX_QUESTION = /^ {2}│ {2}> /;
/** Bar text in that same box: two spaces, the bar, two spaces, a word. */
const GROK_BAR_TEXT = /^ {2}│ {2}\S/;
/** The bare bar row that closes a command off from the reasoning above it. */
const GROK_BARE_BAR = /^ {2}│\s*$/;
/**
 * A line that starts Grok's reasoning. The command walk does not see the
 * signature. The thinking header is itself bar text, so the walk would
 * otherwise take it; the spinner is not bar text, and a run below it is
 * still closed off by it.
 */
const GROK_REASONING_START = /^ {2}│ {2}♦ Thinking|^ {3}[|/\\-] \S/;
const GROK_CONTINUATION = /^ {2}│ {2}:/u;
// A trailing $? is a shell status token. A separate question mark can end a chooser headline.
const GROK_PLAIN_QUESTION = /(?<!\$)\?\s*$/u;

/**
 * An option with its key after it, as Grok's folder-trust question draws
 * them: `Yes, proceed        y`. The label, two or more spaces, then a single
 * letter ending the line. Captures indent, label and key.
 */
const KEY_HINT_ROW = /^(\s*)(\S.*?)\s{2,}([a-z])$/i;
/**
 * Where an older Grok box's command starts. The command is plain bar text
 * above the radios. The walk may cross the one bare bar between that text
 * and the radios. It stops at the next bare bar, or at a line that starts
 * Grok's reasoning (`♦ Thinking`, or the spinner). The run is taken only
 * when a line in it is command evidence: the box's `│  > ` question row,
 * a `$`, or a `:` continuation. Otherwise the run is the same shape as
 * reasoning, and the radios stay the start.
 */
const commandAboveRadios: NonNullable<PromptRows['commandRegion']> = (raw, firstOption, questionRow) => {
  const text = (index: number): string => (raw[index] ?? '').trimEnd();
  if (!/^ {2}│ {2}\d+ \([○•●]\) /.test(text(firstOption))) return undefined;
  const above = firstOption - 1;
  const gap = GROK_BARE_BAR.test(text(above));
  const end = gap ? above : firstOption;
  let cursor = end - 1;
  while (cursor >= 0 && GROK_BAR_TEXT.test(text(cursor)) && !GROK_REASONING_START.test(text(cursor))) cursor--;
  const start = cursor + 1;
  const closed = GROK_BARE_BAR.test(text(cursor)) || GROK_REASONING_START.test(text(cursor));
  // Without the upper boundary, only a box question already found by the
  // reader can claim the command below it. A leading dollar may be prose.
  const croppedQuestion = cursor < 0 && questionRow === start && GROK_BOX_QUESTION.test(text(start)) && start + 1 < end;
  if (!closed && !croppedQuestion) return undefined;

  const lines = raw.slice(start, end);
  const marked = lines.some(line => GROK_BOX_QUESTION.test(line.trimEnd()) || GROK_CONTINUATION.test(line));
  const hasDollar = lines.some(line => line.includes('$'));
  if (!marked && !hasDollar) return undefined;

  // A dollar anywhere retains the block. An unmarked question such as
  // "Is $25 within budget?" can own those rows and still be an ordinary chooser.
  const permission = marked || lines.some(line => line.includes('$') &&
    (line.startsWith('  │  $ ') || !GROK_PLAIN_QUESTION.test(line)));
  const commandText = permission && hasDollar
    ? lines.map(line => line.slice(5).replace(/^> /u, '')).join('\n') : undefined;
  return { firstRow: start, commandText, notice: permission ? { kind: 'permission' } : undefined };
};

/** Numbered radio choices are also a generic chooser shape. */
export const radioRows: PromptShape = {
  kind: 'rows',
  numbered: /^\s*(?:│\s*)?(?:[❯›]\s*|>\s*)?(\d+)\s+\([○•●]\)\s+\S/,
  marker: /\([•●]\)/,
};

const actionMenu: PromptShape = {
  kind: 'menu', order: 1,
  detect: (raw, _lines, _tail, _busy, _viewportRows, styled) => {
    const box = actionBox(raw, styled);
    if (!box) return null;
    const options = raw.slice(box.firstOption, box.bottom).map((line) => normalise(line.slice(5)));
    const question = box.question === undefined ? options[0]! : normalise(box.question);
    const signature = [radioLabel(question), ...options.map(radioLabel)].join(' | ');
    reportRegion(options, box.top, box.bottom - 1, 'grok',
      box.questionRow === undefined ? undefined : [box.questionRow, box.questionRow]);
    return {
      question, options, signature, notice: { kind: 'permission' }, selectedOption: box.selectedRow - box.firstOption,
      optionRows: options.map((_, index) => box.firstOption + index),
      // Only the styled claim establishes ownership of the command and action.
      rows: [box.firstOption, box.bottom - 1], basis: 'frame',
    };
  },
};

export const prompts: PromptShape[] = [actionMenu, radioRows, {
  kind: 'rows', keyHint: KEY_HINT_ROW,
  questionPrefix: GROK_BOX_QUESTION, commandRegion: commandAboveRadios,
}];
