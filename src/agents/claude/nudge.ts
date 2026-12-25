import type { StyledLine } from '../../core/renderer.js';
import { bodyStyles, cursorTail, lastMatchingRow, matchesMultilineBox, promptDraft, readingReadiness } from '../nudgeReading.js';
import { laterWidget, readFrameGeometry, readFramedInput } from '../structuralInput.js';
import type { OwnedInputSpan } from '../structuralInput.js';
import { stringWidth } from '../../core/stringWidth.js';
import type { NudgeReadiness, NudgeView, QueueTranscript, RetainedDraftEdit } from '../types.js';
import { busyLine, reading } from './reading.js';

/** Claude Code draws the rules above and below its composer in this grey. */
const RULE_INK = '#888888';
const PLAIN_RULE = /^─{10,}$/u;
const TITLED_RULE = /^(─{10,}) \S(?:.*\S)? (─+)$/u;
const PROMPT = /^❯(?:[ \u00a0]|$)/u;
export const COMPLETION = /^[✻✽✶✢✳·*] (?:.+ · done \d{1,2}:\d{2}|Worked for (?:\d+h )?(?:\d+m )?\d+s)$/u;

/** A Claude editor may start with a plain rule or a grey rule carrying its title. */
export function claudeEditorTopRule(text: string): boolean {
  return PLAIN_RULE.test(text) || TITLED_RULE.test(text);
}

function ruleInk(line: StyledLine): boolean {
  // The title can have its own ink. The rule on both sides still has to
  // match, so a full-width titled row can identify the editor below it.
  const titled = TITLED_RULE.exec(line.text);
  const titleStart = titled?.[1]?.length ?? line.text.length;
  const titleEnd = titled ? line.text.length - titled[2]!.length : titleStart;
  for (let index = 0; index < line.text.length; index++) {
    const span = line.spans.find(item => item.from <= index && item.to > index);
    if (!span || ((index < titleStart || index >= titleEnd) && (span.fg !== RULE_INK || span.dim))) return false;
  }
  return line.text.length > 0;
}

export function composerVisible(view: NudgeView): boolean {
  return readClaudeInput(view).span !== undefined;
}

function editorFrame(view: NudgeView, startingEdit: boolean, ink: typeof ruleInk) {
  return readFramedInput(view, {
    top: claudeEditorTopRule, bottom: text => PLAIN_RULE.test(text),
    marker: PROMPT, markerWidth: 2, ink,
    busy: text => busyLine.test(text) || /^\s*esc to interrupt\b/u.test(text),
    continuation: line => /^ {2,}\S/u.test(line.text) || line.wrapped === true,
    caret: (current, first, bottom) => current.cursorHidden === true
      ? paintedEditorCaret(current, first, bottom, startingEdit) : current.cursor,
  });
}

/** Mail, typed input and answer confirmation require the editor's own ink. */
export function readClaudeInput(view: NudgeView, startingEdit = false) {
  const proof = editorFrame(view, startingEdit, ruleInk);
  if (proof.span) {
    const below = view.rows.slice(proof.span.frame.bottom + 1);
    // Claude's incomplete PR marker is still being painted. The remaining
    // status rows are opaque, but this exact built-in prefix is not complete.
    if (below.some(row => /^ {2}⏵⏵ auto mode on · PR #$/u.test(row))) {
      return { reason: 'frame' as const, busy: proof.busy };
    }
    const newer = laterWidget(view.rows, proof.span.frame.bottom);
    if (newer?.kind === 'turn') return { reason: 'competing-widget' as const, busy: proof.busy, competing: newer };
  }
  if (proof.span && TITLED_RULE.test(view.rows[proof.span.frame.top]!) &&
      view.untrimmedRow?.(proof.span.marker.row) === undefined) {
    return { reason: 'viewport' as const, busy: proof.busy };
  }
  return proof;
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
    if (!claudeEditorTopRule(styled[first - 1]!.text)) continue;
    const bottom = styled.findIndex((row, y) => y > first && PLAIN_RULE.test(row.text) && ruleInk(row));
    const caret = view.cursorHidden === true ? paintedEditorCaret(view, first, bottom) : cursor;
    if (bottom > first && ((!cursor && !view.cursorHidden) ||
      (caret && caret.y >= first && caret.y < bottom))) return first;
  }
  return fallback();
}

