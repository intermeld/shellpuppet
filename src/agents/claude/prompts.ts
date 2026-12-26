import { claudeEditorFrame } from './nudge.js';
import type { StyledLine } from '../../core/renderer.js';
import type { AgentModule, PromptShape } from '../types.js';
import type { DetectedPrompt } from '../../core/promptDetector.js';
import { emptyBoxRow, normalise, reportClaudeCommand, reportRegion, type ReadPromptRows } from '../../core/promptText.js';
import { stringWidth } from '../../core/stringWidth.js';
import { lastMatchingRow } from '../nudgeReading.js';
import { enterFooter } from '../codex/prompts.js';
import { COMPLETION } from './nudge.js';

// Both the warning glyph and the sentence use Claude Code's warning foreground.
export const countdownStart = /^( *)⚠\uFE0F? Claude\b/u;
const COUNTDOWN = /^⚠\uFE0F? Claude Code will automatically block this request in (?:\d+:[0-5]\d|\d+s)(?:, to avoid holding up an unattended session)? *$/u;
const WARNING_COLOURS = new Set(['#ffc107', '#966c1e', '#ffcc00', '#ff9900', 'p3', 'p11']);
const PERMISSION_TITLE = /^( *)(Bash command|PowerShell command|Edit file|Write file|Tool use)(?: +\d+ of \d+)? *$/u;
const PERMISSION_QUESTION = /^( *)(?:Do you want to proceed|Would you like to proceed|Allow this command|Approve (?:this )?command)\? *$/u;

const BREAKS_REQUEST = /^ *(?:[❯›●⎿>](?: |$)|[┌└├╭╰┏┗─╌]|[│|].*[│|] *$|\d+\. +\S)/u;

/** Use only the nearest full-width rule. A different drawing between it
 * and the question leaves the older permission reader in charge. */
function requestAbove(rows: readonly string[], question: number, margin: string,
  styled?: readonly StyledLine[], cols?: number, readRows?: ReadPromptRows) {
  let top = question - 1;
  while (top >= 0 && !/^─{10,} *$/u.test(rows[top]!)) top--;
  if (top < 0) return;
  const width = rows[top]!.trimEnd().length;
  if ((cols !== undefined && width !== cols) || claudeEditorFrame(rows.slice(0, top + 1), cols)?.bottom === top) return;

  let title = top + 1;
  while (title < question && emptyBoxRow(rows[title]!)) title++;
  if (title === question || !rows[title]!.startsWith(margin) || !/^\S/u.test(rows[title]!.slice(margin.length))) return;
  for (let i = title; i < question; i++) {
    const line = rows[i]!;
    if (emptyBoxRow(line) || (i > title && styled?.[i]?.confirmedWrap)) continue;
    if (i > title && line.trimEnd() === '╌'.repeat(width)) continue;
    // The request shares the question margin. A prompt marker, a new
    // reply, a framed table or a separate option block breaks that run.
    if (!line.startsWith(margin) || BREAKS_REQUEST.test(line)) {
      if (i > title && readRows?.(rows, i - 1, i).length === 1) continue;
      return;
    }
  }
  return { title, width };
}

