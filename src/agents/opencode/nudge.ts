import type { StyledLine } from '../../core/renderer.js';
import type { CursorPosition } from '../../core/types.js';
import { barFrame, composerTop } from '../barNudge.js';
import { columnOffset, stringWidth } from '../../core/stringWidth.js';
import { cursorTail, matchesWrappedDraft, onlyBlankRowsAfter } from '../nudgeReading.js';
import type { NudgeReadiness, NudgeView } from '../types.js';

const FOLDER = String.raw`(?:[A-Za-z]:[\\/]|[\\/~]|…|\.\.?[\\/])`;
const CONTROLS = String.raw`(shift\+tab agents|\d+(?:\.\d+)?[KMB]? \(\d+%\)(?: · \$\d{1,3}(?:,\d{3})*(?:\.\d+)?)?) {2}ctrl\+p commands`;
const FOOTER = new RegExp(String.raw`^${FOLDER}.*? {2,}${CONTROLS}$`, 'u');
const SIDEBAR_FOLDER = new RegExp(String.raw`^ {4}${FOLDER}`, 'u');
const BUSY_FOOTER = new RegExp(String.raw`^[⬝■]{8} esc interrupt {2,}${CONTROLS}$`, 'u');
const BUSY_TAB = /^ {3}.*[⠀-⣿] \S.* {2,}\+\s*$/u;
const WELCOME_VERSION = /^(?: {2}⊙ \d+ MCP(?: failed)? \/mcps)? {2,}\d+\.\d+\.\d+$/u;
const SUGGESTION = /^Ask anything… ".+"$/u;

/** Crop only the measured sidebar beside the frame. The version and any rows below the footer stay full width. */
function composerRows(rows: readonly string[], foot: number, end: number): readonly string[] {
  const footer = rows[foot + 1] ?? '';
  const boundary = columnOffset(footer, end);
  if (!footer.slice(0, boundary).endsWith('ctrl+p commands') || !SIDEBAR_FOLDER.test(footer.slice(boundary))) return rows;
  return rows.map((row, i) => {
    const boundary = columnOffset(row, end);
    return i <= foot + 1 && row.slice(boundary, boundary + 4).trim() === '' ? row.slice(0, boundary).trimEnd() : row;
  });
}

function idleFooter(rows: readonly string[], foot: number, indent: number): 'session' | 'welcome' | undefined {
  const footer = rows[foot + 1] ?? '';
  if (!footer.startsWith(' '.repeat(indent))) return undefined;
  const match = FOOTER.exec(footer.slice(indent).trimEnd());
  if (match === null) return undefined;
  if (onlyBlankRowsAfter(rows, foot + 1)) return 'session';
  const tail = rows.slice(foot + 2).filter(row => row.trim() !== '');
  if (match[1] === 'shift+tab agents' && tail.length === 1 && WELCOME_VERSION.test(tail[0]!.trimEnd())) return 'welcome';
}

function inInk(line: StyledLine | undefined, from: number, length: number, fg: string): boolean {
  if (!line) return false;
  for (let i = from; i < from + length; i++) {
    if (!line.spans.some(span => span.from <= i && i < span.to && span.fg === fg)) return false;
  }
  return true;
}

function isBusyFooter(row: string, indent: number): boolean {
  return row.startsWith(' '.repeat(indent)) && BUSY_FOOTER.test(row.slice(indent).trimEnd());
}

/** Both shortcuts use the theme's key and caption inks, including in Plan mode. */
function interruptInk(line: StyledLine | undefined, esc: number, end: number): boolean {
  const ctrl = end - 'ctrl+p commands'.length;
  const commands = end - 'commands'.length;
  const colourAt = (i: number) => line?.spans.find(span => span.from <= i && i < span.to)?.fg;
  const key = colourAt(ctrl);
  const caption = colourAt(commands);
  return !!key && !!caption && key !== caption &&
    inInk(line, ctrl, 6, key) && inInk(line, commands, 8, caption) &&
    inInk(line, esc, 3, key) && inInk(line, esc + 4, 9, caption);
}

