import type { StyledLine } from '../../core/renderer.js';
import { stringWidth } from '../../core/stringWidth.js';
import { bodyStyles, lastMatchingRow, matchesWrappedDraft, readingReadiness } from '../nudgeReading.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import { selectedOption } from './prompts.js';
import { reading, RULE_INDENTED } from './reading.js';

/** Grey placeholder on an idle Qoder composer. `? for shortcuts` is status above the frame. */
const PLACEHOLDER = 'Type your message or @path/to/file';
const SPINNER = /^ [⠀-⣿] .+ \(esc to cancel, [^()]+\)(?: +\? for shortcuts)?$/u;
const RULE = /^─{10,}$/u;
const STATUS = /^ \S.* Model · .*ctx [░█]+ \d+% · \S/u;

export function queuedLine(view: NudgeView, line: string): boolean {
  const at = view.rows.lastIndexOf('  Queued (press ↑ to edit):');
  if (at < 0) return false;
  for (let i = at + 1; view.rows[i]?.startsWith('    '); i++) {
    if (view.rows[i] === '    ' + line) return true;
  }
  return false;
}

function placeholderInk(line: StyledLine): boolean {
  const body = bodyStyles(line);
  return body.length > 0 && body.every((style) => style.fg === '#95958f');
}

const GREY = '#95958f';
const TYPED = '#eeeeeb';
const FRAME = new RegExp(RULE_INDENTED, 'u');
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// The placeholder caret covers a space, which Qoder can paint in the default foreground.
function caretInk(line: StyledLine, span: StyledLine['spans'][number]): boolean {
  return span.fg === '#000000' || (span.fg === null && line.text[span.from] === ' ');
}

/** ConPTY can leave spaces between coloured words in the default colours. */
function inComposerInk(line: StyledLine, start: number, colour: string, caretEnd?: number): boolean {
  let end = start;
  for (const s of line.spans) {
    if (s.to <= end) continue;
    if (s.from > end || s.bold || s.dim || s.italic || s.inverse) return false;
    const caret = s.from === start && s.to === caretEnd && caretInk(line, s) && s.bg === colour;
    const blank = s.fg === null && s.bg === null && !/[^ ]/u.test(line.text.slice(end, s.to));
    if (!caret && !blank && (s.fg !== colour || s.bg !== null)) return false;
    end = s.to;
  }
  return end === line.text.length;
}

/** A focused field can paint its caret on a space beyond the last visible text. */
function onlyComposerFocus(view: NudgeView, at: number, caret: { row: number; from: number; to: number; bg: string }): boolean {
  if (!view.viewportRows || !view.untrimmedRow) return false;
  let found = false;
  let transcript = false;
  for (let y = 0; y < view.viewportRows; y++) {
    const row = view.untrimmedRow(y, true);
    if (!row || row.text.trimEnd() !== (view.rows[y] ?? '')) return false;
    // Qoder paints previous user turns across the row in charcoal. The first
    // visible row may be a continuation of a turn clipped above the viewport.
    transcript = y < at && (row.text.startsWith(' > ') || ((y === 0 || transcript) && row.text.startsWith('   '))) &&
      row.spans.every(s => s.bg === '#31312d' && (s.fg === null || s.fg === TYPED || s.fg === '#957cad'));
    if (y !== caret.row && selectedOption.test(row.text)) return false;
    for (const s of row.spans) {
      if (s.inverse || s.underline) return false;
      if (s.bg === null || transcript) continue;
      if (found || y !== caret.row || s.from !== caret.from || s.to !== caret.to || !caretInk(row, s) || s.bg !== caret.bg) return false;
      found = true;
    }
  }
  return found;
}

function matchesPastedDraft(rows: readonly StyledLine[], at: number, view: NudgeView, expected: string): boolean {
  if (!FRAME.test(view.rows[at + rows.length] ?? '')) return false;
  const pieces: string[] = [];
  for (const [i, row] of rows.entries()) {
    if (!row.text.startsWith(i === 0 ? ' > ' : '   ')) return false;
    if (!inComposerInk(row, 3, TYPED)) return false;
    pieces.push(row.text.slice(3));
  }
  const last = at + rows.length - 1;
  const tail = rows[rows.length - 1]!.text;
  if (view.cursorHidden) {
    // In this layout the painted space gives the end even with the cursor parked off the draft.
    if (!view.untrimmedRow?.(last)?.spans.some(s => s.from === tail.length && s.to === tail.length + 1 &&
      s.fg === '#000000' && s.bg === TYPED)) return false;
  } else if (view.cursor?.y !== last || view.cursor.x !== stringWidth(tail)) return false;
  // Qoder lays out wrapped input with three cells of padding on either side.
  return pieces.length === 1 ? pieces[0] === expected : matchesWrappedDraft(pieces, expected, (view.viewportCols ?? 0) - 6);
}