// A ruled permission ends at the last label, including its indented
// continuations. The key strip below the gap varies with the operation.
function permissionLayout(rows: readonly string[], prompt: DetectedPrompt, title: number,
  readRows: ReadPromptRows, styled: readonly StyledLine[] | undefined) {
  const choices = prompt.optionRows!;
  const last = choices.at(-1)!;
  const continuations = new Map<number, number>();
  const labels: string[] = [];
  let end = last;
  for (const [i, start] of choices.entries()) {
    const column = /^ *(?:❯ *)?\d+\. +/u.exec(rows[start]!)?.[0].length;
    if (column === undefined) return;
    let stop = start;
    for (let row = start + 1; row < (choices[i + 1] ?? rows.length); row++) {
      const line = rows[row]!;
      if (emptyBoxRow(line)) {
        if (start === last) break;
        continue;
      }
      if (!styled?.[row]?.confirmedWrap) {
        if (!line.startsWith(' '.repeat(column))) break;
        continuations.set(row, column);
      }
      stop = row;
    }
    if (start === last) end = stop;
    const label = readRows(rows, start, stop).filter(line => !emptyBoxRow(line)).join(' ');
    labels.push(normalise(label.replace(/^ *❯/u, '')));
  }
  // Claude word-wraps request paragraphs at their own left margin.
  // The title, dividers and question always start independent fields.
  let previous: string | undefined;
  for (let row = title + 1; row < prompt.rows[0]; row++) {
    if (emptyBoxRow(rows[row]!)) continue;
    const indent = /^( *)[^ │╌─⚠]/u.exec(rows[row]!)?.[1];
    if (indent !== undefined && indent === previous) continuations.set(row, indent.length);
    previous = indent;
  }
  return { end, continuations, labels };
}

const COMMAND_TITLE = /^(?:Bash|PowerShell|Monitor) command$/u;
const MORE_LINES = /^ *(?:(?:…|\.\.\.) *)?\+?[1-9]\d* more lines?(?: +\(ctrl\+o to expand\))? *$/iu;

/** A command in a tall permission can lose its upper rule, heading, or
 * opening divider. Keep a second reading for comparison only. The ordinary
 * region and the prompt returned to the caller stay exactly as drawn. */
function tallCommand(rows: readonly string[], prompt: DetectedPrompt, margin: string, width: number,
  box: { title: number; layout: ReturnType<typeof permissionLayout> } | undefined, readRows: ReadPromptRows, styled?: readonly StyledLine[]) {
  const [question] = prompt.rows;
  if (!PERMISSION_QUESTION.test(rows[question]!)) return;
  const divider = '╌'.repeat(width);
  const bars: number[] = [];
  // A plain numbered chooser can have cell wrap evidence without a style
  // capture. A wrap can continue at column zero inside a ruled command.
  const frame = box ?? requestAbove(rows, question, margin, styled, width, readRows);
  const start = frame?.title ?? 0;
  const wrapped = (i: number) => i > start && i < question &&
    (styled?.[i]?.confirmedWrap || readRows(rows, i - 1, i).length === 1);
  for (let i = start; i < question; i++) {
    const row = rows[i]!;
    if (emptyBoxRow(row)) continue;
    if (row.trimEnd() === divider && !wrapped(i)) bars.push(i);
    else if (!frame && ((!row.startsWith(margin) && i !== 0) || BREAKS_REQUEST.test(row)) && !wrapped(i)) return;
  }
  if (bars.length > 2) return;
  // Only the top row can lose its left margin. Above the opening
  // divider this can be the title or the description below it.
  const clippedMargin = !frame && bars.length === 2 && bars[0] !== 0 && margin === ' ' && /^\S/u.test(rows[0]!);
  const top = (clippedMargin ? margin : '') + rows[start]!;
  const heading = top.slice(margin.length).replace(/ +\d+ of \d+ *$/u, '');
  const titled = top.startsWith(margin) && COMMAND_TITLE.test(heading);
  if (frame && !titled) return;
  // In the older drawing the indented command runs straight up to the
  // question. Without dividers require the matching control below it.
  const indented = bars.length === 0;
  const cropped = indented ? !titled : bars.length === 1;
  if (cropped && titled) return;
  let first = indented ? (titled ? start + 1 : start) : (cropped ? start : bars[0]! + 1);
  const last = (bars.at(-1) ?? question) - 1;
  while (first <= last && emptyBoxRow(rows[first]!)) first++;
  if (last < first) return;
  if (indented && !rows.slice(prompt.rows[1] + 1).some(row => /^ *Esc to cancel *$/iu.test(row))) return;
  let omitted = cropped ? first - 1 : undefined;
  for (let i = first; i <= last; i++) {
    if (emptyBoxRow(rows[i]!) || styled?.[i]?.confirmedWrap) continue;
    if (indented && !rows[i]!.startsWith(margin + ' ') && !wrapped(i)) return;
    if (!MORE_LINES.test(rows[i]!) || wrapped(i) || wrapped(i + 1)) continue;
    if (omitted !== undefined && i !== first) return;
    omitted = i;
  }
  // Claude writes one space after the bar and a second on word wraps.
  // Only the first viewport row can lose the space before the bar.
  const gutter = !indented && rows.slice(first, last + 1).every((line, index) =>
    emptyBoxRow(line) || line.startsWith(' │ ') || (first + index === 0 && line.startsWith('│ ')));
  const layout = box?.layout ?? permissionLayout(rows, prompt, titled ? start : start - 1, readRows, styled);
  if (!layout) return;
  const continuations = new Map(layout.continuations);
  if (omitted !== undefined) continuations.delete(omitted + 1);
  // A surviving closing divider still separates the command from a
  // warning. Apply the existing check to this reading alone.
  const warning = !box && !indented && styled
    ? permissionWarning(rows, question, margin, readRows, styled, start, heading, true) : undefined;
  reportClaudeCommand(prompt.options, {
    bounds: [start, layout.end], drawing: 'chooser', rule: 'claude-permission', margin: width,
    heading: titled ? margin + heading : undefined, continuations,
    restoreMargin: gutter && clippedMargin && !titled,
    command: { first, last, omitted, gutter, indent: indented ? /^ */u.exec(rows[first]!)![0] : undefined },
  }, (!indented && !box) || omitted !== undefined, warning && warning[0] > last + 1 ? warning : undefined);
}