export function idlePane(view: NudgeView): string | undefined {
  const bar = barFrame(view);
  if (!bar) return undefined;
  const main = composerRows(view.rows, bar.foot, bar.end);
  if (main === view.rows || idleFooter(main, bar.foot, bar.gutter.length - 1) !== 'session') return undefined;
  return JSON.stringify([main, view.cursor]);
}

/** Quiet covers cursor-only edits too. The eight progress cells animate while a turn runs. */
export function composerBlock(rows: readonly string[], cursor?: CursorPosition): string {
  const bar = barFrame({ rows });
  if (bar === null) return rows.join('\n');
  const main = composerRows(rows, bar.foot, bar.end);
  const top = composerTop(main, bar.foot, bar.gutter);
  const block = main.slice(top);
  const footer = main[bar.foot + 1] ?? '';
  if (isBusyFooter(footer, bar.gutter.length)) {
    block[bar.foot + 1 - top] = footer.replace(/[⬝■]{8}/u, '⬝'.repeat(8));
  }
  if (cursor) block.push(`${cursor.x},${cursor.y}`);
  return block.join('\n');
}

/** Keep spaces drawn in text ink, including at the right edge the viewport reader trims. */
function inputText(view: NudgeView, y: number, row: string, start: number, end: number): string {
  const physical = view.untrimmedRow?.(y) ?? view.styled?.[y];
  if (!physical) return row.slice(start);
  const limit = columnOffset(physical.text, end);
  const visible = physical.text.slice(start, limit).replace(/ +$/u, '');
  let last = start + visible.length;
  // ConPTY can extend the final glyph's ink through the padding on a full
  // repaint. The cursor still advances over actual trailing input spaces.
  if (visible && !SUGGESTION.test(visible)) {
    return cursorTail(visible, view.cursor?.y === y ? Math.min(view.cursor.x, end) - start : undefined);
  }
  for (const span of physical.spans) {
    if (span.from < limit && span.to > last && span.fg !== null && span.fg !== '#ffffff' &&
      !(visible && span.fg === '#808080')) {
      last = Math.min(limit, span.to);
    }
  }
  return physical.text.slice(start, last);
}

/** The menu paints the same background from the left inset through the padding after the description. */
function menuBackground(row: StyledLine | undefined, from: number, to: number): string | undefined {
  if (!row) return undefined;
  const fill = row.spans.find(span => span.from <= from && span.to > from)?.bg;
  if (!fill) return undefined;
  for (const span of row.spans) {
    if (span.to <= from) continue;
    if (span.from > from || span.bg !== fill || span.inverse) return undefined;
    if (span.to >= to) return fill;
    from = span.to;
  }
  return undefined;
}

/** The last row of the welcome logo stays above a fully visible command menu. */
function welcomeLogoFoot(row: StyledLine): boolean {
  return /^ +▀▀▀▀ █▀▀▀(?: ▀▀▀▀){6}$/u.test(row.text) && !row.spans.some(span => span.inverse) &&
    row.spans.some(span => span.from === row.text.length - 19 && span.to === row.text.length &&
      span.bold && span.fg === '#ffffff');
}

function commandMenuMatches(view: NudgeView, rows: readonly string[], editorTop: number, gutter: string, end: number): boolean {
  const lines = view.styled;
  const boundary = lines?.findIndex(welcomeLogoFoot) ?? -1;
  if (!lines || boundary < 0 || boundary >= editorTop) return false;
  let selected = false;
  for (let i = boundary + 1; i < editorTop; i++) {
    const row = rows[i]!;
    const line = lines[i]!;
    const ink = (view.untrimmedRow?.(i) ?? line).spans;
    if (ink.some(span => span.inverse)) return false;
    const highlighted = ink.some(span => span.bg === '#23344b' || span.fg === '#7699fe');
    if (!row.trim()) {
      if (highlighted) return false;
      continue;
    }
    if (!row.startsWith(gutter) || stringWidth(row) !== end) return false;
    const choice = /^ (\/\S+) {2,}\S.* +┃$/u.exec(row.slice(gutter.length));
    if (!choice) return false;
    const fill = menuBackground(line, gutter.length, row.length - 1);
    if (highlighted) {
      if (selected || choice[1] !== view.expectedDraft || fill !== '#23344b' ||
        !inInk(line, gutter.length - 1, 1, '#7699fe')) return false;
      selected = true;
    } else if (fill !== '#202020' || !inInk(line, gutter.length - 1, 1, '#484848')) return false;
  }
  return selected;
}

