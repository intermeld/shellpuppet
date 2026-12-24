import type { AgentModule, PromptShape } from '../types.js';
import type { DetectedPrompt } from '../../core/promptDetector.js';
import { normalise, reportRegion } from '../../core/promptText.js';
import { stringWidth } from '../../core/stringWidth.js';
import { lastMatchingRow } from '../nudgeReading.js';
import { enterFooter } from '../codex/prompts.js';

// Both the warning glyph and the sentence use Claude Code's warning foreground.
export const countdownStart = /^( *)⚠\uFE0F? Claude\b/u;
const COUNTDOWN = /^⚠\uFE0F? Claude Code will automatically block this request in (?:\d+:[0-5]\d|\d+s), to avoid holding up an unattended session *$/u;
const WARNING_COLOURS = new Set(['#ffc107', '#966c1e', '#ffcc00', '#ff9900', 'p3', 'p11']);
const PERMISSION_TITLE = /^( *)(Bash command|PowerShell command|Edit file|Write file|Tool use)(?: +\d+ of \d+)? *$/u;
const PERMISSION_QUESTION = /^( *)(?:Do you want to proceed|Would you like to proceed|Allow this command|Approve (?:this )?command)\? *$/u;

export const permissionCountdown: NonNullable<AgentModule['permissionCountdown']> = (rows, prompt, readRows, styled) => {
  const [question] = prompt.rows;
  const margin = PERMISSION_QUESTION.exec(rows[question] ?? '')?.[1];
  if (margin === undefined || prompt.optionRows?.[0] !== question + 1 ||
      !/^1\. (?:Yes|Allow)\b/u.test(prompt.options[0] ?? '') ||
      !/^\d+\. (?:No|Deny|Reject)\b/u.test(prompt.options.at(-1) ?? '')) return;

  // The status sits at the question's margin, directly above it or with one
  // blank row between them. Its first cell cannot continue a wrapped command.
  const end = rows[question - 1] === '' ? question - 2 : question - 1;
  let start = end;
  while (start >= 0 && rows[start] !== '' && !countdownStart.test(rows[start]!)) start--;
  if (countdownStart.exec(rows[start] ?? '')?.[1] !== margin || styled[start]?.wrapped || styled[end + 1]?.wrapped) return;

  // Bash can put its built-in reason between the separator and the warning.
  const bashReason = rows[start - 1]?.startsWith(margin + '│ Dangerous rm operation on working directory or its ancestor: ');
  const separator = start - (bashReason ? 2 : 1);
  if (rows[separator] !== '' || styled[separator]?.wrapped || styled[separator + 1]?.wrapped || styled[question]?.wrapped) return;
  let title = separator - 1;
  while (title >= 0 && !PERMISSION_TITLE.test(rows[title]!)) title--;
  const heading = PERMISSION_TITLE.exec(rows[title] ?? '');
  if (heading?.[1] !== margin || (bashReason && heading[2] !== 'Bash command')) return;
  const body = readRows(rows, title + 1, separator - 1).filter(line => line.trim() !== '');
  if (!body.length) return;
  if (heading[2] === 'Tool use') {
    // MCP arguments can share the question's margin. The captured dialog ends
    // them with the tool description before its separated warning paragraph.
    if (!body[0]!.startsWith(margin) || !/^\S.* \(MCP\) *$/u.test(body[0]!.slice(margin.length)) ||
        !body.at(-2)?.startsWith(margin + 'About ') || !body.at(-1)?.startsWith(margin + '│ ')) return;
  } else if (!body.every(line => line.startsWith(margin + ' '))) return;

  // A filtered or stale viewport cannot lend its ink to different screen text.
  for (let i = title; i <= question; i++) {
    if (styled[i]?.text !== rows[i]!.trimEnd()) return;
  }
  const fg = styled[start]!.spans.find(span => span.from <= margin.length && margin.length < span.to)?.fg;
  if (!fg || !WARNING_COLOURS.has(fg)) return;
  const questionInk = styled[question]!.spans.find(span => span.from <= margin.length && margin.length < span.to);
  if (!questionInk || questionInk.fg === fg) return;
  for (let i = start; i <= end; i++) {
    const line = styled[i]!;
    for (const word of line.text.matchAll(/\S+/gu)) {
      if (!line.spans.some(span => span.from <= word.index && span.to >= word.index + word[0].length &&
          span.fg === fg && span.bg === null && !span.bold && !span.dim && !span.italic && !span.inverse)) return;
    }
  }

  const logical = readRows(rows, start, end);
  // Terminal soft wraps are already joined. Claude also draws word-wrapped
  // continuations itself, aligned with the question in the same warning ink.
  if (!logical.every(line => line.startsWith(margin))) return;
  const text = logical.map(line => line.slice(margin.length).replace(/ +$/u, '')).join(' ');
  if (COUNTDOWN.test(text)) return [start, end];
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
  let lastBodyRow = header;
  for (let row = header + 1; row < footer; row++) {
    const line = raw[row]!;
    if (!line.trim()) continue;
    lastBodyRow = row;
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
  // The keyboard hint can wrap or clip while the same question owns the panel.
  reportRegion(options, header, lastBodyRow);
  // Focus belongs to the draft, so option styling cannot select an answer.
  return { question, options, signature: [question, ...options].join(' | '), rows: [header, end], basis: 'footer' };
}

/** The Ask panel whose reply field is open, including a wrapped or cut footer. */
export function claudeQuestionWithDraft(screen: string): DetectedPrompt | null {
  return questionWithDraft(screen.split('\n'));
}

/** During a redraw the detector can report just the controls, or use the
 * first option as the headline. The review panel needs no question line. */
export function completeClaudeQuestion(prompt: DetectedPrompt, screen: string): boolean {
  if (prompt.options.length < 2) return false;
  const first = prompt.optionRows?.[0];
  if (first === undefined) return true; // A recognised dialog or reply field.
  const review = /^(?:1\. )?Submit answers$/iu.test(prompt.options[0]!);
  if (prompt.rows[0] === first && !review) return false;
  const controls = screen.split('\n').slice(prompt.rows[1] + 1).join(' ');
  return /\benter to (?:select|submit|confirm|continue)\b/iu.test(controls);
}

export const prompts: PromptShape[] = [pointerRows, enterFooter, { kind: 'menu', order: 1, detect: questionWithDraft }, {
  kind: 'rows',
  numbered: /^\s*(?:│\s*)?❯\s*(\d+)\.\s+\S/,
  marker: /❯/,
  // Every spinner verb ends in an ellipsis; a completed turn does not.
  busy: /^\s*[·✢✳✶✻✽*] [^…]+…(?: \(.*\))?\s*$/i,
}];