function editorGeometry(rows: readonly string[], cols?: number) {
  const geometry = readFrameGeometry(rows, { top: claudeEditorTopRule,
    bottom: text => PLAIN_RULE.test(text), marker: PROMPT }, cols);
  if ('frame' in geometry) return geometry.frame;
}

/** Match both rules even when printing the upper one wrapped the marker. */
export function claudeEditorFrame(rows: readonly string[], cols?: number) {
  const frame = editorGeometry(rows, cols);
  if (frame && !rows.slice(frame.bottom + 1).some(row => PROMPT.test(row))) return frame;
}

/** Status text can start with a marker or a bullet. A new marker needs its
 * own upper rule, even while its lower rule is still being drawn. */
function supersededAtStartup(rows: readonly string[], bottom: number): boolean {
  for (let row = bottom + 1; row < rows.length - 1; row++) {
    if (claudeEditorTopRule(rows[row]!) && PROMPT.test(rows[row + 1]!)) return true;
  }
  let next = laterWidget(rows, bottom);
  if (next?.kind === 'turn') {
    // A transcript followed by a PowerShell prompt has returned to the shell.
    const last = rows[lastMatchingRow(rows, /\S/u)]!;
    if (/^PS(?: [^>]+)?>$/u.test(last.trimEnd())) return true;
    // A bullet in the status must not hide a later dialog or input box.
    while (next?.kind === 'turn') next = laterWidget(rows, next.row);
  }
  return !!next;
}

/** Startup checks the focused box. The session checks the full screen for questions first. */
export function readyScreen(screen: string, view?: () => NudgeView): boolean {
  if (!view) {
    // Text cannot prove focus or distinguish a suggestion from a draft.
    // Require the latest complete frame to contain only a blank input.
    const rows = screen.trimEnd().split('\n').map(row => row.trimEnd());
    const frame = editorGeometry(rows);
    return !!frame && frame.bottom === frame.first + 1 && rows[frame.first] === '❯' &&
      !supersededAtStartup(rows, frame.bottom);
  }
  const current = view();
  const { span } = editorFrame(current, true, () => true);
  return !!span && !supersededAtStartup(current.rows, span.frame.bottom);
}

/** Input rows in Claude's bottom editor, whose cursor can be left on the footer after a paste. */
export function composerSpan(raw: readonly string[], cols?: number): [number, number] | undefined {
  const rows = raw.map(row => row.trimEnd());
  const frame = editorGeometry(rows, cols);
  if (!frame) return;
  const { first, bottom } = frame;
  const input = rows[first] ?? '';
  // A question in a boxed suggestion cannot be the heading for a pointer
  // below the lower rule. Leave the rows below visible to the prompt reader.
  if (bottom === first + 1 && /^❯[ \u00a0]Try ".+"$/u.test(input)) return [first, first];
  if (rows.slice(bottom + 1).some(row => PROMPT.test(row))) return;
  // An independent choice pointer or a box inside a proposed editor may be
  // a real inset prompt. Leave that drawing to the ordinary prompt readers.
  if (rows.slice(first + 1, bottom).some(row => /^ {2,}(?:[❯›>]\s|[│┃┌┐└┘╭╮╰╯])/u.test(row))) return;

  // Text-only prompt detection has no terminal cursor. The painted frame and
  // Claude's own marker distinguish its draft from a transcript quotation.
  if (!input.startsWith('❯\u00a0') && input !== '❯' && completionRow(rows, frame.top) === undefined) return;
  if (rows.slice(bottom + 1).some(row => /^\s*⟩ [1-9]\d*(?:\. | {2})/u.test(row))) return;
  return [first, bottom - 1];
}

function completionRow(rows: readonly string[], top: number): number | undefined {
  let row = top - 1;
  while (row >= 0 && (!rows[row]!.trim() || /^ *new task\? \/clear\b/u.test(rows[row]!))) row--;
  return COMPLETION.test(rows[row] ?? '') ? row : undefined;
}

