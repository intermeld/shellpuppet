import type { PromptShape } from '../types.js';
import type { DetectedPrompt } from '../../core/promptDetector.js';
import { normalise } from '../../core/promptText.js';
import { stringWidth } from '../../core/stringWidth.js';
import { lastMatchingRow } from '../nudgeReading.js';
import { enterFooter } from '../codex/prompts.js';

/**
 * A pointer against plain text: `❯ npm`, `> minimal`. It is the
 * inquirer.js shape, and Claude Code's own folder-trust prompt. Captures
 * indent, pointer and text. `›` is deliberately absent: Codex draws it on
 * its composer line, and every `›` chooser seen so far numbers its rows.
 */
export const pointerRows: PromptShape = { kind: 'rows', pointer: /^(\s*)([❯>])\s+(\S.*)$/ };

const DRAFT_INSTRUCTION = 'Send or clear your message to answer';
const DRAFT_FOOTER = DRAFT_INSTRUCTION + ' · ctrl+s to stash';

function questionWithDraft(raw: string[]): DetectedPrompt | null {
  const editor = lastMatchingRow(raw, /^❯(?:\s|$)/u);
  const editorRule = (raw[editor - 1] ?? '').trimEnd();
  if (!/^─{10,}/u.test(editorRule)) return null;
  // The effort indicator, when shown, sits between the footer and the editor rule.
  let end = editor - 2;
  if (/ · \/effort\s*$/u.test(raw[end] ?? '')) end--;
  let footer = end;
  while (footer >= 0 && raw[footer]!.trim() && !/^ *Send\b/u.test(raw[footer]!)) footer--;
  if (footer < 0 || !/^ *Send\b/u.test(raw[footer]!)) return null;
  let controls = '';
  for (let row = footer; row <= end; row++) {
    // A physical wrap can split a word or drop its separating space.
    if (DRAFT_FOOTER[controls.length] === ' ') controls += ' ';
    controls += raw[row]!.trim();
  }
  const clipped = controls.endsWith('…') && controls.startsWith(DRAFT_INSTRUCTION) && DRAFT_FOOTER.startsWith(controls.slice(0, -1));
  if (controls !== DRAFT_FOOTER && controls !== DRAFT_INSTRUCTION && !clipped) return null;

  // Every body row is indented. The first flush-left row above the footer
  // must be the panel's own rule, with the Ask heading immediately below.
  let top = footer - 1;
  while (top >= 0 && (raw[top]!.startsWith('  ') || !raw[top]!.trim())) top--;
  const panelRule = (raw[top] ?? '').trimEnd();
  const header = top + 1;
  if (!/^─{10,}$/u.test(panelRule) || panelRule.length !== stringWidth(editorRule) ||
    !/^ {2}Ask · \S/u.test(raw[header] ?? '')) return null;
  const heading: string[] = [];
  const options: string[] = [];
  for (let row = header + 1; row < footer; row++) {
    const line = raw[row]!;
    if (!line.trim()) continue;
    const option = /^ {4}(\d+)\. +\S/u.exec(line);
    if (option) {
      if (option[1] !== String(options.length + 1)) return null;
      options.push(normalise(line));
    } else if (!options.length && /^ {2}\S/u.test(line)) {
      heading.push(line.replace(/^ {2}(?:│ +)?/u, ''));
    } else if (!options.length || !/^ {5,}\S/u.test(line)) return null;
  }
  if (!heading.length || options.length < 2) return null;
  const question = normalise(heading.join(' '));
  // Focus belongs to the draft, so option styling cannot select an answer.
  return { question, options, signature: [question, ...options].join(' | '), rows: [header, end], basis: 'footer' };
}

export const prompts: PromptShape[] = [pointerRows, enterFooter, { kind: 'menu', order: 1, detect: questionWithDraft }, {
  kind: 'rows',
  numbered: /^\s*(?:│\s*)?❯\s*(\d+)\.\s+\S/,
  marker: /❯/,
  // Every spinner verb ends in an ellipsis; a completed turn does not.
  busy: /^\s*[·✢✳✶✻✽*] [^…]+…(?: \(.*\))?\s*$/i,
}];
