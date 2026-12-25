import type { StyledLine } from '../../core/renderer.js';
import { countedPaste, freshPasteCount, isSlashDraft } from '../input.js';
import { bodyStyles, lastMatchingRow, matchesMultilineBox, readingReadiness } from '../nudgeReading.js';
import { matchingRuleInk, paintedCaret, readFramedInput } from '../structuralInput.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import { BOTTOM_RULE, commandList, foreground, MUSE_SUBMIT_DELAY_MS, TOP_RULE, voiceFrame } from './input.js';
import { reading } from './reading.js';

/** Grey hint recorded on an idle Muse Code 1.4.14 composer. */
const PLACEHOLDER = 'Start a message with ! to run a shell command yourself';
/** A task row can describe background work while the focused Voice editor is idle. */
const foregroundReading = { ...reading, busy: reading.busy?.slice(0, 1) };

function ruleInk(line: StyledLine): boolean {
  const titleEnd = TOP_RULE.test(line.text) ? line.text.search(/─+$/u) : 0;
  const ink = foreground(line, 0);
  for (let index = 0; index < line.text.length; index++) {
    const span = line.spans.find(item => item.from <= index && item.to > index);
    if (!span || (index < 3 || index >= titleEnd) &&
      (span.fg !== ink || (!span.dim && ink !== null) || span.inverse)) return false;
  }
  return line.text.length > 0;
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
  const matching = matchingRuleInk();
  const draft = foreground(view.styled?.[lastMatchingRow(view.rows, TOP_RULE) + 1], 2);
  return readFramedInput(view, {
    ...voiceFrame, markerWidth: 1, ink: line => ruleInk(line) && matching(line),
    busy: text => /^[◇◈◆].*esc to interrupt\)/u.test(text),
    continuation: line => (/^ {2,}\S/u.test(line.text) || line.wrapped === true) &&
      (line.spans.length === 0 || bodyStyles(line).every(style => style.fg === draft)),
    caret: (current, first, bottom) => current.cursorHidden === true
      ? paintedCaret(current, first, bottom) : current.cursor,
  });
}

export function readMuseInput(view: NudgeView) {
  return readEditor(editor(view).view);
}

export const pastePlaceholder = countedPaste('❯');

/** Only an isolated label in the focused Voice editor can stand for a paste. */
function pasteCount(view: NudgeView, body: string, previous: ReadonlySet<string> | null): number | false | undefined {
  if (!view.rows.some(row => row.includes('[Pasted Content '))) return undefined;
  const { span, busy } = readMuseInput(view);
  if (!span) return undefined;
  const row = span.marker.row;
  const line = view.styled?.[row];
  if (!line) return false;
  const label = pastePlaceholder.exec(line.text);
  if (!label) return line.text.includes('[Pasted Content ') ? false : undefined;
  if (busy || view.viewerEchoPending || span.trimmedContent || span.frame.bottom !== row + 1 ||
    span.cursor.y !== row || span.cursor.x !== line.text.length || line.text.slice(2) !== label[1] ||
    commandList(view.rows, view.styled, view.viewportCols)) return false;
  const ink = bodyStyles(line);
  const rule = foreground(view.styled?.[row - 1], 0);
  return ink.length > 0 && ink.every(style => !style.dim && !style.inverse && (!rule || style.fg !== rule)) &&
    freshPasteCount(label, body, previous);
}

/** Muse paints a growing count. Only an increase can renew the short wait.
 * At 40 to 60 characters per 50 ms poll, 3 ms per code point allows for
 * slower intake without letting one extra character renew the wait forever. */
export function musePasteWait(body: string, previous: ReadonlySet<string>, deadline: number) {
  const total = Array.from(body).length;
  const limit = deadline + 3 * total;
  let last = 0;
  return {
    deadline,
    get counting() { return last > 0; },
    get partial() { return last > 0 && last < total; },
    observe(view: NudgeView, now: number): boolean {
      const count = pasteCount(view, body, previous);
      if (count === undefined) return last === 0;
      if (!count || count < last || count > total || now >= this.deadline) return false;
      if (count > last) {
        this.deadline = Math.min(limit, Math.max(count === total ? deadline : 0, now + MUSE_SUBMIT_DELAY_MS));
        last = count;
      }
      return true;
    },
  };
}

export function matchBox(view: NudgeView, body: string, previous: ReadonlySet<string> | null): boolean | undefined {
  const count = pasteCount(view, body, previous);
  if (count !== undefined) return count === Array.from(body).length;
  if (!/[\r\n]/u.test(body)) return undefined;
  const { span, busy } = readMuseInput(view);
  return !!span && !busy && !commandList(view.rows, view.styled, view.viewportCols) &&
    matchesMultilineBox(view, span, body);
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
  const wrapped = proof.span.frame.bottom > first + 1;
  const input = expected && (wrapped || isSlashDraft(expected) || view.requireDraftEnd)
    ? { ...view, cursor: proof.span.cursor, requireDraftEnd: true } : view;
  const rule = foreground(view.styled?.[first - 1], 0);
  const atStart = proof.span.cursor.y === first && proof.span.cursor.x === 2;
  const result = readingReadiness(input, foregroundReading, {
    placeholder: PLACEHOLDER,
    // Rotating hints use the rule ink and leave the caret at the start.
    // A colourless draft or a visible completion must never become a hint.
    placeholderInk: line => {
      if (!rule || !atStart || list) return false;
      const body = bodyStyles(line);
      return body.length > 0 && body.every(style => style.fg === rule);
    },
    anyHintInPlaceholderInk: true,
    // Enter during a running turn hands the line to that turn.
    queueWhileBusy: true,
    composerFramed: true,
    selectComposer: () => first,
    // Muse 1.5.5 counts the space after a word when it chooses a break.
    wordLayout: {
      breaks: /(?<=[!/?|}…-])(?=\p{L})|(?<=[/-])(?=[_(])|(?<=-)(?=>)|(?<=[?|])(?=\p{Nd})|(?<=[.:/])(?=\$)|(?<=[.:\\])(?=\\)/u,
      countTrailingSpaces: true,
    },
    // The Voice input rule above the composer and the plain rule under it.
    ruleRows: [TOP_RULE, BOTTOM_RULE],
    ruleInk,
  });
  if (proof.busy && result === 'ready' && view.expectedDraft === undefined) return view.whenBusy === 'skip' ? 'busy' : 'queue';
  return result;
}