export function readiness(view: NudgeView, typedBox = false): NudgeReadiness {
  const bar = barFrame(view);
  if (bar === null) return 'unknown';
  const { foot, gutter, end } = bar;
  const rows = composerRows(view.rows, foot, end);
  const inset = gutter + '  ';
  const status = rows[foot - 1]!.trimEnd();
  if (!status.startsWith(inset) || status.length > end ||
    !/^(?:Build|Plan) · \S+(?: \S+)*$/u.test(status.slice(inset.length))) return 'unknown';
  const busy = isBusyFooter(rows[foot + 1] ?? '', gutter.length);
  let welcome = false;
  if (busy) {
    const line = view.styled?.[foot + 1];
    const esc = gutter.length + 9;
    if (rows[foot + 1]!.trimEnd().length !== end || !interruptInk(line, esc, end)) return 'unknown';
    if (!onlyBlankRowsAfter(rows, foot + 1)) return 'busy';
  } else {
    // The live tab spinner can veto a partially repainted idle footer.
    if (BUSY_TAB.test(rows[0] ?? '')) return 'busy';
    const footer = idleFooter(rows, foot, gutter.length - 1);
    if (!footer) return 'unknown';
    welcome = footer === 'welcome';
  }
  if (rows[foot]!.trimEnd().length !== end) return 'unknown';

  let top = composerTop(rows, foot, gutter);
  if (typedBox && (view.expectedDraft?.startsWith('/') || rows[top]!.trimEnd() !== gutter)) {
    while (top < foot - 4 && rows[top]!.trimEnd() !== gutter) top++;
    if (!welcome || !commandMenuMatches(view, rows, top, gutter, end)) return 'unknown';
  }
  if (foot - top < 4 || rows[top]!.trimEnd() !== gutter || rows[foot - 2]!.trimEnd() !== gutter) return 'unknown';
  const pieces: string[] = [];
  for (let i = top + 1; i < foot - 2; i++) {
    const row = rows[i]!.replace(/ +$/u, '');
    if (stringWidth(row) > end || (row !== gutter && !row.startsWith(inset))) return 'unknown';
    pieces.push(inputText(view, i, row, inset.length, end));
  }
  const occupied = busy && view.whenBusy === undefined ? 'busy' : 'draft';
  if (view.expectedDraft !== undefined) {
    if (busy && view.whenBusy === 'skip') return 'busy';
    const cursor = view.cursor;
    if (cursor && (cursor.y <= top || cursor.y >= foot - 2 || cursor.x < inset.length || cursor.x >= end)) return occupied;
    const width = end - inset.length - 2;
    if (typedBox && (busy || cursor?.y !== foot - 3 || cursor.x !== inset.length + stringWidth(pieces.at(-1)!))) return occupied;
    return matchesWrappedDraft(pieces, view.expectedDraft, width, width, typedBox ? 'paths' : 'cells-or-words') ? 'ready' : occupied;
  }
  if (pieces.length !== 1) return occupied;
  const text = pieces[0]!;
  if (welcome && SUGGESTION.test(text) && inInk(view.styled?.[top + 1], inset.length, text.length, '#808080')) return 'ready';
  if (welcome || text !== '' || view.cursor?.x !== inset.length || view.cursor.y !== top + 1) return occupied;
  return busy ? 'queue' : 'ready';
}

/** The editor can also wrap a path after a slash or hyphen, before the next part overflows. */
export function matchBox(view: NudgeView, expectedDraft: string): boolean | undefined {
  const bar = barFrame(view);
  if (!bar) return expectedDraft.startsWith('/') ? false : undefined;
  if (!expectedDraft.startsWith('/') && bar.foot - composerTop(view.rows, bar.foot, bar.gutter) <= 4) return undefined;
  return readiness({ ...view, expectedDraft }, true) === 'ready';
}
