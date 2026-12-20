import type { StyledLine } from '../../core/renderer.js';
import { bodyStyles, cursorTail, promptDraft, readingReadiness } from '../nudgeReading.js';
import { laterWidget, readFrameGeometry, readFramedInput } from '../structuralInput.js';
import { stringWidth } from '../../core/stringWidth.js';
import type { NudgeReadiness, NudgeView, QueueTranscript, RetainedDraftEdit } from '../types.js';
import { busyLine, reading } from './reading.js';

/** Claude Code draws the rules above and below its composer in this grey. */
const RULE_INK = '#888888';
const PLAIN_RULE = /^─{10,}$/u;
const TITLED_RULE = /^(─{10,}) \S(?:.*\S)? (─+)$/u;
const PROMPT = /^❯(?:[ \u00a0]|$)/u;

/** A strict prefix of Claude's own footer is evidence of a repaint in progress. */
function partialClaudeFooter(row: string): boolean {
  if (!row.startsWith('  ')) return false;
  const text = row.slice(2);
  if (!text.trim()) return false;
  const bases = [
    '⏵⏵ auto mode on', '⏵⏵ accept edits on', '⏵⏵ bypass permissions on', "⏵⏵ don't ask on",
    '⏸ plan mode on', '⏸ manual mode on', '-- INSERT -- ⏵⏵ auto mode on',
    '? for shortcuts', '← for agents', '↓ to manage', 'esc to interrupt', 'PR #1',
  ];
  const countForms = (part: string) => /^\d+ (?:shell|background task|agent|teammate|worktree)s?$/u.test(part);
  const complete = (part: string) => bases.includes(part) || countForms(part) || /^PR #[1-9]\d*$/u.test(part) ||
    bases.some(base => part === `${base} (shift+tab to cycle)`);
  const prefix = (part: string) => {
    const digits = /^\d+/u.exec(part)?.[0] ?? '1';
    const pr = /^PR #(\d*)/u.exec(part)?.[1] ?? '1';
    const forms = [...bases, ...bases.map(base => `${base} (shift+tab to cycle)`),
      `PR #${pr || '1'}`, ...['shell', 'shells', 'background task', 'background tasks',
        'agent', 'agents', 'teammate', 'teammates', 'worktree', 'worktrees'].map(noun => `${digits} ${noun}`)];
    return !complete(part) && forms.some(form => form.startsWith(part) && form !== part);
  };
  const parts = text.split(' · ');
  if (parts.length > 1 && !parts.slice(0, -1).every(complete)) return false;
  if (text.endsWith(' ·') && text.slice(0, -2).split(' · ').every(complete)) return true;
  if (text.endsWith(' · ') && parts.slice(0, -1).every(complete)) return true;
  return prefix(parts.at(-1) ?? '');
}

