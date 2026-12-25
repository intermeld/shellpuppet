import type { AgentSignature } from '../../core/reasoning.js';

/**
 * Grok draws its permission box behind the same bar as its reasoning: a
 * question row (`> `), a command's rows (`│` starts one, `:` continues it)
 * and option rows (`1 (○)`). These exceptions apply only where the layout
 * leaves room for a box. Above an input, only marked rows of a complete
 * box with its own key strip are kept, and the box is never a live prompt.
 */
const GROK_BOX_ROW = ' {2}(?:> |(?:\\d+| ) \\([○•●]\\) |[│:])';
// The reply shares the transcript indent across themes. Its closing row is required below.
export const answerStart = /^ {5}(?!Worked for )[^\s♦>]/u;
export const turnStart = /^ {5}>(?: |$)/u;
const ANSWER = { text: answerStart.source };
export const spinner = /^ {3}[|/\\-] \S/u;
export const barText = new RegExp(`^ {2}│(?!${GROK_BOX_ROW}) {2,}\\S`, 'u');

export const reading: AgentSignature = {
  // Grok Build 1.0.70, with the square composer frame seen in 1.0.89. While the model thinks, its
  // reasoning streams into a block behind a fading "│" bar, headed
  // "♦ Thinking…"; once it is done the block collapses to "♦ Thought for
  // Ns" with nothing under it. Messages and the answer are plain text
  // indented five spaces; tool work is a "♦" line ("♦ Edited primes.py, ran
  // 1 command"); "Worked for Ns" closes the turn. While a turn runs, a
  // spinner line ("| Thinking… 3.1s") sits above the composer's box.
  name: 'grok',
  programs: ['grok'],
  measured: 'Grok Build 1.0.70',
  composer: { text: '^ {2}│ >' },
  chrome: [{ text: '^ {2}[╭┌]' }, { text: spinner.source }, { text: '^ {3}\\S.*shift\\+tab', }],
  frame: { text: '^ {2}[╭╰┌└]' },
  busy: [{ text: '^ {3}[|/\\\\-] .* \\d+(?:\\.\\d+)?s\\s*$' }, { text: '^ {2}│ {2}♦ Thinking…' }],
  turn: { text: turnStart.source },
  reasoning: [
    {
      start: { text: '^ {2}│ {2}♦ Thinking' },
      continues: { text: `^ {2}│(?!${GROK_BOX_ROW})` },
    },
    // The spinner's label can be the model's own words about what it is
    // doing; it goes too, and the busy state still shows in the result.
    { start: { text: spinner.source } },
    // The bar on its own: the heading may have scrolled away.
    {
      start: { text: barText.source },
      continues: { text: `^ {2}│(?!${GROK_BOX_ROW})` },
    },
  ],
  answer: { start: ANSWER, continues: ANSWER, upward: true },
  trailer: { text: '^ {5}Worked for ' },
  requireTrailer: true,
  // A right-aligned time on each message row.
  tidy: ' {2,}\\d{1,2}:\\d{2}(?: ?[A-Za-z]{2})?\\s*$',
};