export const permissionCountdown: NonNullable<AgentModule['permissionCountdown']> = (rows, prompt, readRows, styled, cols) => {
  const [question] = prompt.rows;
  const margin = /^( *)\S.*\? *$/u.exec(rows[question] ?? '')?.[1];
  const first = prompt.optionRows?.[0];
  if (margin === undefined || first === undefined || first <= question ||
      !rows.slice(question + 1, first).every(emptyBoxRow) ||
      !/^1\. (?:Yes|Allow)\b/u.test(prompt.options[0] ?? '') ||
      !/^\d+\. (?:No|Deny|Reject)\b/u.test(prompt.options.at(-1) ?? '')) return;

  const box = requestAbove(rows, question, margin, styled, cols);
  let title: number, operation: string;
  if (box) {
    title = box.title;
    operation = rows[title]!.slice(margin.length).replace(/ +\d+ of \d+ *$/u, '');
    const layout = permissionLayout(rows, prompt, title, readRows, styled);
    if (layout) {
      const region = reportRegion(prompt.options, title, layout.end, 'chooser', 'claude-permission');
      region.heading = margin + operation;
      region.margin = box.width;
      region.continuations = layout.continuations;
      prompt.signature = [prompt.question, ...layout.labels].join(' | ');
      tallCommand(rows, prompt, margin, box.width, { title, layout }, readRows, styled);
    }
  } else {
    if (cols) tallCommand(rows, prompt, margin, cols, undefined, readRows, styled);
    // Older drawings without the upper rule need a known heading and controls.
    if (first !== question + 1 || !PERMISSION_QUESTION.test(rows[question]!)) return;
    title = question - 1;
    while (title >= 0 && !PERMISSION_TITLE.test(rows[title]!)) title--;
    const heading = PERMISSION_TITLE.exec(rows[title] ?? '');
    if (heading?.[1] !== margin || styled?.[title]?.wrapped) return;
    operation = heading[2]!;
    const controls = rows.findIndex((row, i) => i > prompt.rows[1] && /^ *(?:Esc to cancel|Enter to confirm)\b/iu.test(row));
    if (controls !== -1 || prompt.rows[1] === rows.length - 1) {
      const region = reportRegion(prompt.options, title, controls === -1 ? prompt.rows[1] : controls - 1, 'chooser');
      region.heading = margin + operation;
    }
  }

  if (styled) return permissionWarning(rows, question, margin, readRows, styled, title, operation, !!box);
};