function suggestedPrompt(rows: readonly StyledLine[], at: number, view: NudgeView): boolean | 'unknown' {
  const first = rows[0]!;
  const start = 3; // The first editable cell after " > ".
  if (!first.text.startsWith(' > ') || !first.text.slice(start).trim()) return false;
  // Expected text alone cannot prove a paste if any of its letters still have hint ink.
  if (view.expectedDraft !== undefined) {
    return rows.some((row, i) => row.spans.some(s => (s.fg === GREY || s.bg === GREY) &&
      row.text.slice(Math.max(s.from, i === 0 ? start : 0), s.to).trim() !== ''));
  }
  if (!FRAME.test(view.rows[at + rows.length] ?? '')) return false;
  const firstCell = graphemes.segment(first.text).containing(start);
  const painted = first.spans.find(s => s.from === start && caretInk(first, s) && s.bg === GREY &&
    firstCell?.index === start && s.to === start + firstCell.segment.length);
  const placeholder = view.afterNudgePaste && painted && first.text.startsWith(' >   ');
  if (!placeholder && /\s/u.test(first.text[start]!)) return false;
  if (painted && !onlyComposerFocus(view, at, { row: at, from: start, to: painted.to, bg: GREY })) return 'unknown';
  if (placeholder) {
    return rows.every((row, i) => (i === 0 || row.text.startsWith('   ')) &&
      inComposerInk(row, i === 0 ? start : 0, GREY, i === 0 ? painted.to : undefined)) &&
      rows.map(row => row.text.slice(start)).join(' ').trim().replace(/ +/gu, ' ') === PLACEHOLDER;
  }
  const grey = rows.every((row, i) => {
    if (i && !row.text.startsWith('   ')) return false;
    const cells = view.untrimmedRow?.(at + i) ?? row;
    if (cells.text.trimEnd() !== row.text) return false;
    return inComposerInk(cells, i === 0 ? start : 0, GREY, i === 0 ? painted?.to : undefined);
  });
  if (!grey) return false;
  const cursor = view.cursor;
  if (!view.cursorHidden || !cursor || !painted || !view.viewportCols || !view.viewportRows) return 'unknown';
  const right = cursor.x === view.viewportCols - 1;
  const onComposer = cursor.y === at && (right || (rows.length === 1 && cursor.x === stringWidth(first.text)));
  const onBlankBottom = right && cursor.y === view.viewportRows - 1 && !view.rows[cursor.y]?.trim();
  return onComposer || onBlankBottom ? true : 'unknown';
}

export function readiness(view: NudgeView): NudgeReadiness {
  const rows = view.rows;
  const at = lastMatchingRow(rows, /^ > /u);
  const cursor = view.cursor;
  const draftAtEnd = view.expectedDraft !== undefined && rows[at] === ' > ' + view.expectedDraft &&
    cursor?.y === at && cursor.x === stringWidth(rows[at]);
  if (view.requireDraftEnd && !draftAtEnd) return 'draft';
  const upper = rows[at - 1] ?? '';
  const spinner = lastMatchingRow(rows, SPINNER);
  if (spinner >= 0 && !rows.slice(spinner + 1, at).some(row => row.startsWith(' > '))) {
    const firstRule = spinner + (rows[spinner + 1]?.startsWith('   └ Tip: ') ? 2 : 1);
    if (firstRule !== at - 3 || !RULE.test(rows[firstRule]!) ||
      !/^ (?:Default|Accept Edits|Plan|Auto) Shift\+Tab to \S/u.test(rows[at - 2] ?? '') ||
      !RULE.test(upper) || rows[at + 1] !== upper || !STATUS.test(rows[at + 2] ?? '') ||
      rows.slice(at + 3).some(row => row.trim())) return 'busy';
    // The two rules in the editor's own ink bound the input even when
    // full-width dividers mark the editor as wrapped.
    const ruled = [at - 1, at + 1].every(i => view.styled?.[i]?.spans.some(s =>
      s.from === 0 && s.to === upper.length && s.fg === '#959490'));
    if (!ruled || view.whenBusy === 'skip') return 'busy';
    const row = view.styled?.[at];
    if (!row || row.text !== rows[at] || cursor?.y !== at) return 'busy';
    if (view.expectedDraft !== undefined) return draftAtEnd ? 'ready' : 'busy';
    // Ordinary input removes the grey hint and its painted insertion cell.
    if (cursor.x === 3 && row.text === ' >   ' + PLACEHOLDER && placeholderInk(row) &&
      row.spans.some(s => s.from === 3 && s.to === 4 && s.bg === '#95958f')) return 'queue';
    return view.whenBusy === undefined ? 'busy' : 'draft';
  }
  return readingReadiness(view, reading, {
    placeholder: PLACEHOLDER,
    ruleRows: [/^\s*[─━]{10,}$/u],
    ruleInk: line => line.spans.length > 0 &&
      line.spans.every(span => span.fg === '#959490'),
    // After a paste, even the ordinary placeholder needs the focus check in suggestedPrompt.
    placeholderInk: line => !view.afterNudgePaste && placeholderInk(line),
    suggestedPrompt,
    matchesPastedDraft,
  });
}
