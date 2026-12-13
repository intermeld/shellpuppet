import type { StyledLine } from '../../core/renderer.js';
import { bodyStyles, cursorTail, lastMatchingRow, promptDraft, readingReadiness } from '../nudgeReading.js';
import { stringWidth } from '../../core/stringWidth.js';
import type { NudgeReadiness, NudgeView, QueueTranscript, RetainedDraftEdit } from '../types.js';
import { busyLine, reading } from './reading.js';
import { framedComposerVisible } from '../input.js';

/** Claude Code draws the rules above and below its composer in this grey. */
const RULE_INK = '#888888';
const TITLED_RULE = /^─{10,} \S(?:.*\S)? ─{1,}$/u;

function ruleInk(line: StyledLine): boolean {
  return line.spans.length > 0 && line.spans.every(span => span.fg === RULE_INK && !span.dim);
}

export function composerVisible(view: NudgeView): boolean {
  return framedComposerVisible(reading, view, undefined, line => TITLED_RULE.test(line.text) && ruleInk(line));
}

/**
 * Claude Code's status line: a Claude model family and version, its effort when
 * shown, a ten-cell context bar and a percentage.
 */
const CLAUDE_MODEL_LINE = /^ {2}(?:Opus|Sonnet|Haiku|Mythos|Fable) \d+(?:\.\d+)?(?: \(1M context\))?(?: (?:low|medium|high|xhigh|max))? [█░]{10} \d{1,3}%$/u;

/** Claude Code's mode line under its status line, in its own wording. */
const CLAUDE_MODE_LINE = /^ {2}(?:(?:⏵⏵ (?:auto mode on|accept edits on|bypass permissions on)|⏸ plan mode on)(?: \(shift\+tab to cycle\))?(?: · (?:\d+ shells?|\d+ background tasks?|esc to interrupt|↓ to manage))*|\? for shortcuts)$/u;

/** Dim placeholder recorded on an idle Claude Code composer. */
const PLACEHOLDER = 'Try "write a test for <filepath>"';
const QUEUED_HINT = '❯\u00a0Press up to edit queued messages';
const QUEUED_MARKER = '  ⎿  Queued · ctrl+x ctrl+s to send now';

function placeholderInk(line: StyledLine): boolean {
  const body = bodyStyles(line);
  return body.length > 0 && body.every((style) => style.dim);
}

export function idleTurns(view: NudgeView, line: string) {
  const { styled, rows } = view;
  const bounds = editorBounds(view);
  let matching = 0;
  let latestMatches = false;
  let latestPrompt;
  if (styled && bounds) {
    const top = bounds.first - 1;
    for (let i = 0; i < top; i++) {
      // A submitted user turn has an ordinary space after the glyph. The
      // editor uses a non-breaking space and sits below its grey rule.
      if (!rows[i]!.startsWith('❯ ')) continue;
      latestPrompt = rows[i];
      const background = styled[i]!.spans[0]?.bg;
      let end = i + 1;
      while (end < top && rows[end]!.trim() && (rows[end]!.startsWith('  ') ||
        (styled[end]!.wrapped && styled[end]!.spans[0]?.bg === background))) end++;
      // Claude fills the submitted prompt with a background colour. Plain
      // assistant output can quote the same glyph and words. A continuation
      // or queue marker below the echo belongs to the same transcript block.
      let next = end;
      while (next < top && !rows[next]!.trim()) next++;
      const continues = next < top && (rows[next] === QUEUED_MARKER ||
        (rows[next]!.startsWith('  ') && styled[next]!.spans.some(span => span.bg === background)));
      latestMatches = background != null && !continues &&
        promptDraft(styled.slice(i, end), line, { ...view, cursor: undefined }, i, 2);
      if (latestMatches) matching++;
      i = end - 1;
    }
  }
  return { matching, latestMatches, latestPrompt };
}

