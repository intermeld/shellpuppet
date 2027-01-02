import type { DetectedPrompt } from '../../core/promptDetector.js';
import type { NudgeView, PromptShape } from '../types.js';
import { normalise, reportRegion, SELECTED_OPTION_MARKER } from '../../core/promptText.js';

import type { DialogSignature } from '../../core/dialogs.js';
import type { StyledLine } from '../../core/renderer.js';
import { barFrame, barHistoryLine, barHistoryText } from '../barFrame.js';
import { COMPLETED_REPLY, laterCompletedReply, menuIsHistorical } from '../structuralInput.js';

/** The fixed controls at the foot of OpenCode and MiMo Code's question menu. */
const QUESTION_MENU_FOOTER = /^ *┃ {2}↑↓ select {2}enter submit {2}esc dismiss\s*$/u;
const QUESTION_MENU_HEADER = /^ *┃ {2}Questions\s*$/u;
const QUESTION_MENU_OPTION = /^ *┃ {2}([1-9]\d*)\. (\S.*)$/u;
const QUESTION_MENU_DESCRIPTION = /^ *┃ {5}\S/u;
const QUESTION_MENU_TEXT = /^ *┃ {2}(\S.*)$/u;
const QUESTION_MENU_BAR = /^ *┃\s*$/u;

interface OptionRange {
  numbered: number;
  last: number;
}

/** Numbered answers, their indented rows and the question above their separator. */
function questionBody(raw: readonly string[], end: number) {
  let divider = end;
  while (QUESTION_MENU_OPTION.test(raw[divider] ?? '') || QUESTION_MENU_DESCRIPTION.test(raw[divider] ?? '')) divider--;
  if (!QUESTION_MENU_BAR.test(raw[divider] ?? '')) return null;

  const options: string[] = [];
  const optionRanges: OptionRange[] = [];
  for (let i = divider + 1; i <= end; i++) {
    const option = QUESTION_MENU_OPTION.exec(raw[i]!);
    if (option === null) {
      const previous = optionRanges.at(-1);
      if (!previous) return null;
      previous.last = i;
      continue;
    }
    if (option[1] !== String(options.length + 1)) return null;
    options.push(normalise(option[2]!));
    optionRanges.push({ numbered: i, last: i });
  }
  if (options.length < 2) return null;

  let row = divider - 1;
  while (QUESTION_MENU_BAR.test(raw[row] ?? '')) row--;
  const questionEnd = row;
  const question: string[] = [];
  for (; row >= 0; row--) {
    const text = QUESTION_MENU_TEXT.exec(raw[row]!);
    if (!text || QUESTION_MENU_OPTION.test(raw[row]!)) break;
    question.push(text[1]!);
  }
  if (!question.length) return null;
  return { question: normalise(question.reverse().join(' ')), first: row + 1, questionEnd, options,
    optionRanges, optionRows: optionRanges.map(range => range.numbered) };
}

/** Compare content, including selection, without relying on viewport coordinates.
 * Scrolling can remove the beginning of a turn. */
function inEarlierTurn(old: readonly StyledLine[] | undefined, current: readonly StyledLine[] | undefined,
  first: number, last: number, requireLead = false): boolean {
  if (!old || !current?.[last]) return false;
  const lines = current.slice(first, last + 1);
  // A second copy below the quotation is a new panel.
  const copies = (rows: readonly StyledLine[], lead = false) => rows.filter((line, index) =>
    line.text === lines[0]!.text && (!lead || QUESTION_MENU_TEXT.test(rows[index - 1]?.text ?? '')) &&
    lines.every((row, i) => row.text === rows[index + i]?.text &&
      JSON.stringify(row.spans) === JSON.stringify(rows[index + i]!.spans))).length;
  return copies(old, requireLead) >= copies(current.slice(0, last + 1));
}

/** An exact dialog signature can occur inside the user's previous message.
 * A standalone permission request must still block typing. */
export function quotedBarPermission(prompt: DetectedPrompt, view: NudgeView): boolean {
  if (prompt.notice?.kind !== 'permission' || prompt.selectedOption !== undefined || !view.barBefore) return false;
  const [title, choices] = prompt.rows;
  const frame = barFrame(view, view.barBefore.agent);
  if (!frame) return false;
  const current = view.styled?.slice(0, choices + 1).map(line => barHistoryLine(line, frame.end));
  return inEarlierTurn(view.barBefore.above, current, title, choices, true);
}

