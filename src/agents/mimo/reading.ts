import type { AgentSignature } from '../../core/reasoning.js';
import { COMPLETED_REPLY } from '../structuralInput.js';

// An interrupted turn can finish with just the mode and model, plus controls.
export const UNTIMED_REPLY = /^ {5}▣ {2}[^\s·][^·]* · [^\s·][^·]*$/u;

// ConPTY can leave the previous key's last letter against the new key.
const interrupt = /\be?esc (?:to )?interrupt\b/u;
const mutedThought = { text: '^ {5,}[^\\s▣]', lead: { fg: ['#808080'] } };

export function interruptVisible(footer: readonly string[]): boolean {
  return footer.some(row => interrupt.test(row)) ||
    (/\be?esc\b/u.test(footer[0] ?? '') && /\binterrupt\b/u.test(footer[1] ?? ''));
}

export const reading: AgentSignature = {
  // MiMoCode 0.1.16, built from OpenCode: no reasoning text
  // is drawn by default. A collapsed "+ Thought: Ns" sits before each tool group and
  // before the answer; tool calls are boxes behind a bar drawn in the
  // background colour, the person's prompt and the composer behind one in
  // the agent's colour. The answer is plain paragraphs closed by a build
  // footer, which can omit the elapsed time. A side
  // panel on the right shares the rows (the session's title, context and
  // cost). The composer can hold a suggestion of its own after a turn.
  name: 'mimo',
  programs: ['mimo', 'mimocode', 'mimo-code'],
  measured: 'MiMoCode 0.1.16',
  composer: { text: '^ {2}╹▀+' },
  chrome: [{ text: '^ {2}┃', lead: { notFg: ['#0a0a0a', '#fb7185'] } }],
  busy: [{ text: interrupt.source }],
  turn: { text: '^ {2}┃', lead: { notFg: ['#0a0a0a', '#fb7185'] } },
  // Opening a collapsed thought adds two spaces to its body. With
  // thoughts always visible, the body uses muted ink at the reply inset.
  reasoning: [
    { start: { text: '^ {5}- Thought(?::|$)' }, continues: { text: '^ {7,}\\S' } },
    { start: { text: '^ {5}[⠀-⣿] Thinking\\b' }, continues: mutedThought },
    { start: { text: '^ {5}Thought: ', lead: { notFg: ['default', '#eeeeee', '#ffffff', '#000000'] } },
      continues: mutedThought },
  ],
  answer: {
    start: { text: '^ {5}[^\\s→+⠀-⣿▣]' },
    continues: { text: '^ {5}[^\\s→+⠀-⣿▣]' },
    upward: true,
  },
  trailer: { text: COMPLETED_REPLY.source + '|' + UNTIMED_REPLY.source },
  requireTrailer: true,
  // The scrollbar, the side panel and the copy button, on the same rows.
  tidy: '\\s+[⎘█].*$',
};
