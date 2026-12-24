import { columnOffset, stringWidth } from '../../core/stringWidth.js';
import { barFrame, barHintInk, barObservation, readBarEditor, readBarInput } from '../barNudge.js';
import { matchesWrappedDraft, onlyBlankRowsAfter } from '../nudgeReading.js';
import { interruptVisible } from './reading.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import type { StyledLine } from '../../core/renderer.js';

const WELCOME = 'Type your message... (type / for commands)';
// ConPTY can retain isolated letters from the idle controls on this row.
const BUSY_CONTROLS = /^ {3}[˙·∙🛸 ]+(?:e +)?esc interrupt +(?:s +)?tab switch mode +ctrl\+p settings(?: +[ets])*$/u;
const USAGE = String.raw`\d+(?:\.\d+)?[KMGB]?/\d+(?:\.\d+)?[KMGB]?↓? \(\d+%\) · \$\d+(?:\.\d+)?`;
const WRAPPED_BUSY = new RegExp(String.raw`^ +[˙·∙🛸 ]+esc +${USAGE} +tab switch +ctrl\+p$`, 'u');

function controlInk(row: string, line: StyledLine | undefined): boolean {
  if (!BUSY_CONTROLS.test(row) || !line) return false;
  const esc = row.indexOf('esc interrupt');
  const colour = (at: number) => line.spans.find(span => span.from <= at && at < span.to)?.fg;
  const key = colour(esc);
  const caption = colour(esc + 4);
  return !!key && !!caption && key !== caption &&
    [0, 1, 2].every(offset => colour(esc + offset) === key) &&
    Array.from({ length: 9 }, (_, offset) => colour(esc + 4 + offset) === caption).every(Boolean);
}

export function composerBlock(rows: readonly string[]): string {
  const bar = barFrame({ rows }, 'mimo');
  if (!bar) return rows.join('\n');
  return rows.slice(bar.foot - 4).map(row => BUSY_CONTROLS.test(row)
    ? row.slice(row.indexOf('esc interrupt')) : row).join('\n');
}

export function queuedLine(view: NudgeView, line: string): boolean {
  const bar = barFrame(view, 'mimo');
  if (!bar) return false;
  const content = (row: string) => row.replace(/\s+█?$/u, '');
  return view.rows.slice(0, bar.foot - 4).some((row, i) =>
    content(row) === bar.gutter + '  ' + line && content(view.rows[i + 1] ?? '') === bar.gutter + '   QUEUED');
}

export function inputProof(view: NudgeView) {
  return readBarInput(view, 'mimo');
}

/** The welcome screen animates outside the inset editor even while it is idle. */
export function idlePane(view: NudgeView): string | undefined {
  const { span, busy } = inputProof(view);
  if (!span || busy || span.marker.column <= 5) return undefined;
  const { from, to } = span.editable[0]!;
  const rows = view.rows.slice(span.frame.top, span.frame.bottom + 2).map(row =>
    row.slice(columnOffset(row, from - 3), columnOffset(row, to)).trimEnd());
  return JSON.stringify([rows, span.cursor]);
}

/** MiMo can put the caret on the blank immediately before a grey follow-up.
 * Omit the caret check when only deciding whether the ink proves a draft. */
function idleHint(row: StyledLine | undefined, start: number, body: string, before?: boolean): boolean {
  if (!row || !body) return false;
  const shortcut = /\S {2}\(Tab to accept\)$/u.exec(body);
  // The shortcut and suggestion share the editor's grey ink even when the
  // gutter loses its colour. A short hint can lack the shortcut altogether.
  const gutter = row.spans.find(span => span.from <= start - 3 && span.to > start - 3)?.fg;
  if (before !== undefined && !shortcut && body !== WELCOME &&
      gutter !== '#fb8147' && gutter !== '#ff8040' && gutter !== '#808080') return false;
  if (before && (!shortcut || row.text[start - 1] !== ' ')) return false;
  const gap = shortcut ? start + shortcut.index + 1 : -1;
  let index = 0;
  for (let at = start; at < start + body.length; at++) {
    if (at === gap || at === gap + 1) continue;
    while (index < row.spans.length && row.spans[index]!.to <= at) index++;
    const span = row.spans[index];
    if (!span || span.from > at || span.fg !== '#808080') return false;
  }
  return true;
}

/** Read the inset input rows between the two empty gutter rows. */
export function readiness(view: NudgeView): NudgeReadiness {
  const editor = readBarEditor(view, 'mimo');
  if ('reason' in editor) return 'unknown';
  const { cursor, editable, foot: frame, busy, pieces, offsets } = editor;
  const { from: start, to: bodyLimit, row: first } = editable[0]!;
  const crop = (row: string) => row.slice(0, columnOffset(row, bodyLimit)).trimEnd();
  const footer = crop(view.rows[frame + 1] ?? '');
  const hint = crop(view.rows[frame + 2] ?? '');
  if (footer.endsWith('ctrl+p commands')) return 'unknown';
  if (!cursor) {
    if (!barObservation(view)) return 'unknown';
    if (busy || interruptVisible([view.rows[0]!])) return 'busy';
    // Without focus the shortcuts and their continuation must identify the last editor.
    const last = frame + (/^\s+e\s+s\s+settings\s+s\s*$/u.test(hint) ? 2 : 1);
    if (!/tab \S+ mode *ctrl\+p/u.test(footer) || !onlyBlankRowsAfter(view.rows, last)) return 'unknown';
  }
  if (WRAPPED_BUSY.test(footer) && /^ +interrupt +mode +settings$/u.test(hint)) {
    // A turn starting after Enter confirms delivery only once the pasted line is gone.
    const empty = editable.length === 1 && !editor.occupied && cursor?.x === start;
    return empty ? 'busy' : 'unknown';
  }
  // A submission check needs the running state even if the editor could take a queued message.
  if (busy && (view.exactEmpty || view.whenBusy === 'skip' || !controlInk(footer, view.styled?.[frame + 1]))) return 'busy';
  const draftAtEnd = cursor?.y === frame - 3 && cursor.x === start + stringWidth(pieces.at(-1)!);
  const expected = view.expectedDraft;
  if ((view.requireDraftEnd || (cursor && expected !== undefined)) && !draftAtEnd) return 'draft';
  if (expected !== undefined) {
    const width = bodyLimit - start;
    const matches = (size: number) => matchesWrappedDraft(pieces, expected, size, size, 'painted-words');
    if (!pieces.some((piece, i) => barHintInk(view, first + i, offsets[i]!, piece.length)) &&
        (matches(width) || matches(width - 2))) return 'ready';
    return busy ? 'busy' : 'draft';
  }
  const body = pieces[0]!;
  if (pieces.length === 1 && body === '' && cursor?.x === start) return busy ? 'queue' : 'ready';
  // A blank box or a suggestion can hold mail without proving a personal draft.
  if (view.proveDraft && (pieces.every(piece => piece === '') ||
      (pieces.length === 1 && idleHint(view.styled?.[first], offsets[0]!, body)))) return 'unknown';
  if (view.reminderDisplacement && busy &&
    pieces.every((piece, i) => !piece || idleHint(view.styled?.[first + i], offsets[i]!, piece))) return 'busy';
  if (busy) return view.whenBusy === undefined ? 'busy' : 'draft';
  if (pieces.length !== 1 || (cursor && cursor.x !== start && cursor.x !== start - 1)) return 'draft';
  return idleHint(view.styled?.[first], offsets[0]!, body, !!cursor && cursor.x < start) ? 'ready' : 'draft';
}
