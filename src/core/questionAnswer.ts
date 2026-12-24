import { claudeQuestionWithDraft } from '../agents/claude/prompts.js';
import type { DetectedPrompt } from './promptDetector.js';

/** Keep a program's prose from being mistaken for a choice in an open menu. */
export function canTypeQuestionAnswer(text: string, prompt: DetectedPrompt, screen: string,
  agent?: string): boolean {
  const answer = text.trim();
  if (!answer) return false;
  // Claude Code's question panel has its own reply editor below the choices.
  const panel = agent === 'claude' ? claudeQuestionWithDraft(screen) : null;
  if (panel && (prompt.signature === panel.signature ||
      (prompt.rows[0] === panel.rows[0] && prompt.rows[1] === panel.rows[1]))) return true;
  const rows = screen.split('\n');
  if (prompt.options.length === 0 &&
      /\b(?:enter|type|provide|paste|input|tell|describe|explain|answer|reply|code|password|name|token|feedback|message)\b/iu.test(prompt.question) &&
      rows.slice(prompt.rows[0]).some(row => /^\s*(?:│\s*)?[>❯›]\s*(?:│\s*)?$/u.test(row))) return true;

  if (Array.from(answer).length === 1) return true;
  const folded = answer.toLocaleLowerCase();
  for (const option of prompt.options) {
    const label = option.trim().toLocaleLowerCase();
    if (folded === label) return true;
    const withoutNumber = label.replace(/^\d+(?:[.)]\s*|\s+\([○•●]\)\s*|\s+)/u, '')
      .replace(/^\([○•●]\)\s*/u, '');
    const withoutKey = withoutNumber.replace(/^[[(][a-z][\])]\s*/iu, '');
    if (folded === withoutNumber || folded === withoutKey) return true;
    const number = /^\d+(?=[.)\s])/u.exec(label)?.[0];
    if (number !== undefined && folded === number) return true;
    const key = /^[[(]([a-z0-9]+)[\])]/iu.exec(label)?.[1];
    if (key !== undefined && folded === key.toLocaleLowerCase()) return true;
    const trailingKey = /\s{2,}([a-z0-9]+)$/iu.exec(option)?.[1];
    if (trailingKey !== undefined && folded === trailingKey.toLocaleLowerCase()) return true;
  }
  // An unreadable option list may still have a short answer such as yes or a code.
  return prompt.options.length === 0 && Array.from(answer).length <= 8 && !/\s/u.test(answer);
}