/** A second complete built-in footer below the frame is a redraw in flight. */
function ownFooter(row: string): boolean {
  return /^ {2}(?:⏵⏵ (?:auto mode|accept edits|bypass permissions|don't ask) on|⏸ (?:plan|manual) mode on|-- INSERT -- ⏵⏵ auto mode on|\? for shortcuts|← for agents|\d+ background tasks?)(?:\b|$)/u.test(row);
}

/** Known control rows are not ordinary status output while an older frame remains. */
function laterControl(row: string): boolean {
  return /^ {2}(?:-- VISUAL --|Application requests access\b|Allow access\b|Cancel\b|Approve Access\b|[1-9]\d*\. (?:Allow|Deny)\b|(?:⏵⏵|⏸) (?:Allow|Cancel)\b)/iu.test(row) ||
    /\bPR #[1-9]\d+ Allow access\b/iu.test(row) ||
    /(?:^ {2}| · )(?:Choose (?:a branch|an option|a template)\b|Select a task\b|Allow (?:access|workspace access)\b|[1-9]\d*\. Continue\b|[1-9]\d* options\b|ctrl\+y to approve access\b)/iu.test(row);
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

/** The same owned frame is used for readiness, mail and input visibility. */
export function readClaudeInput(view: NudgeView) {
  const proof = readFramedInput(view, {
    top: text => PLAIN_RULE.test(text) || TITLED_RULE.test(text), bottom: text => PLAIN_RULE.test(text),
    marker: PROMPT, markerWidth: 2, ink: ruleInk,
    busy: text => busyLine.test(text) || /^\s*esc to interrupt\b/u.test(text),
    continuation: line => /^ {2,}\S/u.test(line.text) || line.wrapped === true,
    repaint: (rows, bottom) => {
      const footer = rows.findIndex((row, index) => index > bottom && ownFooter(row));
      return rows.slice(bottom + 1).some(partialClaudeFooter) ||
        rows.slice(bottom + 1).some(laterControl) ||
        rows.slice(bottom + 1).filter(ownFooter).length > 1 ||
        (footer >= 0 && rows.slice(footer + 1).some(row => row.trim() !== ''));
    },
    caret: (current, first, bottom) => current.cursor && current.cursor.y >= first && current.cursor.y < bottom
      ? current.cursor : paintedEditorCaret(current, first, bottom),
  });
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
    if (!(PLAIN_RULE.test(styled[first - 1]!.text) || TITLED_RULE.test(styled[first - 1]!.text))) continue;
    const bottom = styled.findIndex((row, y) => y > first && PLAIN_RULE.test(row.text) && ruleInk(row));
    const caret = cursor && cursor.y >= first && cursor.y < bottom ? cursor : paintedEditorCaret(view, first, bottom);
    if (bottom > first && (view.mailKeySent || (!cursor && !view.cursorHidden) ||
      (caret && caret.y >= first && caret.y < bottom))) return first;
  }
  return fallback();
}

/** Input rows in Claude's bottom editor, whose cursor can be left on the footer after a paste. */
export function composerSpan(raw: readonly string[], cols?: number): [number, number] | undefined {
  const rows = raw.map(row => row.trimEnd());
  const geometry = readFrameGeometry(rows, { top: text => PLAIN_RULE.test(text) || TITLED_RULE.test(text),
    bottom: text => PLAIN_RULE.test(text), marker: PROMPT }, cols);
  if ('reason' in geometry) return;
  const { first, bottom } = geometry.frame;
  const input = rows[first] ?? '';
  // An independent choice pointer or a box inside a proposed editor may be
  // a real inset prompt. Leave that drawing to the ordinary prompt readers.
  if (rows.slice(first + 1, bottom).some(row => /^ {2,}(?:[❯›>]\s|[│┃┌┐└┘╭╮╰╯])/u.test(row))) return;

  // Text-only prompt detection has no terminal cursor. The painted frame and
  // Claude's own marker distinguish its draft from a transcript quotation.
  const before = rows.slice(0, first - 1).filter(row => row.trim() && !/^ *new task\? \/clear\b/u.test(row)).at(-1);
  if (!input.startsWith('❯\u00a0') && input !== '❯' &&
      !/^[✻✽✶✢✳·*] .+ · done \d{1,2}:\d{2}$/u.test(before ?? '')) return;
  if (rows.slice(bottom + 1).some(row => /^❯(?:[ \u00a0]|$)/u.test(row) ||
    /^\s*⟩ [1-9]\d*(?:\. | {2})/u.test(row))) return;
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

function editorBounds(view: NudgeView) {
  const span = readClaudeInput(view).span;
  return span ? { first: span.marker.row, bottom: span.frame.bottom } : postKeyEmptyBounds(view);
}

/** A submitted key can erase the caret before the queued turn is acknowledged. */
function postKeyEmptyBounds(view: NudgeView) {
  if (!view.mailKeySent || readClaudeInput(view).reason !== 'cursor') return;
  const geometry = readFrameGeometry(view.rows, { top: text => PLAIN_RULE.test(text) || TITLED_RULE.test(text),
    bottom: text => PLAIN_RULE.test(text), marker: PROMPT }, view.viewportCols);
  if ('reason' in geometry || laterWidget(view.rows, geometry.frame.bottom, false)) return;
  const { first, bottom } = geometry.frame;
  if (view.rows.slice(first, bottom).some((row, offset) =>
    (offset === 0 ? row.replace(PROMPT, '') : row).trim())) return;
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
  if (view.cursor && view.cursor.y >= first && view.cursor.y < bottom) return view.cursor;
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
  if (!proof.span && view.expectedDraft === undefined && postKeyEmptyBounds(view)) {
    return proof.busy ? 'queue' : 'ready';
  }
  if (!proof.span) return proof.busy ? 'busy' : proof.reason === 'viewport' ? 'unknown' : view.expectedDraft ||
    view.rows.some((row, i) => PROMPT.test(row) && (row.replace(PROMPT, '').trim() ||
      /^ {2}\S/u.test(view.rows[i + 1] ?? ''))) ? 'draft' : 'unknown';
  const result = readingReadiness(view, reading, {
    placeholder: PLACEHOLDER,
    placeholderInk: line => line.text === QUEUED_HINT ? confirmingQueue : placeholderInk(line),
    // Claude Code also offers a suggested next prompt in the same dim ink; typed text is never dim.
    anyHintInPlaceholderInk: true,
    // Enter during a running turn queues the line; the turn reads it at its next step.
    queueWhileBusy: true,
    clippedFooterOnWrappedDraft: true,
    wrappedRightMargin: 2,
    composerFramed: true,
    // The rule above the composer may carry the session's title in the same grey.
    selectComposer: (_lines, current) => composerRow(current),
    ruleRows: [PLAIN_RULE, TITLED_RULE],
    ruleInk,
  });
  if (proof.busy && result === 'ready' && view.expectedDraft === undefined) return view.whenBusy === 'skip' ? 'busy' : 'queue';
  return result;
}