/** The question reader normally retires a menu above a newer editor.
 * A redraw can leave the old editor visible under new controls. */
export function newBarControls(view: NudgeView, top: number, end = barFrame(view, view.barBefore?.agent)?.end): boolean {
  if (end === undefined) return false;
  // Use this drawing's edge even after a resize. A sidebar beside an empty
  // divider must not hide a new question from the structural check.
  const styled = view.styled?.slice(0, top).map(line => barHistoryLine(line, end));
  const rows = styled?.map(line => line.text) ?? view.rows.slice(0, top).map(row => barHistoryText(row, end));
  const earlier = (from: number, to: number) => inEarlierTurn(view.barBefore?.above, styled, from, to);
  let last = top - 1;
  while (last >= 0 && !/^ *┃/u.test(rows[last]!)) {
    if (COMPLETED_REPLY.test(rows[last]!) || /^ *(?:╹▀{8,}|▣ {2}\S)/u.test(rows[last]!)) return false;
    last--;
  }
  const gutter = /^ *┃/u.exec(rows[last] ?? '')?.[0];
  if (!gutter) return false;
  let first = last;
  while (first > 0 && rows[first - 1]!.startsWith(gutter)) first--;
  let heading: number | undefined;
  for (let i = first; i <= last; i++) {
    const row = rows[i]!;
    const text = row.slice(gutter.length).trim();
    if (/^△\s+\S/u.test(text)) heading = i;
    if (heading !== undefined && i > heading && /\S {2,}\S/u.test(text)) {
      // A selected permission button uses the gutter ink as its fill.
      const spans = styled?.[i]?.spans ?? [];
      const ink = spans.find(span => span.from < gutter.length && span.to >= gutter.length)?.fg;
      const marked = spans.some(span => span.to > gutter.length && (span.inverse || (ink && span.bg === ink)));
      if ((marked || /⇆ \S.*? {2,}enter \S/u.test(text)) && !earlier(heading, i)) return true;
    }
    if (/^\/\S+ .*┃$/u.test(text) && !earlier(first, i)) return true;
    if (!QUESTION_MENU_OPTION.test(row) && !QUESTION_MENU_DESCRIPTION.test(row)) continue;
    while (i < last && (QUESTION_MENU_OPTION.test(rows[i + 1]!) || QUESTION_MENU_DESCRIPTION.test(rows[i + 1]!))) i++;
    const body = questionBody(rows, i);
    if (!body) continue;
    let keys = i + 1;
    while (keys <= last && QUESTION_MENU_BAR.test(rows[keys]!)) keys++;
    const controls = keys <= last && /^ *┃ +↑↓ \S.*? {2,}enter \S/u.test(rows[keys]!);
    const fills = body.optionRows.map(index => {
      const label = rows[index]!.indexOf('. ') + 2;
      const span = styled?.[index]?.spans.find(run => run.from <= label && run.to > label);
      return span?.inverse || span?.bg;
    });
    const selected = fills.some(fill => fill && fills.indexOf(fill) === fills.lastIndexOf(fill));
    if ((controls || selected) && !earlier(body.first, controls ? keys : i)) return true;
  }
  return false;
}

function hasClippedOptions(raw: readonly string[]): boolean {
  const last = raw.at(-1) ?? '';
  const offset = last.startsWith(SELECTED_OPTION_MARKER) ? SELECTED_OPTION_MARKER.length : 0;
  if (!last.startsWith('  ┃  ', offset)) return false;
  let second = false;
  for (let i = raw.length - 1; i > 0; i--) {
    const line = raw[i]!.replace(/^⟦SP:selected⟧ /u, '');
    const option = QUESTION_MENU_OPTION.exec(line);
    if (option?.[1] === '1') return second && QUESTION_MENU_BAR.test(raw[i - 1]!);
    if (option?.[1] === '2') second = true;
    if (!option && !QUESTION_MENU_DESCRIPTION.test(line)) return false;
  }
  return false;
}

/** Status text below the controls does not answer the question. */
function questionFooter(raw: readonly string[], busy?: (text: string) => boolean): number | undefined {
  for (let row = raw.length - 1; row >= 0; row--) {
    const text = raw[row]!.trimEnd();
    if (!text) continue;
    if (QUESTION_MENU_FOOTER.test(text)) return menuIsHistorical(raw, row) || laterCompletedReply(raw, row) ? undefined : row;
    if (busy?.(text) || /\besc (?:to )?interrupt\b/u.test(text) ||
        /^ *┃ {2}\S/u.test(text) || /^ *╹▀{8,}/u.test(text) ||
        /^\s*[╭┌][─━═]{2,}/u.test(text) ||
        /^[●◆] \S/u.test(text)) break;
  }
  return undefined;
}

