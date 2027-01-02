import type { StyledLine } from '../../core/renderer.js';
import type { CursorPosition } from '../../core/types.js';
import { barFrame, barHintInk, barObservation, composerTop, matchBarBox, readBarEditor, readBarInput } from '../barNudge.js';
import { isSlashDraft } from '../input.js';
import { columnOffset, stringWidth } from '../../core/stringWidth.js';
import { matchesWrappedDraft } from '../nudgeReading.js';
import type { NudgeReadiness, NudgeView } from '../types.js';

const BUSY_FOOTER = /^[⬝■]{8} esc interrupt\b/u;
const BUSY_TAB = /^ {3}.*[⠀-⣿] \S.* {2,}\+\s*$/u;
const SUGGESTION = /^Ask anything… ".+"$/u;

/** Crop a panel only where the closing edge establishes the editor column. */
function composerRows(rows: readonly string[], foot: number, end: number): readonly string[] {
  return rows.map((row, i) => {
    const boundary = columnOffset(row, end);
    return i <= foot + 1 && row.slice(boundary).match(/^ {4,}\S/u) ? row.slice(0, boundary).trimEnd() : row;
  });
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
  const bar = readBarInput(view);
  if (!bar.span || bar.busy || bar.foot === undefined || bar.end === undefined) return undefined;
  const main = composerRows(view.rows, bar.foot, bar.end);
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

export function readiness(view: NudgeView, typedBox = false): NudgeReadiness {
  const bar = readBarEditor(view);
  if ('reason' in bar || (!bar.cursor && (typedBox || !barObservation(view)))) {
    return BUSY_TAB.test(view.rows[0] ?? '') ? 'busy' : 'unknown';
  }
  const { foot, gutter, end, pieces, cursor } = bar;
  const rows = composerRows(view.rows, foot, end);
  const inset = gutter + '  ';
  const busy = bar.busy;
  const footer = rows[foot + 1] ?? '';
  if (!cursor) {
    if (busy) return 'busy';
    const tail = rows.slice(foot + 2).filter(row => row.trim());
    if (!footer.trimEnd().endsWith('ctrl+p commands') ||
        (tail.length && (tail.length !== 1 || !/ {2,}\d+\.\d+\.\d+ *$/u.test(tail[0]!)))) return 'unknown';
  }
  const verifiedBusy = isBusyFooter(footer, gutter.length) && footer.trimEnd().length === end &&
    interruptInk(view.styled?.[foot + 1], gutter.length + 9, end);
  if (BUSY_TAB.test(rows[0] ?? '') && !/\besc interrupt\b/u.test(footer)) return 'busy';
  if (/^ *[⬝■]{4,}/u.test(footer) && !isBusyFooter(footer, gutter.length)) return 'busy';
  if (busy && !verifiedBusy) return 'busy';
  if (!busy) {
    if (BUSY_TAB.test(rows[0] ?? '') || /^[⬝■]{4,}/u.test(rows[foot + 1] ?? '')) return 'busy';
  }
  if (rows[foot]!.trimEnd().length !== end) return 'unknown';

  const top = bar.top;
  if (foot - top < 4 || rows[top]!.trimEnd() !== gutter || rows[foot - 2]!.trimEnd() !== gutter) return 'unknown';
  for (let i = top + 1; i < foot - 2; i++) {
    const row = rows[i]!.replace(/ +$/u, '');
    if (stringWidth(row) > end || (row !== gutter && !row.startsWith(inset))) return 'unknown';
  }
  const occupied = busy && view.whenBusy === undefined ? 'busy' : 'draft';
  if (view.expectedDraft !== undefined) {
    if (pieces.some((piece, offset) => barHintInk(view, top + 1 + offset, inset.length, piece.length))) return occupied;
    if (busy && view.whenBusy === 'skip') return 'busy';
    if (cursor && (cursor.y <= top || cursor.y >= foot - 2 || cursor.x < inset.length || cursor.x >= end)) return occupied;
    // A verified running turn can queue a complete visible wrap. Keep the
    // final caret and every measured break, even for a direct write.
    if (typedBox && bar.trimmedContent) return occupied;
    if ((typedBox || view.requireDraftEnd || view.mailbox || view.whenBusy !== undefined) &&
        (!cursor || cursor.y !== foot - 3 || cursor.x !== inset.length + stringWidth(pieces.at(-1)!))) return occupied;
    const width = end - inset.length - 2;
    const layout = typedBox ? 'paths' : 'painted-words';
    return matchesWrappedDraft(pieces, view.expectedDraft, width, width, layout, view.proseWrap) ? 'ready' : occupied;
  }
  // A blank bar can hold mail without proving a personal draft.
  if (view.proveDraft && pieces.every(piece => piece === '')) return 'unknown';
  if (pieces.length !== 1) return occupied;
  const text = pieces[0]!;
  if (SUGGESTION.test(text) && inInk(view.styled?.[top + 1], inset.length, text.length, '#808080')) {
    return busy ? 'busy' : 'ready';
  }
  if (text !== '' || view.cursor?.x !== inset.length || view.cursor.y !== top + 1) return occupied;
  return busy ? 'queue' : 'ready';
}

/** The editor can also wrap a path after a slash or hyphen, before the next part overflows. */
export function matchBox(view: NudgeView, expectedDraft: string, previous: ReadonlySet<string> | null = null) {
  if (isSlashDraft(expectedDraft)) return undefined;
  const paste = matchBarBox(view, expectedDraft, previous, 'opencode');
  if (paste !== undefined) return paste;
  const bar = barFrame(view);
  if (!bar || bar.foot - composerTop(view.rows, bar.foot, bar.gutter) <= 4) return undefined;
  return readiness({ ...view, expectedDraft }, true) === 'ready';
}
