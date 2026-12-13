import type { AgentModule, PromptShape } from '../types.js';
import type { DetectedPrompt } from '../../core/promptDetector.js';
import { normalise } from '../../core/promptText.js';
import { stringWidth } from '../../core/stringWidth.js';
import { lastMatchingRow } from '../nudgeReading.js';
import { enterFooter } from '../codex/prompts.js';

// The 2.1.34x warning may wrap across the terminal or at a word in the UI.
const COUNTDOWN = /^(?: *⚠\uFE0F? | {0,2})Claude Code will automatically block this request in (?:\d+:[0-5]\d|\d+s), to avoid holding up an unattended session *$/u;
const WARNING_START = /^(?: *⚠\uFE0F? | {0,2})Claude\b/u;
const PERMISSION_TITLE = /^ *(?:Bash command|PowerShell command|Edit file|Write file) *$/u;
const PERMISSION_QUESTION = /^ *(?:Do you want to proceed|Would you like to proceed|Allow this command|Approve (?:this )?command)\? *$/u;

export const permissionCountdown: NonNullable<AgentModule['permissionCountdown']> = (rows, prompt, readRows) => {
  const [question, lastChoice] = prompt.rows;
  if (!rows[question]?.trimEnd().endsWith('?') || !/^1\. (?:Yes|Allow)\b/u.test(prompt.options[0] ?? '') ||
      !/^\d+\. (?:No|Deny|Reject)\b/u.test(prompt.options.at(-1) ?? '')) return;

  let heading = question - 1;
  while (heading >= 0 && !PERMISSION_TITLE.test(rows[heading]!)) heading--;
  if (heading < 0 && !PERMISSION_QUESTION.test(rows[question])) return;

  const matches = (start: number, end: number) => {
    // Either edge of a physical row may still be part of a longer command.
    if (start > 0 && readRows(rows, start - 1, start).length === 1) return false;
    if (end + 1 < rows.length && readRows(rows, end, end + 1).length === 1) return false;
    const lines = readRows(rows, start, end);
    if (COUNTDOWN.test(lines.join(''))) return true;
    const text = lines.map((line, i) => i === 0 ? line.replace(/ +$/u, '') : line.replace(/^ +| +$/gu, '')).join(' ');
    return COUNTDOWN.test(text);
  };
  // The warning above the question ends at the question's separator. An
  // identical sentence in a command or an earlier explanation stays literal.
  let end = question - 1;
  while (end >= 0 && rows[end] === '') end--;
  let start = end;
  while (start > heading && rows[start] !== '' && !WARNING_START.test(rows[start]!)) start--;
  const hasRequestBefore = (row: number) => rows.slice(heading + 1, row).some(line => line.trim() !== '');
  if (start > heading && WARNING_START.test(rows[start]!) && hasRequestBefore(start) && matches(start, end)) return [start, end];
  // Between the question and the first choice the warning must occupy the
  // entire gap, with the request itself already visible above the question.
  const firstChoice = prompt.optionRows?.[0];
  if (firstChoice !== undefined && hasRequestBefore(question)) {
    start = question + 1;
    end = firstChoice - 1;
    while (start <= end && rows[start] === '') start++;
    while (end >= start && rows[end] === '') end--;
    if (start <= end && WARNING_START.test(rows[start]!) && matches(start, end)) return [start, end];
  }
  // Below the last option, only the status paragraph before the key hint or
  // the end of the screen can be the countdown. Keep option continuations.
  start = lastChoice + 1;
  while (rows[start] === '') start++;
  if (!WARNING_START.test(rows[start] ?? '')) return;
  if (start === lastChoice + 1 && /^ {3}/u.test(rows[start]!)) return;
  end = start;
  while (end + 1 < rows.length && rows[end + 1] !== '' && !/^ *Esc to cancel(?:$| · )/u.test(rows[end + 1]!)) end++;
  if (matches(start, end)) return [start, end];
};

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
