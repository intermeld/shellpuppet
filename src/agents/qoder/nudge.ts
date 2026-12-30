import type { StyledLine } from '../../core/renderer.js';
import { stringWidth } from '../../core/stringWidth.js';
import { bodyStyles, fullEditor, lastMatchingRow, matchProseRows, matchesWrappedDraft, readingReadiness } from '../nudgeReading.js';
import { freshPasteCount } from '../input.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import { selectedOption } from './prompts.js';
import { reading, RULE_INDENTED } from './reading.js';
import { readFramedInput } from '../structuralInput.js';
import { frameInk, PLAIN_RULE, ruleInk, TITLED_RULE } from './frame.js';

/** Grey placeholder on an idle Qoder composer. `? for shortcuts` is status above the frame. */
const PLACEHOLDER = 'Type your message or @path/to/file';
export const pastePlaceholder = /^ > (\[Pasted Text: (?<chars>[1-9]\d*) chars\])$/u;
const SPINNER = /^ [⠀-⣿] .+ \(esc to cancel, [^()]+\)(?: +\? for shortcuts)?$/u;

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

function editorCaret(view: NudgeView, first: number, bottom: number) {
  if (!view.cursorHidden) return view.cursor;
  let caret: { x: number; y: number } | undefined;
  for (let y = first; y < bottom; y++) {
    const row = view.untrimmedRow?.(y);
    for (const span of row?.spans ?? []) {
      const painted = span.fg === '#000000' && [GREY, TYPED].includes(span.bg ?? '');
      const defaultSpace = span.fg === null && span.bg === GREY && row?.text.slice(span.from, span.to) === ' ';
      const cell = graphemes.segment(row!.text).containing(span.from);
      if ((!painted && !defaultSpace) || cell?.index !== span.from ||
        cell.segment.length !== span.to - span.from || stringWidth(cell.segment) < 1) continue;
      if (caret) return undefined;
      caret = { x: stringWidth(row!.text.slice(0, span.from)), y };
    }
  }
  return caret;
}

/** The painted closing rule, measured opening edge and focused marker own Qoder's input. */
export function readQoderInput(view: NudgeView) {
  if (!view.styled) return { reason: 'ink' as const, busy: view.rows.some(row => SPINNER.test(row)) };
  const proof = readFramedInput(view, {
    top: text => PLAIN_RULE.test(text) || TITLED_RULE.test(text), bottom: text => PLAIN_RULE.test(text),
    marker: /^ > /u, markerWidth: 3, ink: frameInk(),
    busy: text => SPINNER.test(text),
    continuation: line => /^ {3}/u.test(line.text),
    caret: editorCaret,
  });
  const marker = lastMatchingRow(view.rows, /^ > /u);
  const turn = lastMatchingRow(view.rows.slice(0, marker), /^ > \S/u);
  const busy = turn >= 0 ? view.rows.slice(turn + 1).some(text => SPINNER.test(text)) : proof.busy;
  const span = proof.span;
  if (span) {
    const menu = view.rows.findIndex((text, index) => index > span.frame.bottom && selectedOption.test(text));
    if (menu >= 0) return { reason: 'competing-widget' as const, busy,
      competing: { row: menu, kind: 'dialog' as const } };
    const row = view.rows.findIndex((text, index) => index > span.frame.bottom && /^ > /u.test(text));
    if (row >= 0) return { reason: 'competing-widget' as const, busy,
      competing: { row, kind: 'turn' as const } };
    return { ...proof, busy };
  }
  return { ...proof, busy };
}

/** ConPTY can leave spaces between coloured words in the default colours. */
function inComposerInk(line: StyledLine, start: number, colour: string, caretEnd?: number): boolean {
  let end = start;
  for (const s of line.spans) {
    if (s.to <= end) continue;
    if (s.from > end || s.bold || s.dim || s.italic || s.inverse) return false;
    const caret = s.from === start && s.to === caretEnd && s.fg === '#000000' && s.bg === colour;
    const blank = s.fg === null && s.bg === null && !/[^ ]/u.test(line.text.slice(end, s.to));
    if (!caret && !blank && (s.fg !== colour || s.bg !== null)) return false;
    end = s.to;
  }
  return end === line.text.length;
}

/** A focused field can paint its caret on a space beyond the last visible text. */
function onlyComposerFocus(view: NudgeView, at: number, caretEnd: number): boolean {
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
    if (y !== at && selectedOption.test(row.text)) return false;
    for (const s of row.spans) {
      if (s.inverse || s.underline) return false;
      if (s.bg === null || transcript) continue;
      if (found || y !== at || s.from !== 3 || s.to !== caretEnd || s.fg !== '#000000' || s.bg !== GREY) return false;
      found = true;
    }
  }
  return found;
}

