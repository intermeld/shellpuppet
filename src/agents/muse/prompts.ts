import type { DetectedPrompt } from '../../core/promptDetector.js';
import type { PromptLine as Line, PromptShape } from '../types.js';
import { normalise, reportRegion } from '../../core/promptText.js';
import { stringWidth } from '../../core/stringWidth.js';
import { laterWidget, menuIsHistorical } from '../structuralInput.js';
import { voiceFrame } from './input.js';

import type { StyledLine } from '../../core/renderer.js';

/** A plain Muse heading can precede the moment its keys become active. */
export const MUSE_MENU_SETTLE_MS = 1_500;
const QUESTION_ROWS = 60;

function approvalQuestion(text: string): boolean {
  return /^Would .+ like to run the following command\?$/.test(text) ||
    /^Would .+ like to allow this tool action\?$/.test(text);
}

/** After rejecting an old or quoted approval, don't build a generic chooser
 * from a pointer in its command and the remaining unmarked choices. */
export function afterMuseApproval(raw: string[], tail: Line[]): Line[] {
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i]!;
    const marker = /^ *⟩ ([1-4])\. \S/u.exec(line.text);
    if (!marker) continue;
    const first = line.index + 1 - Number(marker[1]);
    if (first < 1) break;
    const above = raw.slice(Math.max(0, first - QUESTION_ROWS), first);
    if (!above.some(row => approvalQuestion(row.trim()))) break;
    let end = line.index + 1;
    while (/^ +[2-4]\. /u.test(raw[end] ?? '')) end++;
    return tail.filter(row => row.index >= end);
  }
  return tail;
}

const OMITTED = /^ *… [1-9]\d* command rows? omitted(?: +\S+(?: \S+)* view full command)? *$/u;

/** The omission row can replace the entire command, including its $ label.
 * The stage still locates the argument list independently of the preview. */
function commandLayout(raw: string[], first: number, stage: number, end: number) {
  let command = first;
  while (command < stage && raw[command]!.trimEnd() === '') command++;
  if (command >= stage) return;
  let last = end;
  while (last > stage + 1 && raw[last - 1]!.trimEnd() === '') last--;
  if (stage + 1 < last && !raw[stage + 1]?.startsWith('  Current argv: [')) return;
  const continuations = new Map<number, number>();
  let omitted: number | undefined;
  for (let row = command; row < last; row++) {
    if (row === stage || row === stage + 1) continue;
    const text = raw[row]!;
    if (row < stage && OMITTED.test(text)) {
      if (omitted !== undefined) return;
      omitted = row;
    } else if (row === command) {
      if (!text.startsWith('  $ ')) return;
    } else {
      const indent = row < stage ? 4 : 16;
      if (!text.startsWith(' '.repeat(indent)) || text.length === indent) return;
      continuations.set(row, indent);
    }
  }
  const hidden = omitted === command && command + 1 === stage;
  const incomplete = hidden && (stage + 1 >= last || !raw[last - 1]!.trimEnd().endsWith(']'));
  return { continuations, command: { first: command, last: stage - 1, omitted }, incomplete };
}