/** Only a focused editor immediately following a completed turn supersedes
 * choices in the transcript. After typing, require the exact echo there. */
export function completedBeforeEditor(view: NudgeView, startingEdit = false): number | undefined {
  const { span, busy } = readClaudeInput(view, startingEdit);
  if (!span || busy || span.trimmedContent) return;
  // A suggestion can be replaced by a new edit. It cannot prove an echo or
  // authorise Enter on its own, even when the words happen to match.
  const suggestion = startingEdit && editorSuggestion(view, span);
  if (span.occupied && !suggestion) {
    if (!view.expectedDraft || span.cursor.y !== span.frame.bottom - 1 ||
      span.cursor.x < stringWidth(view.rows[span.cursor.y]!) || readiness(view) !== 'ready') return;
  } else if (span.cursor.y !== span.marker.row || span.cursor.x !== span.marker.column) return;
  return completionRow(view.rows, span.frame.top);
}

/** The answer can be repeated in the transcript while the next turn runs.
 * Only the focused, empty editor separates that transcript from live controls. */
export function menuAnswerClosed(view: NudgeView, question: string): boolean {
  const { span } = readClaudeInput(view, true);
  if (!span || span.trimmedContent || span.cursor.y !== span.marker.row || span.cursor.x !== span.marker.column ||
      (span.occupied && !editorSuggestion(view, span))) return false;
  const { top, bottom } = span.frame;
  if (view.rows.slice(top).some(row => row.includes(question))) return false;

  // An incomplete panel may not have enough choices for prompt detection.
  // Check both sides of the editor back to the most recent transcript entry.
  for (let i = view.rows.length - 1; i >= 0; i--) {
    if (i >= top && i <= bottom) continue;
    const row = view.rows[i]!;
    if (i < top && /^● \S/u.test(row)) break;
    if (row.trim() === question || /^ *(?:Ask ·|↑\/↓ |(?:❯ *)?\d+\.(?: |$))/u.test(row) ||
        /^ {2}\S.*\?$/u.test(row)) return false;
  }
  return true;
}

/** Dim placeholder recorded on an idle Claude Code composer. */
const PLACEHOLDER = 'Try "write a test for <filepath>"';
// Both shortcuts can change, including the number of keys in a sequence.
const QUEUED_HINT = /^❯\u00a0Press \S+(?: \S+)* to edit queued messages$/u;
const QUEUED_MARKER = /^ {2}⎿ {2}Queued · \S+(?: \S+)* to send now$/u;
// eslint-disable-next-line no-control-regex -- a retained control byte can occupy zero cells.
const RETAINED_INVISIBLE = /[\p{Default_Ignorable_Code_Point}\x00-\x08\x0b-\x1f\x7f-\x9f]$/u;

function placeholderInk(line: StyledLine): boolean {
  const body = bodyStyles(line);
  return body.length > 0 && body.every((style) => style.dim);
}

function editorSuggestion(view: NudgeView, span: OwnedInputSpan): boolean {
  return !!view.styled && !QUEUED_HINT.test(view.rows[span.marker.row]!) &&
    claudeEditorContent(view.styled, span.marker.row, span.frame.bottom) === 'suggestion';
}

function editorInk(lines: readonly StyledLine[], first: number, bottom: number) {
  return lines.slice(first, bottom).flatMap((line, row) => bodyStyles(line, row === 0));
}

/** A number can occur in a transcript row, including beside another label.
 * Remember the number alone, even if the old line count was different. */
