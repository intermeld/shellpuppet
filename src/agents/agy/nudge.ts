import type { StyledLine } from '../../core/renderer.js';
import { stringWidth } from '../../core/stringWidth.js';
import { bodyStyles, lastMatchingRow, matchesTerminalWrap, matchesWrappedDraft } from '../nudgeReading.js';
import { matchingRuleInk, readFrameGeometry, readFramedInput } from '../structuralInput.js';
import type { NudgeReadiness, NudgeView } from '../types.js';

const PLACEHOLDER = 'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)';
const MARKER = /^>(?: |$)/u;
export const TASK_RULE = /^[─━]{10,}$/u;
const BUSY_CUE = /^(?:esc to cancel| {2}Press up to edit queued messages)\b/u;
const FRAME = { top: (row: string) => TASK_RULE.test(row), bottom: (row: string) => TASK_RULE.test(row), marker: MARKER };
const NEWER = /^>|^\s*[❯›]\s*1[. ]|^[●◆] \S/u;

export function queuedLine(view: NudgeView, line: string): boolean {
  const at = lastMatchingRow(view.rows, /^>/u);
  if (!TASK_RULE.test(view.rows[at - 1] ?? '')) return false;
  for (let i = at - 2; view.rows[i]?.startsWith('▸ '); i--) {
    if (view.rows[i] === '▸ ' + line + ' (alt+m to send immediately)') return true;
  }
  return false;
}

function placeholderInk(line: StyledLine): boolean {
  const body = bodyStyles(line);
  return body.length > 0 && body.every((style) => style.fg === 'p8');
}

function matchesWrap(view: NudgeView, composer: number, bottom: number, expected: string): boolean {
  const rows = view.rows.slice(composer, bottom);
  if (view.cursor?.y !== bottom - 1 || !rows[0]!.startsWith('> ')) return false;
  const width = stringWidth(view.rows[composer - 1]!);
  const last = rows.length - 1;
  const tail = rows[last]!;
  const cursor = view.cursor;
  const trailing = cursor.x - stringWidth(tail);
  if (trailing < 0 || cursor.x > width) return false;
  if (view.styled && matchesTerminalWrap(view.styled.slice(composer, bottom), expected, 2, cursor.x)) return true;
  if (!rows.slice(1, -1).every(row => row.startsWith('  '))) return false;
  if (trailing > 0) {
    const physical = view.untrimmedRow?.(cursor.y)?.text;
    // Plain views trim padding. The cursor bounds the spaces that belong to the draft.
    const toCursor = tail + ' '.repeat(trailing);
    if (view.untrimmedRow && (!physical?.startsWith(toCursor) || !/^ *$/u.test(physical.slice(tail.length)))) return false;
    rows[last] = toCursor;
  }
  if (!last) return rows[0] === '> ' + expected;
  if (!rows[last]!.startsWith('  ')) return false;
  const pieces = rows.map(row => row.slice(2));
  // A final separator after a full row moves the insertion point to the indent.
  if (pieces[last] === '') {
    return expected.endsWith(' ') && stringWidth(rows[last - 1]!) === width &&
      matchesWrappedDraft(pieces.slice(0, last), expected.slice(0, -1), width - 2);
  }
  return matchesWrappedDraft(pieces, expected, width - 2);
}

function busyRow(text: string): boolean {
  return BUSY_CUE.test(text) || /^[⠀-⣿] {2}\S/u.test(text);
}

export function busySincePrompt(rows: readonly string[]): boolean {
  return rows.slice(lastMatchingRow(rows, /^> \S/u) + 1).some(busyRow);
}

export function readAgyInput(view: NudgeView) {
  const proof = readFramedInput(view, { ...FRAME, markerWidth: 2, ink: matchingRuleInk(),
    busy: busyRow,
    continuation: line => line.text.startsWith('  ') || line.wrapped === true,
  });
  if (!proof.span) return proof;
  const { top, bottom } = proof.span.frame;
  const before = view.rows.slice(0, top);
  const after = view.rows.slice(bottom + 1);
  const busy = after.some(row => BUSY_CUE.test(row)) || busySincePrompt(before);
  if (view.cursorHidden) return { reason: 'cursor' as const, busy };
  if (after.some(row => NEWER.test(row))) return { reason: 'competing-widget' as const, busy };
  return { ...proof, busy };
}

export function composerSpan(rows: readonly string[]): [number, number] | undefined {
  const geometry = readFrameGeometry(rows, FRAME);
  if ('frame' in geometry && !rows.slice(geometry.frame.bottom + 1).some(row => NEWER.test(row))) {
    return [geometry.frame.first, geometry.frame.bottom - 1];
  }
}

export function readiness(view: NudgeView, { span, busy } = readAgyInput(view)): NudgeReadiness {
  if (!span) {
    if (busy && !view.cursor && /^> \S/u.test(view.rows[lastMatchingRow(view.rows, MARKER)] ?? '')) return 'draft';
    return busy ? 'busy' : 'unknown';
  }
  const composer = span.marker.row;
  const bottom = span.frame.bottom;
  const multiRowDraft = bottom > composer + 1;
  // Only a cursor-anchored, exact multi-row draft can prove a wrapped prompt glyph.
  if (!multiRowDraft && view.styled?.[composer]?.wrapped) return 'unknown';
  if (busy && view.whenBusy === 'skip') return 'busy';
  if (busy && !view.rows.slice(bottom + 1).some(row => BUSY_CUE.test(row))) return span.occupied ? 'draft' : 'busy';
  if (view.expectedDraft !== undefined) {
    return matchesWrap(view, composer, bottom, view.expectedDraft) ? 'ready' : 'draft';
  }
  if (multiRowDraft) return 'unknown';
  const line = view.rows[composer]!;
  if (line.trimEnd() !== '>' && !(line.slice(2) === PLACEHOLDER && view.styled?.[composer] && placeholderInk(view.styled[composer]))) {
    return busy && view.mailbox ? 'busy' : 'draft';
  }
  if (span.cursor.x !== 2) return 'unknown';
  return busy ? 'queue' : 'ready';
}

export function agyMailDraft(view: NudgeView, line: string) {
  const proof = readAgyInput(view);
  if (readiness({ ...view, expectedDraft: line, requireDraftEnd: true }, proof) === 'ready') {
    return proof.busy ? 'queue' : 'idle';
  }
}

export function ownsMailDraft(view: NudgeView, line: string): boolean {
  return view.mailbox === true && view.mailBodyUncontested === true && agyMailDraft(view, line) !== undefined;
}
