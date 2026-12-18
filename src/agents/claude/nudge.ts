import type { StyledLine } from '../../core/renderer.js';
import { bodyStyles, cursorTail, footerBelow, lastMatchingRow, promptDraft, readingReadiness } from '../nudgeReading.js';
import { stringWidth } from '../../core/stringWidth.js';
import type { NudgeReadiness, NudgeView, QueueTranscript, RetainedDraftEdit } from '../types.js';
import { busyLine, reading } from './reading.js';

/** Claude Code draws the rules above and below its composer in this grey. */
const RULE_INK = '#888888';
const PLAIN_RULE = /^─{10,}$/u;
const TITLED_RULE = /^(─{10,}) \S(?:.*\S)? (─+)$/u;
const PROMPT = /^❯(?:[ \u00a0]|$)/u;

function ruleInk(line: StyledLine): boolean {
  // The title can have its own ink. The rule on both sides still has to
  // match, so a full-width titled row can identify the editor below it.
  const titled = TITLED_RULE.exec(line.text);
  const titleStart = titled?.[1]?.length ?? line.text.length;
  const titleEnd = titled ? line.text.length - titled[2]!.length : titleStart;
  if (titled && (line.spans[0]?.from !== 0 || (line.spans.at(-1)?.to ?? 0) < line.text.length)) return false;
  return line.spans.length > 0 && line.spans.every(span =>
    (span.from >= titleStart && span.to <= titleEnd) || (span.fg === RULE_INK && !span.dim));
}

export function composerVisible(view: NudgeView): boolean {
  return liveFrameCaret(view) && editorBounds(view) !== undefined;
}

/** Find the prompt inside Claude's ruled frame, even if status text prints ❯. */
function composerRow(view: NudgeView): number {
  const { styled, cursor } = view;
  const fallback = () => {
    for (let y = view.rows.length - 1; y >= 0; y--) {
      if (styled?.[y]?.wrapped !== true && PROMPT.test(view.rows[y]!)) return y;
    }
    return -1;
  };
  if (!styled) return fallback();
  for (let first = styled.length - 1; first >= 1; first--) {
    if (!PROMPT.test(styled[first]!.text) || !ruleInk(styled[first - 1]!)) continue;
    if (!(PLAIN_RULE.test(styled[first - 1]!.text) || TITLED_RULE.test(styled[first - 1]!.text))) continue;
    const bottom = styled.findIndex((row, y) => y > first && PLAIN_RULE.test(row.text) && ruleInk(row));
    const caret = view.cursorHidden ? paintedEditorCaret(view, first, bottom) : cursor;
    if (bottom > first && (view.mailKeySent || (!cursor && !view.cursorHidden) ||
      (caret && caret.y >= first && caret.y < bottom))) return first;
  }
  return fallback();
}

/** Older built-in footer forms also identify an idle editor. */
const STANDALONE_MODE_LINE = /^ {2}(?:(?:⏵⏵ (?:auto mode on|accept edits on|bypass permissions on)|⏸ plan mode on)(?: \(shift\+tab to cycle\))?(?: · (?:\d+ shells?|\d+ background tasks?|esc to interrupt|↓ to manage))*|\? for shortcuts)$/u;