export function pasteNumbersBefore(view: NudgeView): ReadonlySet<string> | null {
  const { span, busy } = readClaudeInput(view, true);
  if (!span || busy || span.trimmedContent || span.editable.length !== 1 ||
    span.cursor.x !== span.marker.column || view.viewerEchoPending ||
    (span.occupied && !editorSuggestion(view, span))) return null;
  const numbers = new Set<string>();
  for (const match of view.rows.join('').matchAll(/\[Pasted text #(\d+)/gu)) numbers.add(match[1]!);
  return numbers;
}

const FOLDED = /^❯[ \u00a0]\[Pasted text #([1-9]\d*)(?: \+([1-9]\d* lines?))?\]$/u;

/** Claude paints both hard breaks and soft wraps with a two-cell gutter. */
export function matchBox(view: NudgeView, body: string, previous: ReadonlySet<string> | null): boolean | 'folded' | undefined {
  const multiline = /[\r\n]/u.test(body);
  if (!multiline && !view.rows.some(row => FOLDED.test(row))) return undefined;
  const { span, busy } = readClaudeInput(view);
  if (!span) return multiline ? false : undefined;
  const row = span.marker.row;
  const label = FOLDED.exec(view.rows[row]!);
  if (!label) return multiline ? !busy && matchesMultilineBox(view, span, body) : undefined;
  // Custom status rows can precede the hint or quote its words. Only a
  // complete, separately drawn hint at Claude's own inset proves a fold.
  const hint = view.rows.some((text, y) => y > span.frame.bottom && /^ {2}paste again to expand *$/u.test(text) &&
    !view.styled?.[y]?.wrapped && !view.styled?.[y + 1]?.wrapped);
  if (!hint || !body.trim() || !previous || previous.has(label[1]!) || busy || span.trimmedContent ||
    view.viewerEchoPending || !view.styled || !view.viewportCols || span.editable.length !== 1 ||
    span.cursor.y !== row || span.cursor.x !== label[0].length ||
    bodyStyles(view.styled[row]!).some(style => style.dim || style.inverse)) return false;
  const lines = body.split(/\r?\n/u);
  if (lines.some(line => /\p{Cc}/u.test(line))) return false;
  const breaks = lines.length - 1;
  // Claude counts line breaks, with no count for a single line and singular wording for one break.
  const count = breaks === 0 ? undefined : breaks === 1 ? '1 line' : breaks + ' lines';
  return label[2] === count ? 'folded' : false;
}

/** Only the first glyph can be covered by the caret. The rest must show dim ink. */
export function claudeEditorContent(lines: readonly StyledLine[], first: number, bottom: number) {
  const ink = editorInk(lines, first, bottom);
  const caret = ink[0];
  if (!caret) return 'empty';
  const hint = caret.inverse && !caret.bold && !caret.italic && !caret.underline &&
    /^❯[ \u00a0]\S/u.test(lines[first]!.text) ? ink.slice(1) : ink;
  return hint.length && hint.every(style => style.dim) ? 'suggestion' : 'draft';
}

/** A bare Enter must also wait through a partial repaint of a suggestion. */
export function dimSuggestion(view: NudgeView): boolean {
  if (!view.styled) return false;
  const frame = claudeEditorFrame(view.rows);
  if (frame) return claudeEditorContent(view.styled, frame.first, frame.bottom) === 'suggestion';
  const first = lastMatchingRow(view.rows, PROMPT);
  if (first < Math.max(0, view.rows.length - 8)) return false;
  let bottom = first + 1;
  while (bottom < view.rows.length && /^ {2,}\S/u.test(view.rows[bottom]!)) bottom++;
  return claudeEditorContent(view.styled, first, bottom) === 'suggestion';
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
    if (!QUEUED_MARKER.test(rows[i]!)) continue;
    result.markers++;
    if (styled && echo >= 0 && promptDraft(styled.slice(echo, i), line, { ...view, cursor: undefined }, echo, 2)) {
      result.matching++;
      lastMatch = i;
    }
    echo = -1;
  }
  if (lastMatch < 0) return result;
  const hint = bounds && styled?.[bounds.first];
  if (!bounds || !hint || !QUEUED_HINT.test(hint.text) || lastMatch >= bounds.first - 1) return result;
  const status = rows.slice(lastMatch + 1, bounds.first - 1).filter(row => row.trim());
  if (status.length < 1 || status.length > 2 || !busyLine.test(status[0]!) ||
    (status.length === 2 && !/^\s*◐ \S+ · \/effort$/u.test(status[1]!))) return result;
  const [caret, ...rest] = bodyStyles(hint);
  result.atEditor = caret?.inverse === true && rest.length > 0 && rest.every(style => style.dim && !style.inverse) &&
    readComposer(view, true) === 'queue';
  return result;
}

function editorBounds(view: NudgeView) {
  const span = readClaudeInput(view).span;
  return span ? { first: span.marker.row, bottom: span.frame.bottom, trimmedContent: span.trimmedContent } : undefined;
}

/** An owned body can still occupy the editor when its caret is hidden or moved. */
export function ownsMailDraft(view: NudgeView, line: string): boolean {
  const bounds = editorBounds(view);
  if (!bounds || bounds.trimmedContent || !view.styled) return false;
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
  if (view.cursorHidden === true) return view.mailBodyUncontested
    ? paintedEditorCaret(view, first, bottom) : undefined;
  if (view.cursor && view.cursor.y >= first && view.cursor.y < bottom) return view.cursor;
}

function paintedEditorCaret(view: NudgeView, first: number, bottom: number, startingEdit = false) {
  let caret;
  for (let y = first; y < bottom; y++) {
    const row = view.untrimmedRow?.(y, true);
    if (!row) return;
    for (const span of row.spans) {
      if (!span.inverse) continue;
      // Claude can paint the insertion cell over the first letter of a dim hint.
      const firstLetter = startingEdit && y === first && span.from === 2 && span.to === 3;
      if (caret || (!firstLetter && row.text.slice(span.from, span.to) !== ' ') || span.bold || span.dim || span.italic ||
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
  if (!styled || !bounds || bounds.trimmedContent) return;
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
  // The real frame and caret were proved above. This copy is only for exact
  // body comparison after removing the one proved suffix. Its physical rows
  // must follow that local edit, including the moved end after a newline.
  const proof = { ...view, rows: body.map(row => row.text), styled: body, expectedDraft: line,
    cursorHidden: false,
    cursor: newline ? { y: last - 1, x: stringWidth(body[last - 1]!.text) } : cursor,
    untrimmedRow: (y: number) => body[y] };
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
  const bounds = titled || (view.expectedDraft && view.mailbox && view.requireDraftEnd) ? editorBounds(view) : undefined;
  if (titled && !bounds) return 'unknown';
  if (view.expectedDraft && view.mailbox && view.requireDraftEnd) {
    const cursor = bounds && editorCaret(view, bounds.first, bounds.bottom);
    if (!bounds || !cursor || cursor.y !== bounds.bottom - 1 || cursor.x < stringWidth(view.rows[cursor.y]!)) return 'draft';
    return readComposer({ ...view, cursor });
  }
  return readComposer(view);
}

function readComposer(view: NudgeView, confirmingQueue = false): NudgeReadiness {
  const proof = readClaudeInput(view);
  if (!proof.span) return proof.busy ? 'busy' : proof.reason === 'viewport' ? 'unknown' : view.expectedDraft ||
    view.rows.some((row, i) => PROMPT.test(row) && (row.replace(PROMPT, '').trim() ||
      /^ {2}\S/u.test(view.rows[i + 1] ?? ''))) ? 'draft' : 'unknown';
  if (proof.span.trimmedContent) return 'draft';
  const first = proof.span.marker.row;
  if (view.expectedDraft && view.styled &&
    editorInk(view.styled, first, proof.span.frame.bottom).some(style => style.dim)) return 'draft';
  const readingView = view.cursorHidden === true ? { ...view, cursor: proof.span.cursor } : view;
  const result = readingReadiness(readingView, reading, {
    placeholder: PLACEHOLDER,
    placeholderInk: line => QUEUED_HINT.test(line.text) ? confirmingQueue : placeholderInk(line),
    // Claude Code also offers a suggested next prompt in the same dim ink; typed text is never dim.
    anyHintInPlaceholderInk: true,
    // Enter during a running turn queues the line; the turn reads it at its next step.
    queueWhileBusy: true,
    clippedFooterOnWrappedDraft: true,
    wrappedRightMargin: 2,
    composerFramed: true,
    selectComposer: () => first,
    ruleRows: [PLAIN_RULE, TITLED_RULE],
    ruleInk,
  });
  if (proof.busy && result === 'ready' && view.expectedDraft === undefined) return view.whenBusy === 'skip' ? 'busy' : 'queue';
  return result;
}
