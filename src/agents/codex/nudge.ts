import type { StyledLine } from '../../core/renderer.js';
import { bodyStyles, lastMatchingRow, readingReadiness } from '../nudgeReading.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import { matchesDraft } from './draft.js';
import { reading, ruledLayout } from './reading.js';
import { readFrameGeometry, readFramedInput } from '../structuralInput.js';
import type { InputProof, OwnedInputSpan } from '../structuralInput.js';
import { isSlashDraft } from '../input.js';

/** Dim placeholder on an idle Codex composer. The status row under it is not text. */
const PLACEHOLDER = 'Ask Codex to do anything';

/**
 * Codex draws its model and context below the composer, sometimes followed
 * by a shortcuts hint. The 80-column captures show only the model line.
 */
const MODEL_STATUS = /^ {2}GPT-\S+ (?:default|minimal|low|medium|x?high)(?: fast)?\s+·\s+Context \d+% left\s+·\s+weekly \d+% left(?:\s*·.*)?$/u;
const SHORTCUTS = /^\s*(?:← for agents\s+·\s+)?\? for shortcuts\s*$/u;
const BUSY_SHORTCUTS = /^ {2}(?:← for agents · )?\? for shortcuts(?: +⚠ \d+ warnings? · f2 to view)?$/u;
const TAB_HINT = '  tab to queue message';
const WORKING = /^• Working \([^)]*esc to interrupt\)/u;
const COMPLETED = /^(?:▸ | {2})Worked for \d+[a-z]+(?: \d+[a-z]+)*(?: • \d{2}:\d{2})?$/u;
const QUOTA = /^ +⚠ weekly limit: \d+% left · \/status$/u;
const WELCOME = /^ {2}>_ OpenAI Codex \(v[\d.]+\)$/u;

function requiresCompletion(view: NudgeView): boolean {
  return view.mailbox === true || (view.whenBusy === 'skip' && view.expectedDraft === undefined);
}

/** The ruled input owns its marker and caret independently of footer wording. */
export function readCodexInput(view: NudgeView): InputProof {
  if (!view.styled) return { reason: 'ink', busy: view.runningTurn === true || view.rows.some(row => WORKING.test(row)) };
  const proof = readFramedInput(view, {
    ...ruledLayout, markerWidth: 2,
    busy: text => WORKING.test(text),
    // Full-width paints can mark every row inside the rules as wrapped.
    continuation: line => /^ {2}/u.test(line.text),
  });
  const span = proof.span;
  if (span) {
    const needsIdle = proof.busy || view.runningTurn || requiresCompletion(view);
    const busy = view.rows.slice(span.frame.bottom + 1).some(row => WORKING.test(row)) ||
      (needsIdle && !idleTurn(view, span.frame.top));
    if (isSlashDraft(view.rows[span.marker.row]!.slice(2))) {
      return { reason: 'competing-widget', busy,
        competing: { row: span.marker.row, kind: 'dialog' } };
    }
    const row = view.rows.findIndex((text, index) => index > span.frame.bottom && /^›(?: |$)/u.test(text));
    if (row >= 0) return { reason: 'competing-widget', busy, competing: { row, kind: 'turn' } };
    return { ...proof, busy };
  }
  return { ...proof, busy: proof.busy || view.runningTurn === true };
}

function ruledCandidate(view: NudgeView): boolean {
  // Only a proved ruled editor can set this flag. Wait for the same frame on a redraw.
  if (view.runningTurn) return true;
  const marker = lastMatchingRow(view.rows, /^›(?: |$)/u);
  if (marker < 0) return false;
  if (ruledLayout.top(view.rows[marker - 1] ?? '')) return true;
  // A surviving closing rule still identifies an incomplete framed editor.
  // The legacy reader must not authorise typing or Enter in that frame.
  const next = view.rows.findIndex((row, at) => at > marker && (ruledLayout.bottom(row) || MODEL_STATUS.test(row)));
  return next >= 0 && ruledLayout.bottom(view.rows[next]!);
}