const CLAUDE_MODE = /^(?:⏵⏵ (?:auto mode|accept edits|bypass permissions|don't ask)|⏸ (?:plan|manual) mode) on(?: \(shift\+tab to cycle\))?$/u;
const ACTIVITY_COUNT = /^\d+ (?:shell|background task|agent|teammate|worktree)s?$/u;
const SHORTCUTS = '? for shortcuts';
const MODE_LINE_STARTS = ['⏵', '⏸', '--', '?', '←', '↓', 'PR', 'esc', '·'];

/**
 * A mode can share its row with counters, a PR and key hints in any order.
 * Without a mode Claude can put the agents hint before the shortcuts hint.
 * Check every segment so an appended choice still blocks a queued nudge.
 */
function modeLine(text: string): boolean {
  if (!text.startsWith('  ')) return false;
  // Vim insert mode accepts text. A visual selection does not.
  const parts = text.slice(2).replace(/^-- INSERT -- /u, '').split(' · ');
  if (CLAUDE_MODE.test(parts[0]!)) parts.shift();
  else if (!parts.includes(SHORTCUTS)) return false;
  return parts.every(part => /^PR #[1-9]\d*$/u.test(part) || ACTIVITY_COUNT.test(part) ||
    part === SHORTCUTS || part === '← for agents' || part === 'esc to interrupt' || part === '↓ to manage');
}

const BACKGROUND_COUNT = /^ {2}\d+ background tasks?$/u;

/** Every complete Claude-owned row that can end the user status area. */
function builtInFooter(text: string): boolean {
  return modeLine(text) || STANDALONE_MODE_LINE.test(text) || BACKGROUND_COUNT.test(text);
}

/** Input rows in Claude's bottom editor, whose cursor can be left on the footer after a paste. */
export function composerSpan(raw: readonly string[], cols?: number): [number, number] | undefined {
  const rows = raw.map(row => row.trimEnd());
  const last = lastMatchingRow(rows, /\S/u);
  if (!builtInFooter(rows[last] ?? '')) return;
  const bottom = lastMatchingRow(rows.slice(0, last), PLAIN_RULE);
  if (bottom < 2) return;
  const width = rows[bottom]!.length;
  if (cols !== undefined && (width < cols - 1 || width > cols)) return;
  let first = bottom - 1;
  while (first > 0 && (rows[first] === '' || rows[first]!.startsWith('  '))) first--;
  const top = rows[first - 1] ?? '';
  const input = rows[first] ?? '';
  if (!PROMPT.test(input) || !(PLAIN_RULE.test(top) || TITLED_RULE.test(top)) || stringWidth(top) !== width) return;
  // An independent choice pointer or a box inside a proposed editor may be
  // a real inset prompt. Leave that drawing to the ordinary prompt readers.
  if (rows.slice(first + 1, bottom).some(row => /^ {2,}(?:[❯›>]\s|[│┃┌┐└┘╭╮╰╯])/u.test(row))) return;

  // A shortcuts hint alone is shared with real choosers. A typed Claude
  // marker, its mode line or its completed turn establishes editor ownership.
  const before = rows.slice(0, first - 1).filter(row => row.trim() && !/^ *new task\? \/clear\b/u.test(row)).at(-1);
  if (!input.startsWith('❯\u00a0') && input !== '❯' &&
      !/^ {2}(?:-- INSERT -- )?[⏵⏸]/u.test(rows[last]!) &&
      !/^[✻✽✶✢✳·*] .+ · done \d{1,2}:\d{2}$/u.test(before ?? '')) return;
  // Status output can have arbitrary text, but a second built-in mode row
  // would put the proposed editor above another interface.
  if (rows.slice(bottom + 1, last).some(builtInFooter)) return;
  return [first, bottom - 1];
}

/** Dim placeholder recorded on an idle Claude Code composer. */
const PLACEHOLDER = 'Try "write a test for <filepath>"';
const QUEUED_HINT = '❯\u00a0Press up to edit queued messages';
const QUEUED_MARKER = '  ⎿  Queued · ctrl+x ctrl+s to send now';
// eslint-disable-next-line no-control-regex -- a retained control byte can occupy zero cells.
const RETAINED_INVISIBLE = /[\p{Default_Ignorable_Code_Point}\x00-\x08\x0b-\x1f\x7f-\x9f]$/u;

function placeholderInk(line: StyledLine): boolean {
  const body = bodyStyles(line);
  return body.length > 0 && body.every((style) => style.dim);
}

/** A changed prompt can explain a hidden editor while we wait for an inbox read. */
export function idleMailEditor(view: NudgeView) {
  const bounds = editorBounds(view);
  if (!bounds) return;
  for (let row = bounds.first - 2; row >= 0; row--) {
    if (view.rows[row]!.startsWith('❯ ')) return { ...bounds, prompt: view.rows[row] };
  }
  return bounds;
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

function liveFrameCaret(view: NudgeView): boolean {
  const { styled } = view;
  if (!styled) return false;
  const first = composerRow(view);
  const top = styled[first - 1];
  if (!top || !ruleInk(top) || !(PLAIN_RULE.test(top.text) || TITLED_RULE.test(top.text))) return false;
  const bottom = styled.findIndex((row, y) => y > first && PLAIN_RULE.test(row.text) && ruleInk(row));
  const lower = styled[bottom];
  if (!lower || stringWidth(top.text) !== stringWidth(lower.text) ||
    (view.viewportCols !== undefined && stringWidth(lower.text) < view.viewportCols - 1)) return false;
  const caret = view.cursorHidden ? paintedEditorCaret(view, first, bottom) : view.cursor;
  if (!caret || caret.y < first || caret.y >= bottom || caret.x < 2) return false;
  const row = view.untrimmedRow?.(caret.y);
  return row === undefined || (row.text.trimEnd() === styled[caret.y]?.text && caret.x <= stringWidth(row.text));
}

function queueFooter(rows: readonly StyledLine[], contiguous: boolean, view: NudgeView): boolean {
  // The status line is printed by the user's command. It may have any content
  // and any number of rows. Only Claude's own final mode row is parsed here.
  const last = rows.at(-1)?.text.trimEnd();
  const mode = last !== undefined && builtInFooter(last);
  // Claude's own footer ends the status area. Output painted after it is a
  // replacement panel or a changing screen, never another status row.
  if (rows.slice(0, -1).some(row => builtInFooter(row.text.trimEnd()))) return false;
  if (view.cursor !== undefined || view.cursorHidden) {
    // A submitted mailbox key can repaint the framed editor before its caret.
    // Only that post-key check may use a compact, complete built-in footer.
    if (!liveFrameCaret(view) && !(view.mailKeySent && mode && rows.length <= 2)) return false;
  } else if (!mode || (!contiguous && !STANDALONE_MODE_LINE.test(last ?? ''))) return false;
  // A partial or malformed built-in mode marker is never accepted as the
  // final row. Earlier rows are opaque status output from the user's script.
  return last === undefined || mode || !startsModeLine(rows.at(-1)!);
}

/**
 * A plain idle editor can have unrelated text below it. From the first
 * character of a mode marker, Vim prefix or list item, require the whole
 * footer before paste and before Enter. Only the original standalone modes
 * and background count can appear without the model. A partial item cannot.
 */
function startsModeLine(row: StyledLine): boolean {
  const text = row.text.trim();
  return /^\d/u.test(text) || MODE_LINE_STARTS.some(start => text.startsWith(start) || start.startsWith(text));
}

function idleFooter(rows: readonly StyledLine[], contiguous: boolean, view: NudgeView): boolean {
  if (queueFooter(rows, contiguous, view)) return true;
  if (!rows.length) return liveFrameCaret(view);
  const status = rows.at(-1)!.text.trimEnd();
  return rows.length === 1 && BACKGROUND_COUNT.test(status) &&
    (view.cursor === undefined || liveFrameCaret(view));
}

function editorBounds(view: NudgeView, first = composerRow(view)) {
  const { styled } = view;
  if (!styled || styled.length !== view.rows.length || styled[first]?.text !== view.rows[first]) return;
  const top = styled[first - 1];
  if (!top || top.text !== view.rows[first - 1] || !ruleInk(top)) return;
  const titled = TITLED_RULE.test(top.text);
  if (!titled && !PLAIN_RULE.test(top.text)) return;
  const bottom = styled.findIndex((row, y) => y > first && PLAIN_RULE.test(row.text) && ruleInk(row));
  const lower = styled[bottom];
  if (bottom <= first || !lower || lower.text !== view.rows[bottom] || !ruleInk(lower)) return;
  const { rows: footer, contiguous } = footerBelow(styled, bottom);
  if (!idleFooter(footer, contiguous, view)) return;
  if (titled) {
    // A title also appears in quoted output. Require a full-width lower rule
    // and the caret on one of its live input rows.
    if (stringWidth(top.text) !== lower.text.length || styled.slice(first, bottom).some(row =>
        PLAIN_RULE.test(row.text) && ruleInk(row))) return;
    const caret = view.cursorHidden ? paintedEditorCaret(view, first, bottom) : view.cursor;
    if (!caret || caret.y < first || caret.y >= bottom || caret.x < 2) return;
    const row = view.untrimmedRow?.(caret.y);
    if (!row || row.text.trimEnd() !== styled[caret.y]!.text || caret.x > stringWidth(row.text)) return;
  }
  return { first, bottom };
}

/** An owned body can still occupy the editor when its caret is hidden or moved. */
export function ownsMailDraft(view: NudgeView, line: string): boolean {
  const bounds = editorBounds(view);
  if (!bounds || !view.styled) return false;
  const rows = view.styled.slice(bounds.first, bounds.bottom);
  if (rows.some(placeholderInk)) return false;
  const proof = { ...view, cursor: undefined };
  if (promptDraft(rows, line, proof, bounds.first, 2)) return true;
  // Enter can leave a trailing newline or invisible byte in the owned editor.
  const tail = rows.at(-1)!;
  if (rows.length > 1 && tail.text.trim() === '') rows.pop();
  else {
    const text = tail.text.replace(RETAINED_INVISIBLE, '');
    if (text === tail.text) return false;
    rows[rows.length - 1] = { ...tail, text };
  }
  return promptDraft(rows, line, proof, bounds.first, 2);
}

/** Claude can park the hidden terminal cursor elsewhere and draw its caret in reverse video. */
function editorCaret(view: NudgeView, first: number, bottom: number) {
  if (!view.cursorHidden) return view.cursor;
  if (view.mailBodyUncontested) return paintedEditorCaret(view, first, bottom);
}

function paintedEditorCaret(view: NudgeView, first: number, bottom: number) {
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
  const visible = tail.text.replace(RETAINED_INVISIBLE, '');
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
  const editor = composerRow(view);
  return editor >= 0 && view.rows.slice(editor + 1).some(row => /^\s*Usage limit reached\b/u.test(row));
}

export function readiness(view: NudgeView): NudgeReadiness {
  const first = composerRow(view);
  const titled = TITLED_RULE.test(view.rows[first - 1] ?? '');
  const bounds = titled || (view.expectedDraft && view.mailbox && view.requireDraftEnd) ? editorBounds(view, first) : undefined;
  if (titled && !bounds) return 'unknown';
  if (view.expectedDraft && view.mailbox && view.requireDraftEnd) {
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
    // The user's status command owns the area below the lower rule. Claude's
    // built-in mode row, when present, is the final footer row. The live frame
    // and caret prove the composer independently of the status command.
    queueFooter: (rows, contiguous) => queueFooter(rows, contiguous, view),
    idleFooter: (rows, contiguous) => idleFooter(rows, contiguous, view),
    // The rule above the composer may carry the session's title in the same grey.
    selectComposer: (_lines, current) => composerRow(current),
    ruleRows: [PLAIN_RULE, TITLED_RULE],
    ruleInk,
  });
}