/** Claude echoes the submitted line immediately above its marker. Only turn status separates it from the editor. */
export function queueTranscript(view: NudgeView, line: string): QueueTranscript {
  const { rows, styled } = view;
  const bounds = editorBounds(view);
  const result = { markers: 0, matching: 0, atEditor: false, editorRows: bounds };
  let echo = -1;
  let lastMatch = -1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.startsWith('❯ ')) echo = i;
    if (rows[i] !== QUEUED_MARKER) continue;
    result.markers++;
    if (styled && echo >= 0 && promptDraft(styled.slice(echo, i), line, { ...view, cursor: undefined }, echo, 2)) {
      result.matching++;
      lastMatch = i;
    }
    echo = -1;
  }
  if (lastMatch < 0) return result;
  const hint = bounds && styled?.[bounds.first];
  if (!bounds || hint?.text !== QUEUED_HINT || lastMatch >= bounds.first - 1) return result;
  const status = rows.slice(lastMatch + 1, bounds.first - 1).filter(row => row.trim());
  if (status.length < 1 || status.length > 2 || !busyLine.test(status[0]!) ||
    (status.length === 2 && !/^\s*◐ \S+ · \/effort$/u.test(status[1]!))) return result;
  const [caret, ...rest] = bodyStyles(hint);
  result.atEditor = caret?.inverse === true && rest.length > 0 && rest.every(style => style.dim && !style.inverse) &&
    readComposer(view, true) === 'queue';
  return result;
}

function queueFooter(rows: readonly StyledLine[]): boolean {
  return rows.length >= 1 && rows.length <= 2 && CLAUDE_MODEL_LINE.test(rows[0]!.text.trimEnd()) &&
    (rows.length === 1 || CLAUDE_MODE_LINE.test(rows[1]!.text.trimEnd()));
}

function editorBounds(view: NudgeView) {
  const { styled } = view;
  if (!styled) return;
  const first = lastMatchingRow(view.rows, /^❯(?:[ \u00a0]|$)/u);
  const top = styled[first - 1];
  if (!top || !ruleInk(top) || !(/^─{10,}$/u.test(top.text) || TITLED_RULE.test(top.text))) return;
  const bottom = styled.findIndex((row, y) => y > first && /^─{10,}$/u.test(row.text) && ruleInk(row));
  if (bottom < 0) return;
  const footer = styled.slice(bottom + 1).filter(row => row.text.trim() !== '');
  if (footer.length && !queueFooter(footer)) {
    // The idle mode line can stand alone, or show just the background task count.
    const status = footer.at(-1)!.text.trimEnd();
    if (footer.length > 2 || (footer.length === 2 && !CLAUDE_MODEL_LINE.test(footer[0]!.text.trimEnd())) ||
      (!CLAUDE_MODE_LINE.test(status) && !/^ {2}\d+ background tasks?$/u.test(status))) return;
  }
  return { first, bottom };
}

/** Claude can park the hidden terminal cursor elsewhere and draw its caret in reverse video. */
function editorCaret(view: NudgeView, first: number, bottom: number) {
  if (!view.cursorHidden) return view.cursor;
  if (!view.mailBodyUncontested) return;
  let caret;
  for (let y = first; y < bottom; y++) {
    const row = view.untrimmedRow?.(y, true);
    if (!row) return;
    for (const span of row.spans) {
      if (!span.inverse) continue;
      if (caret || row.text.slice(span.from, span.to) !== ' ' || span.bold || span.dim || span.italic ||
        span.underline || span.fg !== null || span.bg !== null) return;
      caret = { y, x: stringWidth(row.text.slice(0, span.from)) };
    }
  }
  return caret;
}