function clippedEnd(raw: readonly string[], viewportRows?: number): number | undefined {
  if (viewportRows !== undefined && raw.length !== viewportRows) return undefined;
  for (let row = raw.length - 1; row >= 0; row--) {
    const text = raw[row]!.trimEnd();
    if (QUESTION_MENU_OPTION.test(text) || QUESTION_MENU_DESCRIPTION.test(text)) {
      return hasClippedOptions(raw.slice(0, row + 1)) ? row : undefined;
    }
    if (QUESTION_MENU_FOOTER.test(text) || QUESTION_MENU_BAR.test(text) || /^ *┃ {2}\S/u.test(text) ||
        /\besc (?:to )?interrupt\b/u.test(text) ||
        /^\s*[╭┌][─━═]{2,}/u.test(text)) return undefined;
  }
  return undefined;
}

/** The renderer requests styles for clipped choices and for focus on a fitting menu. */
export function hasClippedQuestionShape(raw: readonly string[], viewportRows?: number): boolean {
  return clippedEnd(raw, viewportRows) !== undefined || questionFooter(raw) !== undefined;
}

// The measured default themes. In the headerless panel the active number and
// label use different inks on a raised background.
const panels = [
  { gutter: '#fab283', header: true, text: '#eeeeee', number: '#fab283', label: '#fab283', fill: '#141414' },
  { gutter: '#23344b', header: true, text: '#ffffff', number: '#7699fe', label: '#7699fe', fill: '#141414' },
  { gutter: '#818cf8', header: false, text: '#eeeeee', number: '#cc8657', label: '#ff8a3c', fill: '#1e1e1e' },
];

function panelStyle(line: StyledLine, from: number, to: number, ink: string, fill = '#141414'): boolean {
  for (const span of line.spans) {
    if (span.to <= from) continue;
    if (span.from > from || span.fg !== ink || span.bg !== fill ||
        span.bold || span.dim || span.italic || span.inverse) return false;
    if (span.to >= to) return true;
    from = span.to;
  }
  return false;
}

function focusedChoice(line: StyledLine, label: number, panel: (typeof panels)[number]): boolean {
  // The blank after the number can retain its old ink as the focus moves.
  return panelStyle(line, 5, label - 1, panel.number, panel.fill) &&
    panelStyle(line, label, line.text.length, panel.label, panel.fill);
}

function fittingSelection(raw: string[], first: number, optionRanges: OptionRange[], styled?: readonly StyledLine[]): number | undefined {
  if (!styled || styled.length !== raw.length) return undefined;
  const header = QUESTION_MENU_HEADER.test(raw[first - 2] ?? '');
  const firstChoice = styled[optionRanges[0]!.numbered];
  const panel = firstChoice && panels.find(p => p.header === header && panelStyle(firstChoice, 2, 3, p.gutter));
  if (!panel) return undefined;
  const panelRow = (row: number) => {
    const line = styled[row];
    return line && line.text === raw[row]!.trimEnd() && line.text.startsWith('  ┃') && panelStyle(line, 2, 3, panel.gutter)
      ? line : undefined;
  };
  let selected: number | undefined;
  for (const [index, { numbered, last }] of optionRanges.entries()) {
    const line = panelRow(numbered);
    if (!line) return undefined;
    const label = line.text.indexOf('. ') + 2;
    const focused = focusedChoice(line, label, panel);
    if (focused) {
      if (selected !== undefined) return undefined;
      selected = index;
    } else if (!panelStyle(line, label, line.text.length, panel.text)) return undefined;

    // Wrapped labels and descriptions share an indent. Grey starts the description,
    // which must stay grey until the next numbered answer.
    let description = false;
    for (let row = numbered + 1; row <= last; row++) {
      const continuation = panelRow(row);
      if (!continuation) return undefined;
      const end = continuation.text.length;
      if (panelStyle(continuation, 8, end, '#808080')) description = true;
      else if (description || !panelStyle(continuation, 8, end, focused ? panel.label : panel.text,
        focused ? panel.fill : '#141414')) return undefined;
    }
  }
  return selected;
}

