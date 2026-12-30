import type { AgentSignature } from '../../core/reasoning.js';
import type { StyledLine } from '../../core/renderer.js';
import type { ReadingRules } from '../types.js';
import { lastMatchingRow } from '../nudgeReading.js';
import { framedResultComposer } from '../structuralInput.js';
import { frameInk, PLAIN_RULE, TITLED_RULE } from './frame.js';

export const RULE_INDENTED = '^\\s*[─━]{10,}';

const marker = /^ > /u;
const chrome = [new RegExp(RULE_INDENTED, 'u'), /Shift\+Tab/u, /\? for shortcuts\s*$/u, /\(esc to cancel/u];

function framedComposer(lines: readonly StyledLine[], index: number) {
  return framedResultComposer(lines, index, { top: text => PLAIN_RULE.test(text) || TITLED_RULE.test(text),
    bottom: text => PLAIN_RULE.test(text), marker, ink: frameInk() },
  marker, /^\s*(?:│\s*)?❯\s*\d+\.\s+\S/u);
}

export const readingRules: ReadingRules = {
  composer(lines, index, signature, context) {
    return framedComposer(lines, index) ?? context.matches(lines[index]!, signature.composer);
  },
  contentRegion(lines) {
    const editor = lastMatchingRow(lines.map(line => line.text), marker);
    if (editor < 1 || !framedComposer(lines, editor)) return lines;
    // Qoder fills rows to the right edge. Keep genuine continuations with
    // their parent, even within a thought that runs across several rows.
    let top = editor - 1;
    while (top > 0) {
      const above = lines[top - 1]!.text;
      if (above && !chrome.some(pattern => pattern.test(above))) break;
      top--;
    }
    return lines.map((line, i) => {
      if (!line.wrapped) return line;
      const separate = i >= top || !line.text || lines[i - 1]?.text === '' ||
        marker.test(line.text) || /^ (?:Thinking|Thoughts)$/u.test(line.text) || line.text.startsWith(' ▪ ');
      return separate ? { ...line, wrapped: false } : line;
    });
  },
};

export const reading: AgentSignature = {
  // Qoder CLI 1.1.80, default thinking: a "Thinking" heading in
  // italics, then the reasoning behind a grey "│" bar in grey italics, as
  // the model works and after it has answered. Messages start with a "▪"
  // in the text colour, tool calls with a green one. While a turn runs, a
  // braille spinner line says "(esc to cancel, Ns)".
  name: 'qoder',
  programs: ['qodercli', 'qoder'],
  measured: 'Qoder CLI 1.1.80',
  composer: { text: '^ > ' },
  // The placeholder ("Type your message or @path/to/file") is grey; typed text is not.
  typed: { text: '^ > ', word: { notFg: ['#95958f'] } },
  chrome: chrome.map(pattern => ({ text: pattern.source })),
  frame: { text: RULE_INDENTED },
  busy: [{ text: '\\(esc to cancel' }],
  turn: { text: '^ > \\S' },
  reasoning: [
    // The bar by its text alone: a code span or a table inside the
    // reasoning is drawn upright, and an upright line is still reasoning.
    {
      start: { text: '^ Thinking\\s*$', lead: { italic: true } },
      continues: { text: '^ │( |$)' },
    },
    {
      start: { text: '^ Thoughts\\s*$' },
      continues: { text: '^ │( |$)' },
    },
    // The same bar on its own: the heading may have scrolled away.
    {
      start: { text: '^ │ ' },
      continues: { text: '^ │( |$)' },
    },
  ],
  answer: {
    start: { text: '^ ▪ ', lead: { fg: ['default', '#eeeeeb', '#ffffff', '#000000'] } },
    continues: { text: '^ {3}[^\\s└│]' },
  },
};
