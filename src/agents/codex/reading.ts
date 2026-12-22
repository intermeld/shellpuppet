import type { AgentSignature } from '../../core/reasoning.js';
import type { StyledLine } from '../../core/renderer.js';
import type { ReadingRules } from '../types.js';
import { lastMatchingRow } from '../nudgeReading.js';
import { framedResultComposer } from '../structuralInput.js';

const rule = (text: string) => /^─{10,}$/u.test(text);
const marker = /^›(?: |$)/u;
export const ruledLayout = {
  top: rule, bottom: rule, marker,
  ink: (line: StyledLine) => line.spans.length === 1 && line.spans[0]?.from === 0 &&
    line.spans[0].to === line.text.length && ['#808080', 'p8'].includes(line.spans[0].fg ?? ''),
};

export const readingRules: ReadingRules = {
  composer(lines, index, signature, context) {
    return framedResultComposer(lines, index, ruledLayout, marker) ?? context.matches(lines[index]!, signature.composer);
  },
  // Codex can close the tool work just before it paints the final answer.
  trailerBeforeAnswer(line) {
    return /^▸ Worked for \d+[a-z]+(?: \d+[a-z]+)*(?: • \d{2}:\d{2})?$/u.test(line.text) &&
      line.spans[0]?.from === 0 && line.spans.at(-1)?.to === line.text.length && line.spans.every(span => span.dim);
  },
  contentRegion(lines) {
    const editor = lastMatchingRow(lines.map(line => line.text), marker);
    if (editor < 1 || !framedResultComposer(lines, editor, ruledLayout, marker)) return lines;
    // Codex can pad the whole screen to the right edge. Its frame, turn
    // markers and blank separators still delimit rows. A wrapped bullet in
    // running text cannot start an answer without a preceding blank row.
    return lines.map((line, i) => {
      if (!line.wrapped) return line;
      const separate = i >= editor - 1 || !line.text || lines[i - 1]?.text === '' ||
        marker.test(line.text) || line.text.includes('esc to interrupt') || /^(?:▸ | {2})Worked for /u.test(line.text);
      return separate ? { ...line, wrapped: false } : line;
    });
  },
};

export const reading: AgentSignature = {
  // Codex CLI 0.165.0, default view. The answer is
  // a dim "•" with plain text after it; a tool group is a dim "•" with a
  // bold heading ("Explored"), a command a bold green "•" ("Ran"). While a
  // turn runs, "Working (Ns • esc to interrupt)" sits above the composer.
  name: 'codex',
  programs: ['codex'],
  measured: 'Codex CLI 0.165.0',
  composer: { text: '^› ' },
  frame: { text: '^─{10,}$' },
  // The placeholder ("Ask Codex to do anything") is dim; typed text is not.
  typed: { text: '^› \\S', word: { dim: false } },
  chrome: [{ text: 'esc to interrupt' }],
  busy: [{ text: 'esc to interrupt' }],
  turn: { text: '^› \\S' },
  answer: {
    start: { text: '^• ', lead: { dim: true }, word: { bold: false, italic: false } },
    continues: { text: '^ {2}(?!Worked for )[^\\s└]' },
  },
  trailer: { text: '^(?:▸ | {2})Worked for ' },
  requireTrailer: true,
};
