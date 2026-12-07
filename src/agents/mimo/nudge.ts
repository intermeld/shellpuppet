import { columnOffset, stringWidth } from '../../core/stringWidth.js';
import { barFrame, barIsBusy, composerTop } from '../barNudge.js';
import { cursorTail, matchesWrappedDraft, onlyBlankRowsAfter } from '../nudgeReading.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import { reading } from './reading.js';

const placeholders = ['Type your message... (type / for commands)', 'now say hello  (Tab to accept)'];
// ConPTY can retain isolated letters from the idle controls on this row.
const BUSY_CONTROLS = /^ {3}[˙·∙🛸 ]+(?:e +)?esc interrupt +(?:s +)?tab switch mode +ctrl\+p settings(?: +[ets])*$/u;

export function composerBlock(rows: readonly string[]): string {
  const bar = barFrame({ rows });
  if (!bar) return rows.join('\n');
  return rows.slice(bar.foot - 4).map(row => BUSY_CONTROLS.test(row)
    ? row.slice(row.indexOf('esc interrupt')) : row).join('\n');
}

export function queuedLine(view: NudgeView, line: string): boolean {
  const bar = barFrame(view);
  if (!bar) return false;
  const content = (row: string) => row.replace(/\s+█?$/u, '');
  return view.rows.slice(0, bar.foot - 4).some((row, i) =>
    content(row) === bar.gutter + '  ' + line && content(view.rows[i + 1] ?? '') === bar.gutter + '   QUEUED');
}

/** Read the inset input rows between the two empty gutter rows. */
export function readiness(view: NudgeView): NudgeReadiness {
  const bar = barFrame(view);
  if (bar === null) return 'unknown';
  const { foot: frame, gutter: prefix, end: bodyLimit } = bar;
  const status = view.rows[frame - 1]!;
  const footer = view.rows[frame + 1] ?? '';
  const busyControls = BUSY_CONTROLS.test(footer);
  if (!status.startsWith(`${prefix}  Build · MiMo-`) &&
    !(busyControls && status.startsWith(`${prefix}  Plan · MiMo-`))) return 'unknown';
  if (!/tab switch mode/u.test(footer)) return 'unknown';
  const hint = view.rows[frame + 2] ?? '';
  const last = /^\s+e\s+s\s+settings\s+s\s*$/u.test(hint) ? frame + 2 : frame + 1;
  if (!onlyBlankRowsAfter(view.rows, last)) return 'unknown';
  const top = composerTop(view.rows, frame, prefix);
  const start = prefix.length + 2;
  const inset = prefix + '  ';
  const crop = (row: string) => row.slice(0, columnOffset(row, bodyLimit)).trimEnd();
  if (frame - top < 4 || crop(view.rows[top]!) !== prefix || crop(view.rows[frame - 2]!) !== prefix) return 'unknown';

  const pieces: string[] = [];
  for (let y = top + 1; y < frame - 2; y++) {
    const painted = view.rows[y]!;
    const boundary = columnOffset(painted, bodyLimit);
    const outside = painted.slice(boundary);
    if (outside.trim() && !/^ *[✦✧✶] *$/u.test(outside)) return 'unknown';
    const row = painted.slice(0, boundary).trimEnd();
    if (row !== prefix && !row.startsWith(inset)) return 'unknown';
    const body = row.slice(start);
    pieces.push(cursorTail(body, view.cursor?.y === y ? view.cursor.x - start : undefined));
  }
  const cursor = view.cursor;
  const lastBodyRow = frame - 3;
  const draftAtEnd = cursor?.y === lastBodyRow &&
    cursor.x === start + stringWidth(pieces[pieces.length - 1] ?? '');
  if (view.requireDraftEnd && !draftAtEnd) return 'draft';
  if (busyControls) {
    if (!cursor || cursor.y !== lastBodyRow || view.whenBusy === 'skip' ||
      crop(view.rows[top]!) !== prefix || crop(view.rows[frame - 2]!) !== prefix) return 'busy';
    if (view.expectedDraft !== undefined) {
      const width = bodyLimit - start;
      const exact = matchesWrappedDraft(pieces, view.expectedDraft, width) ||
        matchesWrappedDraft(pieces, view.expectedDraft, width - 2);
      return exact && draftAtEnd ? 'ready' : 'busy';
    }
    if (top === frame - 4 && pieces[0] === '' && cursor.x === start) return 'queue';
    return view.whenBusy === undefined ? 'busy' : 'draft';
  }
  if (footer.includes('esc interrupt')) return 'busy';
  const busy = barIsBusy(view, reading);
  if (busy && view.whenBusy === undefined) return 'busy';
  if (view.expectedDraft !== undefined) {
    const width = bodyLimit - start;
    const exact = matchesWrappedDraft(pieces, view.expectedDraft, width) ||
      matchesWrappedDraft(pieces, view.expectedDraft, width - 2);
    return !busy && exact ? 'ready' : 'draft';
  }
  const body = pieces[0]!;
  const spans = view.styled?.[top + 1]?.spans.filter(span => span.to > start && span.from < start + body.length);
  const placeholder = placeholders.includes(body) && spans?.length && spans.every(span => span.fg === '#808080');
  if (pieces.length !== 1 || (body !== '' && !placeholder)) return 'draft';
  return busy ? 'busy' : 'ready';
}
