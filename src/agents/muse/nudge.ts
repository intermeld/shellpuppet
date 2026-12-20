import type { StyledLine } from '../../core/renderer.js';
import { bodyStyles, readingReadiness } from '../nudgeReading.js';
import { paintedCaret, readFramedInput } from '../structuralInput.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import { reading } from './reading.js';

/** Muse Code draws its rules dim in this grey; typed draft text is drawn in TYPED_INK. */
const RULE_INK = '#676c74';
const TYPED_INK = '#ccd3db';

/** Grey hint recorded on an idle Muse Code 1.4.14 composer. */
const PLACEHOLDER = 'Start a message with ! to run a shell command yourself';
const TOP_RULE = /^── Voice input \(Alt\+V to start\) ─+$/u;
const BOTTOM_RULE = /^─{10,}$/u;

function ruleInk(line: StyledLine): boolean {
  const titleEnd = TOP_RULE.test(line.text) ? line.text.search(/─+$/u) : 0;
  for (let index = 0; index < line.text.length; index++) {
    const span = line.spans.find(item => item.from <= index && item.to > index);
    if (!span || (index < 3 || index >= titleEnd) && (!span.dim || span.fg !== RULE_INK || span.inverse)) return false;
  }
  return line.text.length > 0 && !line.spans.some(span => span.fg === TYPED_INK);
}

function placeholderInk(line: StyledLine): boolean {
  const body = bodyStyles(line);
  return body.length > 0 && body.every((style) => style.fg === '#676c74');
}

export function readMuseInput(view: NudgeView) {
  return readFramedInput(view, {
    top: text => TOP_RULE.test(text), bottom: text => BOTTOM_RULE.test(text),
    marker: /^❯(?:[ \u00a0]|$)/u, markerWidth: 1, ink: ruleInk,
    busy: text => /[◇◈◆].*esc to interrupt\)|^└ (?:Hooks running|last event|Meta Model )/u.test(text) ||
      /^└ [◇◈◆].*\brunning\b/iu.test(text),
    continuation: line => (/^ {2,}\S/u.test(line.text) || line.wrapped === true) &&
      (line.spans.length === 0 || bodyStyles(line).every(style => style.fg === TYPED_INK)),
    repaint: (rows, bottom) => rows.slice(bottom + 1).some(row =>
      /\bWould you like to allow this tool action\?/u.test(row) ||
      /^└ [◇◈◆] (?:Allow|Cancel|Deny|Approve)\b/iu.test(row)),
    caret: (current, first, bottom) => current.cursor && current.cursor.y >= first && current.cursor.y < bottom
      ? current.cursor : paintedCaret(current, first, bottom),
  });
}

export function readiness(view: NudgeView): NudgeReadiness {
  const proof = readMuseInput(view);
  if (!proof.span) return proof.busy ? 'busy' : proof.reason === 'viewport' ? 'unknown' : view.expectedDraft ||
    view.rows.some((row, i) => /^❯(?:[ \u00a0]|$)/u.test(row) && (row.slice(1).trim() ||
      /^ {2}\S/u.test(view.rows[i + 1] ?? ''))) ? 'draft' : 'unknown';
  const result = readingReadiness(view, reading, {
    placeholder: PLACEHOLDER,
    placeholderInk,
    // Muse Code 1.4.23 rotates grey tips in the empty composer (for example a
    // /resume tip); typed text is always drawn in TYPED_INK, never in this grey.
    anyHintInPlaceholderInk: true,
    // Enter during a running turn hands the line to that turn.
    queueWhileBusy: true,
    composerFramed: true,
    selectComposer: (_lines, current) => readMuseInput(current).span?.marker.row ?? -1,
    // The Voice input rule above the composer and the plain rule under it.
    ruleRows: [TOP_RULE, BOTTOM_RULE],
    ruleInk,
  });
  if (proof.busy && result === 'ready' && view.expectedDraft === undefined) return view.whenBusy === 'skip' ? 'busy' : 'queue';
  if (proof.busy && result === 'queue' && view.rows.some(row => /^└ [◇◈◆].*\brunning\b/iu.test(row))) return 'busy';
  return result;
}