/** All three submit paths require typed ink and the complete line at the caret. */
export function matchesRuledDraft(input: readonly StyledLine[], line: string, view: NudgeView, at: number): boolean {
  return input.every(row => {
    if (!row.text.slice(2).trim()) return true;
    const ink = bodyStyles(row);
    return ink.length > 0 && ink.every(style => !style.dim && !style.inverse);
  }) && matchesDraft(input, line, view, at, true, 'ruled');
}

function ruledReadiness(view: NudgeView, proof: InputProof): NudgeReadiness {
  if (!proof.span) return proof.busy ? 'busy' : 'unknown';
  if (proof.span.trimmedContent) return 'draft';
  const { marker, frame } = proof.span;
  const input = view.styled!.slice(marker.row, frame.bottom);
  const first = input[0]!;
  const physical = view.untrimmedRow?.(marker.row);
  const bare = first.text === '›' && marker.row === frame.bottom - 1 && view.cursor?.x === 2 &&
    (physical === undefined || (physical.text.slice(1, 2) === ' ' &&
      !physical.spans.some(span => span.from <= 1 && span.to > 1 && (span.inverse || span.bg !== null))));
  const clear = input.length === 1 && (first.text === '› ' || bare ||
    (first.text === '› ' + PLACEHOLDER && dimInk(first)));
  if (view.expectedDraft !== undefined) {
    const action = ruledDraftAction(view, frame);
    if (action !== (view.queueDraft ? 'queue' : 'idle')) return 'busy';
    return matchesRuledDraft(input, view.expectedDraft, view, marker.row) ? 'ready' : 'draft';
  }
  if (!clear) return 'draft';
  if (proof.busy || view.rows.includes(TAB_HINT, frame.bottom + 1)) return view.whenBusy === 'skip' ? 'busy' : 'queue';
  return 'ready';
}

export function composerBlock(rows: readonly string[]): string {
  const frame = readFrameGeometry(rows, ruledLayout);
  if ('frame' in frame) return rows.slice(frame.frame.first, frame.frame.bottom + 1).join('\n');
  const at = lastMatchingRow(rows, /^› /u);
  return rows.slice(Math.max(0, at)).join('\n');
}

/** While an answer streams, the work line disappears. The focused editor
 * stays in place and typing reveals which submit key the turn will take. */
export function idlePane(view: NudgeView, mailbox?: boolean): string | undefined {
  if (ruledCandidate(view)) {
    if (!mailbox || view.whenBusy === 'skip' ||
      ruledReadiness(view, readCodexInput({ ...view, mailbox })) !== 'queue') return undefined;
    return composerBlock(view.rows);
  }
  if (!mailbox || view.whenBusy === 'skip' || view.cursor?.x !== 2) return undefined;
  const at = view.cursor.y;
  const row = view.styled?.[at];
  const below = view.rows.slice(at + 3).filter(text => text.trim() !== '');
  if (row?.text !== '› ' + PLACEHOLDER || !dimInk(row) || view.rows[at + 1] !== '' ||
    !MODEL_STATUS.test(view.rows[at + 2] ?? '') ||
    !(below.length === 0 || (below.length === 1 && BUSY_SHORTCUTS.test(below[0]!)))) return undefined;
  return composerBlock(view.rows);
}

export function queuedLine(view: NudgeView, line: string): boolean {
  const start = view.rows.lastIndexOf('• Queued follow-up inputs');
  if (start < 0) return false;
  for (let i = start + 1; view.rows[i]?.startsWith('  ↳ '); i++) {
    let entry = view.rows[i]!.slice(4);
    while (view.rows[i + 1]?.startsWith('    ') && view.rows[i + 1] !== '    shift+← edit last queued message') {
      entry += ' ' + view.rows[++i]!.slice(4);
    }
    if (entry === line) return true;
  }
  return false;
}

/**
 * A status-shaped row in a draft has the real footer below it. The footer
 * ends the unruled input even when a new status item follows.
 */
function isFooter(line: StyledLine, below: readonly StyledLine[], view: NudgeView): boolean {
  const index = view.rows.length - below.length - 1;
  if (view.rows[index - 1] !== '' || below.some(row => MODEL_STATUS.test(row.text))) return false;
  if (!SHORTCUTS.test(line.text) && !MODEL_STATUS.test(line.text)) return false;
  return below.every(row => !row.text.startsWith('› ') && !/^\s*[┌╭]/u.test(row.text));
}

