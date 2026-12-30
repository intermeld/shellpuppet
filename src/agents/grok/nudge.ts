import { stringWidth } from '../../core/stringWidth.js';
import { cursorTail, fullEditor, lastMatchingRow, matchProseRows, matchesWrappedDraft, onlyBlankRowsAfter } from '../nudgeReading.js';
import { matchingRuleInk, readFrameGeometry, readFramedInput } from '../structuralInput.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import { welcomePanel } from './welcome.js';

const FRAME = {
  top: (text: string) => /^ {2}(?:┌─+(?: *[↑▲] *─+)?┐|╭─+(?: *[↑▲] *─+)?╮)$/u.test(text),
  bottom: (text: string) => /^ {2}(?:└─{10,}.*┘|╰─{10,}.*╯)$/u.test(text),
  marker: /^ {2}│ [>↑▲] /u,
};
const TURN = /^ {5}> \S/u;
// Turn summaries can close a request without an answer. A duration in ordinary prose cannot.
const CLOSED = /^ {5}(?:Worked for|Turn cancelled(?: by user)? in|Turn stopped after) \d+(?:\.\d+)?(?:ms|[smh])(?: ?\d+(?:\.\d+)?(?:ms|[smh])){0,2}\.?$/u;
const TIP = /^ {3}(?:Tip: |Coming from another tool\?)/u;
const SPINNER = /^ {3}[|/\\-] \S|^ {2}│ {2}♦ Thinking/u;
const CANCEL = /(?:^ {2}|│ {2})Ctrl\+c:cancel\b|^esc to cancel\b/u;
const SEND = /^ {2}Enter:send {2}│/u;
const QUEUE = /^ {2}Enter:queue\b/u;
// Grok 2.0.25 keeps a combining accent with the letter before a hyphen.
const WORD_LAYOUT = {
  breaks: /(?<=[\p{L}\p{Nd}]\p{M}*-)(?=[\p{L}\p{Nd}])|(?<=[!/?|}])(?=\p{L})|(?<=[?|])(?=\p{Nd})|(?<=\/)(?=[_$(])|(?<=\.)(?=\$)|(?<=[.:\\])(?=\\)/u,
};

/** Rendered rows lose the trailing space of an empty input marker. */
export function supersedesGrokBox(row: string): boolean {
  return TURN.test(row) || CLOSED.test(row) || /^ {2}(?:[┌╭]─{10,}|│ [>↑▲](?: |$))/u.test(row);
}

function newerWidget(row: string): boolean {
  return supersedesGrokBox(row) || /^ {2}│ {2}\d+ \([○•●]\) /u.test(row);
}

// A clipped transcript can still delimit an answer. Typing needs the complete frame.
export function composerFrame(rows: readonly string[]) {
  const geometry = readFrameGeometry(rows, { top: text => /^ {2}[┌╭]─{10,}/u.test(text),
    bottom: text => /^ {2}[└╰]─{10,}/u.test(text), marker: /^ {2}│ [>↑▲]/u, allowUnequalWidth: true });
  if ('frame' in geometry && !rows.slice(geometry.frame.bottom + 1).some(newerWidget)) {
    return geometry.frame;
  }
}

export function composerSpan(rows: readonly string[]): [number, number] | undefined {
  const frame = composerFrame(rows);
  if (frame) return [frame.first, frame.bottom - 1];
}

