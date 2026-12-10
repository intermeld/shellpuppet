import { columnOffset, stringWidth } from '../../core/stringWidth.js';
import { barFrame, barIsBusy, composerTop } from '../barNudge.js';
import { cursorTail, matchesWrappedDraft, onlyBlankRowsAfter } from '../nudgeReading.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import { reading } from './reading.js';

const placeholders = ['Type your message... (type / for commands)', 'now say hello  (Tab to accept)'];
// ConPTY can retain isolated letters from the idle controls on this row.
const BUSY_CONTROLS = /^ {3}[˙·∙🛸 ]+(?:e +)?esc interrupt +(?:s +)?tab switch mode +ctrl\+p settings(?: +[ets])*$/u;
const USAGE = String.raw`\d+(?:\.\d+)?[KMGB]?/\d+(?:\.\d+)?[KMGB]?↓? \(\d+%\) · \$\d+(?:\.\d+)?`;
const INLINE_CONTROLS = new RegExp(String.raw`^ {3}${USAGE} +tab switch mode +ctrl\+p settings +@ attach file +\$ subagent +/ commands(?: +• MiMoCode \d+\.\d+\.\d+)?$`, 'u');
const WRAPPED_CONTROLS = new RegExp(String.raw`^ {3}${USAGE} +tab +ctrl\+p +@ attach +\$ +(?:c +)?/$`, 'u');
const WRAPPED_BUSY = new RegExp(String.raw`^ +[˙·∙🛸 ]+esc +${USAGE} +tab switch +ctrl\+p$`, 'u');
const COMPLETED_BUILD = /^ {5}▣ {2}Build · MiMo-[^·]+ · \d+(?:\.\d+)?[hms](?: \d+(?:\.\d+)?[ms]){0,2}(?: +⎘ copy)?(?: +[▄█▀])?$/u;

/** The narrow footer lays each shortcut out vertically in its own column. */
function wrappedControls(first: string, second: string, third: string): boolean {
  return WRAPPED_CONTROLS.test(first) && /^ +switch +settings +file +subagent +commands$/u.test(second) &&
    /^ +(?:e +)?mode(?: +[estc])*$/u.test(third) &&
    first.indexOf('tab') === second.indexOf('switch') && first.indexOf('tab') === third.indexOf('mode');
}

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
  const hint = view.rows[frame + 2] ?? '';
  const busyControls = BUSY_CONTROLS.test(footer);
  if (!status.startsWith(`${prefix}  Build · MiMo-`) &&
    !(busyControls && status.startsWith(`${prefix}  Plan · MiMo-`))) return 'unknown';
  const wrapped = wrappedControls(footer, hint, view.rows[frame + 3] ?? '');
  if (WRAPPED_BUSY.test(footer) && /^ +interrupt +mode +settings$/u.test(hint)) {
    // A turn starting after Enter confirms delivery only once the pasted line is gone.
    const empty = composerTop(view.rows, frame, prefix) === frame - 4 && view.rows[frame - 3] === prefix &&
      view.cursor?.x === prefix.length + 2 && view.cursor.y === frame - 3;
    return empty ? 'busy' : 'unknown';
  }
  if (!wrapped && !/tab switch mode/u.test(footer)) return 'unknown';
  let last = frame + 1;
  if (wrapped) last += 2;
  else if (/^\s+e\s+s\s+settings\s+s\s*$/u.test(hint)) last++;
  if (!onlyBlankRowsAfter(view.rows, last)) return 'unknown';
  const top = composerTop(view.rows, frame, prefix);
  const start = prefix.length + 2;
  const inset = prefix + '  ';
  const crop = (row: string) => row.slice(0, columnOffset(row, bodyLimit)).trimEnd();
  if (frame - top < 4 || crop(view.rows[top]!) !== prefix || crop(view.rows[frame - 2]!) !== prefix) return 'unknown';

  const metered = wrapped || INLINE_CONTROLS.test(footer);
  if (metered) {
    // Only the transcript pane can establish that its last turn finished.
    let previous = top - 1;
    while (previous >= 0 && /^[ ▄█▀]*$/u.test(crop(view.rows[previous]!))) previous--;
    if (previous < 0 || !COMPLETED_BUILD.test(crop(view.rows[previous]!))) return 'unknown';
  }
  const sidebar = metered && /^ +• MiMoCode \d+\.\d+\.\d+$/u.test(footer.slice(columnOffset(footer, bodyLimit)));

  const pieces: string[] = [];
  for (let y = top + 1; y < frame - 2; y++) {
    const painted = view.rows[y]!;
    const boundary = columnOffset(painted, bodyLimit);
    const outside = painted.slice(boundary);
    if (outside.trim() && !/^ *[✦✧✶] *$/u.test(outside) && !(sidebar && /^ {4}/u.test(outside))) return 'unknown';
    const row = painted.slice(0, boundary).trimEnd();
    if (row !== prefix && !row.startsWith(inset)) return 'unknown';
    const body = row.slice(start);
    if (metered && !body && view.untrimmedRow?.(y)?.spans.some(span =>
      span.to > start && span.from < bodyLimit && span.fg === '#eeeeee')) return 'draft';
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
    if (metered && (!draftAtEnd || view.cursorHidden)) return 'draft';
    const width = bodyLimit - start;
    const exact = matchesWrappedDraft(pieces, view.expectedDraft, width) ||
      matchesWrappedDraft(pieces, view.expectedDraft, width - 2);
    return !busy && exact ? 'ready' : 'draft';
  }
  const body = pieces[0]!;
  const spans = view.styled?.[top + 1]?.spans.filter(span => span.to > start && span.from < start + body.length);
  if (metered && (!cursor || cursor.x !== start || cursor.y !== top + 1 || view.cursorHidden)) return 'draft';
  const gutterInk = view.styled?.[top + 1]?.spans.find(span => span.from <= prefix.length - 1 && span.to >= prefix.length)?.fg;
  const suggestion = metered && (gutterInk === '#fb8147' || gutterInk === '#ff8040' || gutterInk === '#808080');
  const placeholder = (placeholders.includes(body) || suggestion) && spans?.length &&
    spans[0]!.from <= start && spans.at(-1)!.to >= start + body.length &&
    spans.every((span, i) => span.fg === '#808080' && (!i || spans[i - 1]!.to === span.from));
  if (pieces.length !== 1 || (body !== '' && !placeholder)) return 'draft';
  return busy ? 'busy' : 'ready';
}