function dimInk(line: StyledLine): boolean {
  const body = bodyStyles(line);
  return body.length > 0 && body.every((style) => style.dim);
}

/** The input marker also occurs in transcripts and custom shell prompts. */
export function composerVisible(view: NudgeView, requireFooter = false): boolean {
  if (ruledCandidate(view)) return readCodexInput(view).span !== undefined;
  const { cursor, styled } = view;
  if (!cursor || !styled) return false;
  let at = styled.length - 1;
  while (at >= 0 && (styled[at]!.wrapped || !/^›(?: |$)/u.test(styled[at]!.text))) at--;
  const editor = styled[at];
  if (!editor) return false;
  if (!requireFooter && cursor.y === at && editor.text === '› ' + PLACEHOLDER && dimInk(editor)) return true;
  for (let i = at + 1; i < styled.length; i++) {
    const row = styled[i]!;
    if (!row.wrapped && (MODEL_STATUS.test(row.text) || BUSY_SHORTCUTS.test(row.text) || SHORTCUTS.test(row.text))) {
      if (cursor.y >= at && cursor.y < i && styled.slice(i + 1).every(line => !line.text.trim() ||
        BUSY_SHORTCUTS.test(line.text) || line.text === TAB_HINT)) return true;
    }
    if (!row.wrapped && row.text.trim() && !row.text.startsWith('  ')) return false;
  }
  if (requireFooter) return false;
  // A short viewport can end inside the editor, before the blank spacer and footer.
  // Codex paints its own continuation indent. A shell wrapping a glyph prompt does not.
  return cursor.y > at && cursor.y < styled.length && cursor.x >= 2 &&
    styled.slice(at + 1, cursor.y + 1).every(row => !row.wrapped && row.text.startsWith('  ')) &&
    styled.slice(cursor.y + 1).every(row => !row.text.trim() || row.text.startsWith('  '));
}

function lastTurnRow(view: NudgeView, composer: number): number {
  let end = composer - 1;
  while (end >= 0 && (!view.rows[end]!.trim() || QUOTA.test(view.rows[end]!))) end--;
  return end;
}

function completionTrailer(view: NudgeView, end: number): boolean {
  const trailer = view.styled?.[end];
  return trailer !== undefined && COMPLETED.test(trailer.text) && dimInk(trailer);
}

function latestTurn(view: NudgeView, top: number) {
  for (let row = top - 1; row >= 0; row--) {
    const text = view.rows[row]!;
    if (WORKING.test(text)) return 'working';
    if (text.startsWith('› ')) return 'request';
    if (completionTrailer(view, row)) return 'complete';
  }
}

/** The latest turn must have ended, or the initial welcome must still be on screen. */
function idleTurn(view: NudgeView, top: number): boolean {
  const turn = latestTurn(view, top);
  if (turn) return turn === 'complete';
  if (view.runningTurn) return false;
  const history = view.rows.slice(0, top);
  const help = history.indexOf('  /review - review any changes and find issues');
  return help >= 0 && history.slice(0, help).some(row => WELCOME.test(row));
}

/** Only for a draft we can prove. A long answer or the paste itself can scroll the completion away. */
export function ruledDraftAction(view: NudgeView, frame: OwnedInputSpan['frame']): 'idle' | 'queue' | 'clear' | undefined {
  const above = view.styled?.[frame.top - 1];
  if (above?.text.startsWith('› /') && above.spans.some(span => span.inverse)) return undefined;
  if (view.rows.includes(TAB_HINT, frame.bottom + 1)) return 'queue';
  if (latestTurn(view, frame.top) === 'working' ||
    view.rows.slice(frame.bottom + 1).some(row => WORKING.test(row))) return 'clear';
  return 'idle';
}