export function readGrokInput(view: NudgeView) {
  const { rows } = view;
  const proof = readFramedInput({ ...view, viewportCols: undefined }, {
    ...FRAME, markerWidth: 6, ink: matchingRuleInk(), allowUnequalWidth: view.viewportCols === undefined,
    busy: text => SPINNER.test(text) || CANCEL.test(text),
    continuation: line => line.text.startsWith('  │   '),
  });
  if (!proof.span) return proof;
  const { top, bottom } = proof.span.frame;
  const before = rows.slice(0, top);
  const after = rows.slice(bottom + 1);
  const boundary = Math.max(lastMatchingRow(before, TURN), lastMatchingRow(before, CLOSED));
  const busy = before.slice(boundary + 1).some(row => SPINNER.test(row)) || after.some(row => CANCEL.test(row) || QUEUE.test(row));
  if (after.some(newerWidget)) return { reason: 'competing-widget' as const, busy };
  const width = stringWidth(rows[top]!);
  const right = stringWidth(rows[top + 1]!.trimEnd()) - 1;
  const lower = rows[bottom]!;
  const inset = right === width - 2 && after.some(row => SEND.test(row)) && /\bGrok\b/u.test(lower) && boundary < 0;
  const square = rows[top]![2] === '┌';
  const margin = (view.viewportCols ?? width) - width;
  if (square !== (lower[2] === '└') ||
    (!inset && (right !== width - 1 || stringWidth(lower) !== width)) ||
    (margin !== 0 && margin !== 2 && (square || margin !== 1)) ||
    rows.slice(top + 1, bottom).some(row => !row.trimEnd().endsWith('│') || stringWidth(row.trimEnd()) !== right + 1)) {
    return { reason: 'frame' as const, busy };
  }
  if (view.cursorHidden || proof.span.cursor.x >= right) return { reason: 'cursor' as const, busy };
  return { ...proof, busy };
}

/** All right borders have already been checked at the same terminal column.
 * The scroll thumb ends at the bottom and leaves empty cells above it. */
function scrollTrack(rows: readonly string[]) {
  const track = rows.map(row => row.endsWith(' │') ? row.at(-3) : '?').join('');
  return /^ +[▁-█]█+$/u.test(track);
}

function grokFooter(rows: readonly string[]) {
  if (rows.length > 2 || (rows.length === 2 && rows[0] !== '' && !/^ {2}\S.* [█░]+ \d+%$/u.test(rows[0]!))) return false;
  const keys = rows.at(-1)!;
  return /^ {2}[\w+]+:\S+ {2}│ {2}[\w+]+:\S+/u.test(keys) || SEND.test(keys) ||
    /^ {2}Shift\+Tab:mode {2}│/u.test(keys) || /^ {2}.* \[(?:unified|stable)\]$/u.test(keys);
}

/** A growing editor can clip the last completed request just before its answer. */
export function closedGrokRequest(rows: readonly string[]): Set<string> {
  const start = lastMatchingRow(rows, TURN);
  const closed = lastMatchingRow(rows, CLOSED);
  if (start < 0 || closed <= start) return new Set();
  let end = start + 1;
  while (end < closed && /^ {7}\S/u.test(rows[end]!)) end++;
  return new Set([rows.slice(start, end).join('\n')]);
}

function beforePreview(rows: string[], previous: ReadonlySet<string>) {
  const start = lastMatchingRow(rows, TURN);
  // The previous request can already have an ellipsis. Blank rows can
  // separate it from the top rule once the answer has scrolled away.
  const last = lastMatchingRow(rows, /\S/u);
  if (start < 0 || last - start < 2 || !rows[last]?.endsWith(' …')) return rows;
  const preview = rows.slice(start, last + 1).join('\n').slice(0, -2);
  for (const request of previous) {
    if (request.startsWith(preview + '\n') || request.startsWith(preview + ' ')) return rows.slice(0, start);
  }
  return rows;
}