function permissionWarning(rows: readonly string[], question: number, margin: string, readRows: ReadPromptRows,
  styled: readonly StyledLine[], title: number, operation: string, bounded: boolean): [number, number] | undefined {
  // The status sits at the question's margin, directly above it or with one
  // blank row between them. Its first cell cannot continue a wrapped command.
  const end = rows[question - 1]?.trimEnd() === '' ? question - 2 : question - 1;
  let start = end;
  while (start > title && rows[start]!.trimEnd() !== '' && !countdownStart.test(rows[start]!)) start--;
  if (countdownStart.exec(rows[start] ?? '')?.[1] !== margin || styled[start]?.wrapped || styled[end + 1]?.wrapped) return;

  // Bash can put its built-in reason between the separator and the warning.
  const bashReason = rows[start - 1]?.startsWith(margin + '│ Dangerous rm operation on working directory or its ancestor: ');
  const separator = start - (bashReason ? 2 : 1);
  if (rows[separator]?.trimEnd() !== '' || styled[separator]?.wrapped || styled[separator + 1]?.wrapped || styled[question]?.wrapped) return;
  if (bashReason && operation !== 'Bash command') return;
  const body = readRows(rows, title + 1, separator - 1).filter(line => line.trim() !== '');
  if (!body.length) return;
  if (operation === 'Tool use') {
    // MCP arguments can share the question's margin. The captured dialog ends
    // them with the tool description before its separated warning paragraph.
    if (!body[0]!.startsWith(margin) || !/^\S.* \(MCP\) *$/u.test(body[0]!.slice(margin.length)) ||
        !body.at(-2)?.startsWith(margin + 'About ') || !body.at(-1)?.startsWith(margin + '│ ')) return;
  } else if (!bounded && !body.every(line => line.startsWith(margin + ' '))) return;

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
}

/**
 * A pointer against plain text: `❯ npm`, `> minimal`. It is the
 * inquirer.js shape, and Claude Code's own folder-trust prompt. Captures
 * indent, pointer and text. `›` is deliberately absent: Codex draws it on
 * its composer line, and every `›` chooser seen so far numbers its rows.
 */
export const pointerRows: PromptShape = { kind: 'rows', pointer: /^(\s*)([❯>])\s+(\S.*)$/ };

/** In Claude's indented reply body a chevron in prose is not option
 * focus. Read back to the start of that same body. A cropped reply or
 * a list with its own pointed option keeps the normal chooser rules. */
export function numberedReply(rows: readonly string[], options: readonly number[]): boolean {
  if (!options.every(i => /^ {2,}\d+\. +\S/u.test(rows[i]!))) return false;
  let start = options.at(-1)!;
  while (start > 0 && (!rows[start - 1]!.trim() || rows[start - 1]!.startsWith('  '))) start--;
  return start <= options[0]! && /^● \S/u.test(rows[start - 1] ?? '');
}

const CONTROL = /^ *(?:(?:press +)?enter to (?:submit|select|confirm|continue)|esc to cancel)\b/iu;

/** Start after the final option, including any descriptions between
 * choices in the drawing. A control strip closes the last description.
 * Without a strip only a separate turn at the left margin can close it. */
export function answeredChooser(rows: readonly string[], last: number, editor: number): boolean {
  const end = editor - 1; // Upper rule of the recognised input box.
  let after = last + 1;
  for (let i = after; i < end; i++) {
    if (CONTROL.test(rows[i]!)) {
      after = i + 1;
      break;
    }
  }
  const closed = after > last + 1;
  for (let i = after; i < end; i++) {
    const line = rows[i]!.trimEnd();
    if (!line) continue;
    if (!closed && line.startsWith(' ')) continue;
    // Stop at the next drawing. Never search through a panel or an
    // unrecognised footer for a transcript symbol further down.
    return /^● \S/u.test(line) || COMPLETION.test(line) || (closed && /^ {2}⎿ +\S/u.test(line));
  }
  return false;
}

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