/** Inspect the same editor immediately before submitting or erasing its owned line. */
export function stagedDraft(view: NudgeView, line: string): 'idle' | 'queue' | 'clear' | undefined {
  if (ruledCandidate(view)) {
    const proof = readCodexInput(view);
    if (!proof.span || proof.span.trimmedContent) return undefined;
    const { marker, frame } = proof.span;
    const input = view.styled!.slice(marker.row, frame.bottom);
    if (!matchesRuledDraft(input, line, view, marker.row)) return undefined;
    return ruledDraftAction(view, frame);
  }
  const { rows, styled } = view;
  const at = lastMatchingRow(rows, /^› /u);
  const status = lastMatchingRow(rows, MODEL_STATUS);
  if (!styled || at < 0 || view.cursor?.y !== status - 2 || rows[status - 1] !== '') return undefined;
  const hints = rows.slice(status + 1).filter(row => row.trim());
  if (hints.length > 1 || (hints[0] && hints[0] !== TAB_HINT && !BUSY_SHORTCUTS.test(hints[0]))) return undefined;
  if (!matchesDraft(styled.slice(at, status), line, view, at, true)) return undefined;
  if (hints[0] === TAB_HINT) return 'queue';
  if (completionTrailer(view, lastTurnRow(view, at))) {
    const history = rows.slice(0, at);
    if (!history.slice(lastMatchingRow(history, /^› /u) + 1).some(row => WORKING.test(row))) return 'idle';
  }
  return 'clear';
}

export function readiness(view: NudgeView): NudgeReadiness {
  if (ruledCandidate(view)) return ruledReadiness(view, readCodexInput(view));
  const at = lastMatchingRow(view.rows, /^› /u);
  if (at < 0) return 'unknown';
  const status = view.rows.findIndex((row, i) => i > at && MODEL_STATUS.test(row));
  if (!view.cursor || (view.expectedDraft !== undefined && (view.cursor.y < at ||
    (status >= 0 && view.cursor.y >= status)))) {
    // An unfocused copy is still visible, but cannot prove ownership.
    return view.expectedDraft !== undefined && view.rows[at] === '› ' + view.expectedDraft ? 'draft' : 'unknown';
  }
  if (view.expectedDraft === undefined && view.cursor.y !== at) {
    if (view.reminderDisplacement && view.whenBusy === 'queue' && view.cursor.y > at && view.cursor.y < status &&
      view.styled?.[at] && !dimInk(view.styled[at]) && composerVisible(view)) return 'draft';
    return view.rows.slice(0, at).some(row => WORKING.test(row)) ? 'busy' : 'unknown';
  }
  const hints = view.rows.slice(status + 1).filter(row => row.trim() !== '');
  const busyFooter = status > at && hints.length <= 1 &&
    (hints.length === 0 || hints[0] === TAB_HINT || BUSY_SHORTCUTS.test(hints[0]!));
  const tab = hints[0] === TAB_HINT;
  const active = busyFooter && (tab || view.rows.slice(0, at).some(row => WORKING.test(row)));
  const editor = view.cursor;
  const queue = active && editor !== undefined && (view.expectedDraft === undefined
    ? editor.y === at && editor.x === 2 && hints[0] !== TAB_HINT
    : hints[0] === TAB_HINT && editor.y >= at && editor.y < status);
  if (requiresCompletion(view) && (view.queueDraft || !idleTurn(view, at))) {
    if (view.expectedDraft === undefined) return idlePane(view, true) !== undefined ? 'queue' : 'busy';
    if (!view.queueDraft || !queue || !tab) return 'busy';
  }
  // The hint stays up while the work line repaints between steps. Enter at
  // this point would steer the current turn.
  if (active && tab && (!view.queueDraft || !queue || view.whenBusy === 'skip')) return 'busy';
  return readingReadiness(view, reading, {
    // The cursor owns the live input row when that row bears the marker.
    // Otherwise the shared matcher keeps its previous bottom-up selection.
    selectComposer: (lines, current, composer) => {
      const at = current.cursor?.y;
      return at !== undefined && lines[at]?.wrapped !== true && composer.test(lines[at]?.text ?? '') ? at : undefined;
    },
    placeholder: PLACEHOLDER,
    placeholderInk: dimInk,
    matchesDraft: (rows, expected, current, start) => matchesDraft(rows, expected, current, start, true),
    queueWhileBusy: queue,
    composerFramed: queue,
    status: (line, below) => (active && MODEL_STATUS.test(line.text) &&
      below.every(row => !row.text.trim() || row.text === TAB_HINT || BUSY_SHORTCUTS.test(row.text))) || isFooter(line, below, view),
  });
}