/** Muse's approval and trust menus use ⟩ with numbered rows and no composer. */
export function musePrompt(raw: string[], tail: Line[]): DetectedPrompt | null {
  const selected = [...tail].reverse().find((line) => /^⟩ [1-4](?:\. | {2})/.test(line.text));
  if (selected === undefined) return null;
  const marker = /^⟩ ([1-4])(\. | {2})/.exec(selected.text);
  if (marker === null) return null;
  const selectedOption = Number(marker[1]) - 1;
  const approval = marker[2] === '. ';
  const first = selected.index - selectedOption;
  // Muse omits the workspace-wide choice for script blocks and some commands.
  // The staged form says "Abort the entire command"; the plain form ends with
  // another decline answered with Esc. A visible third choice keeps three.
  const second = raw[first + 1] ?? '';
  const staged = /^(?:⟩ | {2})2\. Abort the entire command\s*\(esc\)/.test(second);
  const plainDecline = !staged && /^(?:⟩ | {2})2\. \S.*\(esc\)\s*$/.test(second) &&
    !/^(?:⟩ | {2})3\. \S/.test(raw[first + 2] ?? '');
  const twoOptionApproval = approval && (staged || plainDecline);
  // A tool-action approval adds a fourth choice, so count the visible numbered
  // rows. A command approval still needs all three unless it is a two-choice form.
  let numbered = 0;
  while (numbered < 4 && new RegExp(`^(?:⟩ | {2})${String(numbered + 1)}\\. \\S`).test(raw[first + numbered] ?? '')) numbered++;
  const count = !approval ? 2 : twoOptionApproval ? 2 : numbered === 4 ? 4 : 3;
  if (selectedOption >= count) return null;
  const options: string[] = [];
  const optionRows: number[] = [];
  for (let offset = 0; offset < count; offset++) {
    const row = first + offset;
    const text = (raw[row] ?? '').trimEnd();
    const prefix = `${offset === selectedOption ? '⟩ ' : '  '}${String(offset + 1)}${approval ? '. ' : '  '}`;
    if (!text.startsWith(prefix) || text.slice(prefix.length).trim() === '') return null;
    options.push(normalise(text.replace(/^⟩ /, '')));
    optionRows.push(row);
  }
  // Walk the visible menu itself: a long wrapped command can put the heading
  // beyond the tail and more than ten rows above the first choice. Muse draws
  // its own markers at the left edge. An indented one can belong to the
  // command, but only cross it inside an approval under the voice rule.
  let question: Line | undefined;
  let indentedBoundary = false;
  for (let index = first - 1; index >= 0 && first - index <= QUESTION_ROWS; index--) {
    const text = (raw[index] ?? '').trimEnd();
    if (approvalQuestion(text) || text === 'Do you trust this workspace?') {
      if (indentedBoundary && !voiceFrame.top(raw[index - 1]?.trimEnd() ?? '')) return null;
      question = { text, index };
      break;
    }
    if (approval && /^⟩ [1-4]\. /u.test(text)) break;
    if (/^\s*(?:[◆◇◈]|❯(?:\s|$)|[─━═]{2,})/u.test(text)) {
      if (!approval || !text.startsWith('  ')) break;
      indentedBoundary = true;
    }
  }
  if (question === undefined) return null;
  if (approval !== question.text.startsWith('Would ')) return null;
  // A quoted menu inside an answer has no new Muse input border before it.
  const before = raw.slice(0, question.index);
  let border = -1;
  for (let index = before.length - 1; index >= 0; index--) {
    if (/^\s*── .*Voice input/.test(before[index]!)) { border = index; break; }
  }
  if (before.slice(border + 1).some((line) => /^\s*◆/.test(line))) return null;
  // Every live plain approval sits directly under that border; a quotation
  // whose answer marker has scrolled away does not.
  if (plainDecline && (border < 0 || border !== question.index - 1)) return null;
  const body = raw.slice(question.index, first);
  const stage = approval ? body.findIndex(line => /^ {2}Stage \d+\/\d+$/.test(line.trimEnd())) : -1;
  const lastOption = optionRows[optionRows.length - 1]!;
  const activity = (line: string) => (
    /^[◇◈◆] .*esc to interrupt\)/u.test(line) || /^└ (?:Hooks running|last event|Meta Model )/u.test(line));
  const resumedWork = raw.slice(lastOption + 1).some(line => {
    if (approval && voiceFrame.marker.test(line)) return true;
    return activity(approval && line.startsWith('  ') ? line.slice(2) : line);
  });
  if (menuIsHistorical(raw, lastOption) || laterWidget(raw, lastOption)?.kind === 'dialog' || resumedWork) return null;
  const region = reportRegion(options, question.index, lastOption, 'muse');
  if (stage >= 0) {
    const layout = commandLayout(raw, question.index + 1, question.index + stage, first);
    region.continuations = layout?.continuations;
    region.command = layout?.command;
    region.incomplete = layout?.incomplete;
  }
  if (approval && border === question.index - 1 && border >= 0 && raw[border]!.endsWith('─')) {
    region.margin = stringWidth(raw[border]!);
  }
  return {
    question: question.text,
    notice: { kind: 'permission' },
    options,
    selectedOption,
    optionRows,
    signature: [question.text, body[stage] ?? '', ...options].join(' | '),
    rows: [question.index, optionRows[optionRows.length - 1]!],
    basis: 'marker',
  };
}

/** Tracks the visible menu block, independently of activity above it. */
export class MusePromptSettler {
  private menu: string | null = null;
  private since = 0;

  /** A plain staged menu may become answerable without another repaint. */
  pending(now: number): boolean {
    return this.menu !== null && now - this.since < MUSE_MENU_SETTLE_MS;
  }

  settle(prompt: DetectedPrompt | null, screen: string, now: number, styled?: readonly StyledLine[], observe = true): DetectedPrompt | null {
    if (prompt === null) {
      if (observe) this.menu = null;
      return null;
    }
    if (!prompt.question.startsWith('Would ') || !prompt.signature.includes('Stage ') ||
      prompt.optionRows === undefined) {
      if (observe) this.menu = null;
      return prompt;
    }
    const atRow = styled?.[prompt.rows[0]];
    const heading = atRow?.text === prompt.question ? atRow :
      [...(styled ?? [])].reverse().find((line) => line.text === prompt.question);
    const bold = heading !== undefined && heading.spans.some((span) =>
      span.bold && span.to - span.from >= prompt.question.length / 2);
    if (bold) {
      if (observe) this.menu = null;
      return prompt;
    }
    // The heading to the last option row: a status footer below may tick.
    const block = screen.split('\n').slice(prompt.rows[0], prompt.rows[1] + 1).join('\n');
    if (block !== this.menu) {
      if (!observe) return null;
      this.menu = block;
      this.since = now;
    }
    return now - this.since >= MUSE_MENU_SETTLE_MS ? prompt : null;
  }
}

export const prompts: PromptShape[] = [{ kind: 'rows', styledHeading: /^Would .+ like to run the following command\?$/ },
  { kind: 'rows', styledHeading: /^Would .+ like to allow this tool action\?$/ }, { kind: 'menu', order: 0, detect: (raw, _lines, tail) => musePrompt(raw, tail) }];