function readComposer(view: NudgeView, previous?: ReadonlySet<string> | null): 'unknown' | 'busy' | 'draft' | 'queue' | 'ready' |
  { pieces: string[]; width: number; above: boolean; full: boolean } {
  const { span, busy } = readGrokInput(view);
  if (!span) return busy ? 'busy' : 'unknown';
  const at = span.marker.row;
  const edge = span.frame.bottom;
  const transcript = view.rows.slice(0, at - 1);
  const after = view.rows.slice(edge + 1);
  const track = scrollTrack(view.rows.slice(at, edge));
  const before = !busy && previous?.size && track && grokFooter(after) && after.some(row => SEND.test(row))
    ? beforePreview(transcript, previous) : transcript;
  const busyEmpty = after.some(row => CANCEL.test(row));
  const busyTyped = after.some(row => QUEUE.test(row));
  const closed = lastMatchingRow(before, CLOSED);
  // Check for a centred welcome panel only where its indent would
  // otherwise count as an unfinished answer.
  const answer = !busy && closed < 0 ? before.findIndex(row => /^ {5}\S/u.test(row)) : -1;
  if (answer >= 0) {
    const frameWidth = stringWidth(view.rows[span.frame.top]!);
    if (!welcomePanel(view, before, answer, frameWidth)) return 'unknown';
    // The channel lines up with the right corner. The send keys can
    // replace it as the editor paints the draft, including an inset bar.
    const footer = after[1]?.trimEnd();
    if (span.trimmedContent || after[0]?.trim() !== '' || !footer || !onlyBlankRowsAfter(after, 1)) return 'unknown';
    const channel = /^ {2}.* \[(?:unified|stable)\]$/u.test(footer) && !/│|\bEnter:/iu.test(footer) &&
      stringWidth(footer) === frameWidth;
    if (!channel && !SEND.test(footer)) return 'unknown';
  }
  // Activity alongside a start-up tip is ambiguous. On an idle screen
  // the editor keeps focus even when typing folds the panel away.
  if (busy && closed < 0 && !before.some(row => TURN.test(row)) && before.some(row => TIP.test(row)) &&
    after.some(row => row.endsWith('[unified]'))) return 'unknown';
  // Only blank rows, two-column status messages and Grok's hints can follow the summary.
  if (!busy && closed >= 0 && before.slice(closed + 1).some(row =>
    row.trim() && !/^ {2}\S/u.test(row) && !TIP.test(row))) return 'unknown';
  const right = stringWidth(view.rows[at]!.trimEnd()) - 1;
  const pieces: string[] = [];
  for (let y = at; y < edge; y++) {
    const row = view.rows[y]!.trimEnd();
    // Only ordinary spaces can be padding inside the right bar.
    const body = row.slice(6, track ? -3 : -1).replace(/ +$/u, '');
    const column = view.cursor?.y === y ? view.cursor.x - 6 : undefined;
    pieces.push(y === edge - 1 ? cursorTail(body, column) : body);
  }
  const occupied = pieces.length !== 1 || pieces[0] !== '';
  const above = track || /^ {2}│ [↑▲] /u.test(view.rows[at]!) || /[↑▲]/u.test(view.rows[span.frame.top]!);
  if (above && view.expectedDraft === undefined) return 'draft';
  if (busy && occupied && view.whenBusy && view.expectedDraft === undefined) return 'draft';
  if (busyTyped && view.expectedDraft === undefined) return 'unknown';
  if (busy && (view.whenBusy === 'skip' || !(busyEmpty || busyTyped))) return 'busy';
  if (view.expectedDraft !== undefined) {
    if (span.cursor.y !== edge - 1 || span.cursor.x !== 6 + stringWidth(pieces.at(-1)!)) return 'draft';
    const width = right - 6 - (track ? 2 : 0);
    if (track && span.cursor.x >= right - 2) return 'draft';
    // Grok gives the caret its own row when the final part fills the editor.
    const caretRow = pieces.at(-1) === '' && stringWidth(pieces.at(-2) ?? '') === width - 1;
    if (!above && (matchesWrappedDraft(pieces, view.expectedDraft, width) ||
      matchesWrappedDraft(caretRow ? pieces.slice(0, -1) : pieces, view.expectedDraft, width - 1, width - 1, WORD_LAYOUT))) return 'ready';
    if (busy || span.trimmedContent || view.viewerEchoPending) return 'draft';
    const full = fullEditor(view, span.frame.top, edge, grokFooter);
    return { pieces: caretRow ? pieces.slice(0, -1) : pieces, width, above, full };
  }
  if (occupied) return busy ? 'busy' : 'draft';
  if (span.cursor.y !== at || span.cursor.x !== 6 || after.some(row => SEND.test(row))) return 'unknown';
  return busy || busyEmpty ? 'queue' : 'ready';
}

export function readiness(view: NudgeView): NudgeReadiness {
  const result = readComposer(view);
  return typeof result === 'object' ? 'draft' : result;
}

/** The prompt marker stays on the first visible row even after scrolling. */
export function matchBox(view: NudgeView, body: string, previous: ReadonlySet<string> | null) {
  const result = readComposer({ ...view, expectedDraft: body }, previous);
  if (typeof result !== 'object') return undefined;
  const { pieces, width, above, full } = result;
  const match = matchProseRows(pieces, body, width, above ? 'above' : full ? 'full' : undefined, width - 1, view.proseWrap);
  if (match === 'folded' && !previous) return 'partial';
  return match === true ? 'visible' : match;
}
