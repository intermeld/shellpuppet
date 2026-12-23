import type { StyledLine } from '../../core/renderer.js';
import { isSlashDraft } from '../input.js';
import { bodyStyles, readingReadiness } from '../nudgeReading.js';
import { paintedCaret, readFramedInput } from '../structuralInput.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import { BOTTOM_RULE, commandList, TOP_RULE, voiceFrame } from './input.js';
import { reading } from './reading.js';

/** The dim Voice rules use true colour in 1.4 and palette grey in 1.5.1. */
const RULE_INK = new Set(['#676c74', 'p242']);
const TYPED_INK = '#ccd3db';

/** Grey hint recorded on an idle Muse Code 1.4.14 composer. */
const PLACEHOLDER = 'Start a message with ! to run a shell command yourself';
/** A task row can describe background work while the focused Voice editor is idle. */
const foregroundReading = { ...reading, busy: reading.busy?.slice(0, 1) };

function ruleInk(line: StyledLine): boolean {
  const titleEnd = TOP_RULE.test(line.text) ? line.text.search(/─+$/u) : 0;
  for (let index = 0; index < line.text.length; index++) {
    const span = line.spans.find(item => item.from <= index && item.to > index);
    if (!span || (index < 3 || index >= titleEnd) &&
      (!span.dim || !span.fg || !RULE_INK.has(span.fg) || span.inverse)) return false;
  }
  return line.text.length > 0 && !line.spans.some(span => span.fg === TYPED_INK);
}

function placeholderInk(line: StyledLine): boolean {
  const body = bodyStyles(line);
  return body.length > 0 && body.every((style) => style.fg === '#676c74');
}

/** Only the first row is editable when Muse puts choices inside the rules.
 * Its physical row, caret and untrimmed cells keep their original coordinates. */
function editor(view: NudgeView) {
  const list = commandList(view.rows, view.styled, view.viewportCols);
  if (!list?.inside) return { view, list };
  if (view.styled?.some((line, i) => line.text !== view.rows[i])) return { view };
  const keep = (_: unknown, row: number) => row < list.start || row >= list.end;
  return { view: { ...view, rows: view.rows.filter(keep), styled: view.styled?.filter(keep) }, list };
}

function readEditor(view: NudgeView) {
  return readFramedInput(view, {
    ...voiceFrame, markerWidth: 1, ink: ruleInk,
    busy: text => /^[◇◈◆].*esc to interrupt\)/u.test(text),
    continuation: line => (/^ {2,}\S/u.test(line.text) || line.wrapped === true) &&
      (line.spans.length === 0 || bodyStyles(line).every(style => style.fg === TYPED_INK)),
    caret: (current, first, bottom) => current.cursorHidden === true
      ? paintedCaret(current, first, bottom) : current.cursor,
  });
}

export function readMuseInput(view: NudgeView) {
  return readEditor(editor(view).view);
}

export function readiness(screen: NudgeView): NudgeReadiness {
  const { view, list } = editor(screen);
  const proof = readEditor(view);
  if (!proof.span) return proof.busy ? 'busy' : proof.reason === 'viewport' ? 'unknown' : view.expectedDraft ||
    view.rows.some((row, i) => /^❯(?:[ \u00a0]|$)/u.test(row) && (row.slice(1).trim() ||
      /^ {2}\S/u.test(view.rows[i + 1] ?? ''))) ? 'draft' : 'unknown';
  if (proof.span.trimmedContent) return 'draft';
  const first = proof.span.marker.row;
  const expected = view.expectedDraft;
  // A completion can replace a prefix on Enter. It is never an empty
  // composer for mail, or part of the text being checked for an edit.
  if (list && (!expected || (!view.proveDraft && list.selected !== expected))) return 'draft';
  if (expected === '/' && !view.proveDraft) return 'draft';
  const input = expected && isSlashDraft(expected)
    ? { ...view, cursor: proof.span.cursor, requireDraftEnd: true } : view;
  const result = readingReadiness(input, foregroundReading, {
    placeholder: PLACEHOLDER,
    placeholderInk,
    // Muse Code 1.4.23 rotates grey tips in the empty composer (for example a
    // /resume tip); typed text is always drawn in TYPED_INK, never in this grey.
    anyHintInPlaceholderInk: true,
    // Enter during a running turn hands the line to that turn.
    queueWhileBusy: true,
    composerFramed: true,
    selectComposer: () => first,
    // The Voice input rule above the composer and the plain rule under it.
    ruleRows: [TOP_RULE, BOTTOM_RULE],
    ruleInk,
  });
  if (proof.busy && result === 'ready' && view.expectedDraft === undefined) return view.whenBusy === 'skip' ? 'busy' : 'queue';
  return result;
}