/** The numbered block must reach the bottom of the viewport in the panel's own colours. */
function clippedQuestionMenu(raw: string[], busy: (text: string) => boolean, viewportRows?: number, styled?: readonly StyledLine[]): DetectedPrompt | null {
  const last = clippedEnd(raw, viewportRows);
  if (!styled || styled.length !== raw.length || last === undefined) return null;
  const body = questionBody(raw, last);
  if (!body) return null;
  const { first, questionEnd, question, options, optionRows } = body;
  const header = QUESTION_MENU_HEADER.test(raw[first - 2] ?? '');
  const top = header ? first - 3 : first - 1;
  if (!QUESTION_MENU_BAR.test(raw[top] ?? '') || !QUESTION_MENU_BAR.test(raw[first - 1] ?? '')) return null;
  const panel = panels.find(p => p.header === header && panelStyle(styled[top]!, 2, 3, p.gutter));
  if (!panel) return null;
  // Earlier transcript can remain above the panel. Live working chrome vetoes it.
  if (raw.slice(0, top).some(line =>
    busy(line) || /\besc interrupt\b|^ {3,}[⠀-⣿] |^ {3,}\+ Thought\s*$|^ {5}▣ {2}\S/iu.test(line))) return null;

  let focused = 0;
  for (let row = top; row <= last; row++) {
    const line = styled[row]!;
    const text = raw[row]!.trimEnd();
    if (line.text !== text || !text.startsWith('  ┃') || !panelStyle(line, 2, 3, panel.gutter)) return null;
    if (QUESTION_MENU_BAR.test(text)) continue;
    const option = QUESTION_MENU_OPTION.exec(text);
    if (option) {
      const label = text.length - option[2]!.length;
      if (focusedChoice(line, label, panel)) focused++;
      else if (!panelStyle(line, 5, label - 1, '#808080') || !panelStyle(line, label, text.length, panel.text)) return null;
    } else {
      const description = row > questionEnd;
      const ink = description || row < first ? '#808080' : panel.text;
      if (!panelStyle(line, description ? 8 : 5, text.length, ink)) return null;
    }
  }
  if (focused !== 1) return null;
  const start = header ? top + 1 : first;
  reportRegion(options, first, last, 'panel');
  return { question, options, optionRows, signature: normalise(raw.slice(start, last + 1).join(' ')), rows: [start, last], basis: 'frame' };
}

/** A fitting question menu has both its footer and the final custom-answer choice. */
function openCodeQuestionMenu(raw: string[], busy: (text: string) => boolean, viewportRows?: number, styled?: readonly StyledLine[]): DetectedPrompt | null {
  const clipped = clippedQuestionMenu(raw, busy, viewportRows, styled);
  if (clipped !== null) return clipped;
  const footer = questionFooter(raw, busy);
  if (footer === undefined) return null;

  let end = footer - 1;
  while (QUESTION_MENU_BAR.test(raw[end] ?? '')) end--;
  const body = questionBody(raw, end);
  if (!body || body.options.at(-1) !== 'Type your own answer') return null;
  const { question, options, optionRows, first } = body;
  const selectedOption = fittingSelection(raw, first, body.optionRanges, styled);
  reportRegion(options, first, end, 'panel');
  return { question, options, optionRows, signature: normalise(raw.slice(first, footer + 1).join(' ')),
    rows: [first, footer], basis: 'footer', ...(selectedOption === undefined ? {} : { selectedOption }) };
}

const buttonMarker = `(?:${SELECTED_OPTION_MARKER})?`;
export const permissionDialog: DialogSignature = {
    // OpenCode offers three choices, the middle one "Always allow"; MiMo
    // Code, built from it, calls that one "Allow always", and leaves it out
    // when the command deletes files.
    name: 'OpenCode and MiMo Code',
    safeOptions: ['Allow once', 'Always allow', 'Allow always', 'Reject'],
    title: '^ *┃ +△ Permission required',
    choices: `^ *┃ +${buttonMarker}Allow once {2,}(?:${buttonMarker}(?:Always allow|Allow always) {2,})?${buttonMarker}Reject`,
  };

export const prompts: PromptShape[] = [
  { kind: 'menu', order: 1, detect: (raw, _lines, _tail, busy, viewportRows, styled) => openCodeQuestionMenu(raw, busy, viewportRows, styled) },
  { kind: 'dialog', signature: permissionDialog },
];