function pastedRows(rows: readonly StyledLine[], at: number, view: NudgeView, direct = false) {
  if (!FRAME.test(view.rows[at + rows.length] ?? '')) return;
  const pieces: string[] = [];
  for (const [i, row] of rows.entries()) {
    if (!row.text.startsWith(i === 0 ? ' > ' : '   ')) return;
    if (direct) {
      if (placeholderInk(row) || bodyStyles(row, i === 0).some(style => style.dim || style.inverse)) return;
    } else if (!inComposerInk(row, 3, TYPED)) return;
    pieces.push(row.text.slice(3));
  }
  const last = at + rows.length - 1;
  const tail = rows[rows.length - 1]!.text;
  if (view.cursorHidden) {
    // In this layout the painted space gives the end even with the cursor parked off the draft.
    if (!view.untrimmedRow?.(last)?.spans.some(s => s.from === tail.length && s.to === tail.length + 1 &&
      s.fg === '#000000' && s.bg === TYPED)) return;
  } else if (view.cursor?.y !== last || view.cursor.x !== stringWidth(tail)) return;
  return pieces;
}

function matchesPastedDraft(rows: readonly StyledLine[], at: number, view: NudgeView, expected: string): boolean {
  const pieces = pastedRows(rows, at, view);
  if (!pieces) return false;
  // Qoder lays out wrapped input with three cells of padding on either side.
  return pieces.length === 1 ? pieces[0] === expected : matchesWrappedDraft(pieces, expected, (view.viewportCols ?? 0) - 6);
}

export function matchBox(view: NudgeView, body: string, previous: ReadonlySet<string> | null) {
  const { span, busy } = readQoderInput(view);
  if (!span || busy || span.trimmedContent || view.viewerEchoPending) return;
  const { top, bottom } = span.frame;
  const pieces = pastedRows(view.styled!.slice(top + 1, bottom), top + 1, view, true);
  if (!pieces) return;
  const label = pieces.length === 1 && pastePlaceholder.exec(view.rows[top + 1]!);
  if (label && body === label[1]) return;
  if (label) return freshPasteCount(label, body, previous) === body.length ? 'label' : false;
  const full = previous && fullEditor(view, top, bottom, rows => rows.length === 1 &&
    /^ \S.* · \S.* [░▒▓█]+ \d+% · \S/u.test(rows[0]!));
  const width = (view.viewportCols ?? 0) - 6;
  const match = matchProseRows(pieces, body, width, full ? 'full' : undefined, width, view.proseWrap);
  if (match === 'folded' && !previous) return 'partial';
  return match === true ? 'visible' : match || undefined;
}

function suggestedPrompt(rows: readonly StyledLine[], at: number, view: NudgeView): boolean | 'unknown' {
  const first = rows[0]!;
  const start = 3; // The first editable cell after " > ".
  if (!first.text.startsWith(' > ') || !first.text.slice(start).trim()) return false;
  if (!FRAME.test(view.rows[at + rows.length] ?? '')) return false;
  const firstCell = graphemes.segment(first.text).containing(start);
  const painted = first.spans.find(s => s.from === start && s.fg === '#000000' && s.bg === GREY &&
    firstCell?.index === start && s.to === start + firstCell.segment.length);
  if (/\s/u.test(first.text[start]!)) return false;
  if (painted && !onlyComposerFocus(view, at, painted.to)) return 'unknown';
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
  const proof = readQoderInput(view);
  const span = proof.span;
  if (span) {
    if (span.trimmedContent) return 'draft';
    if (view.expectedDraft === undefined && !(view.whenBusy === 'queue' && view.reminderDisplacement) &&
      (span.cursor.y !== span.marker.row || span.cursor.x !== 3)) {
      return proof.busy ? 'busy' : span.occupied ? 'draft' : 'unknown';
    }
    if (view.expectedDraft !== undefined) {
      if (proof.busy && view.whenBusy === 'skip') return 'busy';
      const at = span.marker.row;
      return matchesPastedDraft(view.styled!.slice(at, span.frame.bottom), at, view, view.expectedDraft)
        ? 'ready' : 'draft';
    }
    const result = readingReadiness(view, reading, {
      selectComposer: () => span.marker.row,
      placeholder: PLACEHOLDER, placeholderInk,
      ruleRows: [/^\s*[─━]{10,}$/u], ruleInk,
      suggestedPrompt, matchesPastedDraft,
      queueWhileBusy: true, composerFramed: true,
    });
    if (proof.busy && result === 'ready' && view.expectedDraft === undefined) {
      return view.whenBusy === 'skip' ? 'busy' : 'queue';
    }
    return result;
  }
  return proof.busy ? 'busy' : 'unknown';
}