/** Backspace joins the final newline. Ctrl+U then kills one proved visual row per scan. */
export function retainedDraft(view: NudgeView, line: string, previous?: RetainedDraftEdit): RetainedDraftEdit | undefined {
  const { styled } = view;
  const bounds = editorBounds(view);
  if (!styled || !bounds) return;
  const { first, bottom } = bounds;
  const last = bottom - 1;
  const cursor = editorCaret(view, first, bottom);
  if (cursor?.y !== last) return;
  const tail = styled[last];
  if (!tail) return;

  // Remove at most one trailing invisible code point from the comparison.
  // An extra blank row counts only at the continuation gutter, with the whole
  // original body still independently proved above it at this viewport width.
  // eslint-disable-next-line no-control-regex -- a retained control byte can occupy zero terminal cells.
  const visible = tail.text.replace(/[\p{Default_Ignorable_Code_Point}\x00-\x08\x0b-\x1f\x7f-\x9f]$/u, '');
  const invisible = visible !== tail.text;
  const newline = last > first && cursor.x === 2 && (visible === '' || visible === '  ');
  const tailWidth = stringWidth(visible);
  if (!newline && (cursor.x < tailWidth || (previous?.key !== '\x15' && cursor.x !== tailWidth))) return;
  if (previous?.key === '\x15') {
    if (invisible || newline) return;
    // Word wrap can hide a separator on earlier rows. The text at the caret
    // locates candidate ends in the original body. Prove the entire framed
    // composer for a candidate, including any spaces up to the cursor.
    const atCaret = cursorTail(visible, cursor.x);
    const end = first === last ? atCaret.replace(/^❯[ \u00a0]?/u, '') : atCaret.replace(/^ {2}/u, '');
    if (!end) return;
    for (let at = line.indexOf(end); at >= 0; at = line.indexOf(end, at + 1)) {
      const length = at + end.length;
      if (length >= previous.bodyLength) break;
      if (readComposer({ ...view, cursor, expectedDraft: line.slice(0, length) }) === 'ready') {
        return { key: '\x15', bodyLength: length };
      }
    }
    return;
  }
  const body = [...styled];
  if (newline) body.splice(last, 1);
  else if (invisible) body[last] = { ...tail, text: visible };
  const proof = { ...view, rows: body.map(row => row.text), styled: body, expectedDraft: line,
    cursor: newline ? undefined : cursor };
  if (readComposer(proof) !== 'ready') return;
  const suffixLength = Number(invisible) + Number(newline);
  if (!suffixLength) return { key: '\x15', bodyLength: line.length };
  if (!previous || suffixLength < previous.suffixLength) return { key: '\x7f', suffixLength };
}

export function activeUsageLimit(view: NudgeView): boolean {
  // Claude can restore a refused prompt to its editor while the active
  // usage-limit notice remains below it. A notice above the latest editor is
  // historical transcript and must not hold a later attempt.
  let editor = -1;
  for (let i = view.rows.length - 1; i >= 0; i--) {
    if (/^❯(?:[\u00a0 ]|$)/u.test(view.rows[i]!)) { editor = i; break; }
  }
  return editor >= 0 && view.rows.slice(editor + 1).some(row => /^\s*Usage limit reached\b/u.test(row));
}

export function readiness(view: NudgeView): NudgeReadiness {
  if (view.expectedDraft && view.mailbox && view.requireDraftEnd) {
    const bounds = editorBounds(view);
    const cursor = bounds && editorCaret(view, bounds.first, bounds.bottom);
    if (!bounds || !cursor || cursor.y !== bounds.bottom - 1 || cursor.x < stringWidth(view.rows[cursor.y]!)) return 'draft';
    return readComposer({ ...view, cursor });
  }
  return readComposer(view);
}

function readComposer(view: NudgeView, confirmingQueue = false): NudgeReadiness {
  return readingReadiness(view, reading, {
    placeholder: PLACEHOLDER,
    placeholderInk: line => line.text === QUEUED_HINT ? confirmingQueue : placeholderInk(line),
    // Claude Code also offers a suggested next prompt in the same dim ink; typed text is never dim.
    anyHintInPlaceholderInk: true,
    // Enter during a running turn queues the line; the turn reads it at its next step.
    queueWhileBusy: true,
    clippedFooterOnWrappedDraft: true,
    wrappedRightMargin: 2,
    // Under the lower rule Claude Code paints exactly its model line, ending in its
    // context bar and percentage, then at most one mode line in its own wording.
    // Anything else there, a panel or a choice, blocks a queued nudge.
    queueFooter,
    // The rule above the composer may carry the session's title in the same grey.
    ruleRows: [/^─{10,}$/u, TITLED_RULE],
    ruleInk,
  });
}
