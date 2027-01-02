import type { CompiledSignature } from '../core/reasoning.js';
import type { StyledLine } from '../core/renderer.js';
import { columnOffset, stringWidth } from '../core/stringWidth.js';
import { barFrame, barHistoryLine, barHistoryText } from './barFrame.js';
import { linePaste, matchesLinePaste } from './input.js';
import { fullEditor, matchProseRows } from './nudgeReading.js';
import { idleHint as mimoHint, interruptVisible, withoutWelcomeArt, UNTIMED_REPLY, wrappedWelcome } from './mimo/reading.js';
import { newBarControls } from './opencode/prompts.js';
import type { InputProof } from './structuralInput.js';
import { laterCompletedReply, laterWidget } from './structuralInput.js';
import type { NudgeView } from './types.js';

export { barFrame };

/** First gutter row of the uninterrupted input block above the status. */
export function composerTop(rows: readonly string[], foot: number, gutter: string): number {
  let top = foot - 2;
  while (top > 0 && rows[top - 1]!.startsWith(gutter)) top--;
  return top;
}

export interface BarInputProof extends InputProof {
  foot?: number;
  gutter?: string;
  end?: number;
}

/** Full-width repaints can mark every row as wrapped, with different padding. */
function barLayout(view: NudgeView, agent: string, mode?: 'command') {
  const bar = barFrame(view, agent);
  const failed = (reason: NonNullable<InputProof['reason']>) => ({ reason, busy: false });
  if (!bar) return failed('frame');
  const { foot, gutter, end } = bar;
  // MiMo paints the welcome screen beside the editor. Measure each row
  // from the closing edge's column, even when the margin has wide glyphs.
  const left = agent === 'mimo' ? gutter.length - 1 : 0;
  // Only the measured MiMo start box has eight cells on both sides.
  // Without the viewport width, keep the ordinary closing edge checks.
  const narrowWelcome = agent === 'mimo' && left === 8 && view.viewportCols === end + 8;
  if (narrowWelcome ? end - left < 30 : end < 40 || end - left < 38) return failed('frame');
  const prefix = gutter.slice(left);
  const inset = prefix + '  ';
  const main = (row: number) => {
    const text = view.rows[row]!;
    return text.slice(left ? columnOffset(text, left) : 0, columnOffset(text, end)).trimEnd();
  };
  // A slash list sits immediately above a single-line editor and shares
  // its gutter. Only the command reader separately verifies that list.
  let top = mode === 'command' ? foot - 4 : foot - 2;
  const before = view.barBefore;
  const knownEdge = before?.end === end && before.gutter === gutter;
  if (mode !== 'command') {
    while (top > 0 && main(top - 1).startsWith(prefix)) top--;
    // Split only after the whole turn that touched the empty editor.
    // Matching its last row alone can cut a draft at an interior blank.
    if (knownEdge && before.touching?.every((text, i) =>
      text === barHistoryText(view.rows[top + i] ?? '', end))) top += before.touching.length;
  }
  // Only MiMo's inset welcome editor has stars right up against its edge.
  const outside = (row: number) => left > 2 ? '' : view.rows[row]!.slice(columnOffset(view.rows[row]!, end));
  if (foot - top < 4 || main(top) !== prefix || main(foot - 2) !== prefix ||
      !main(foot - 1).startsWith(inset) || !/\S+ · \S/u.test(main(foot - 1))) return failed('frame');
  if ([top, top + 1, foot - 2, foot - 1, foot].some(row => {
    const at = columnOffset(view.rows[row]!, gutter.length - 1);
    return view.styled?.[row]?.spans.some(span => span.from <= at && span.to > at &&
      (span.fg === '#0a0a0a' || span.fg === '#fb7185'));
  })) return failed('ink');
  // A sidebar can paint one row at a time. The same edge measured before
  // typing also establishes the boundary, even on its first paint.
  const gap = outside(top).search(/\S/u);
  const paneGap = knownEdge ? 4 : gap >= 4 && outside(foot - 2).search(/\S/u) === gap ? gap : Infinity;
  const divider = [top, foot - 2, foot - 1, foot].some(row => outside(row).startsWith('█'));
  const editable = [];
  let decorated = false;
  for (let row = top; row <= foot; row++) {
    const right = outside(row);
    const input = row > top && row < foot - 2;
    const besideDivider = divider && right.startsWith('█') && (!input || agent !== 'mimo');
    if (right.trim() && !besideDivider && right.search(/\S/u) < (input ? paneGap : 4)) {
      const at = view.rows[row]!.length - right.length + right.search(/\S/u);
      // MiMo can leave a star in its own ink beyond the conversation edge.
      // Its input is still readable, but this cannot establish focus.
      if (agent !== 'mimo' || !input || !/^ *[✦✧✶] *$/u.test(right) ||
          !view.styled?.[row]?.spans.some(span => span.from <= at && at < span.to && span.fg === '#ccbd92')) {
        return failed('frame');
      }
      decorated = true;
    }
    if (!input) continue;
    const text = main(row);
    if (text !== prefix && !text.startsWith(inset)) return failed('continuation');
    editable.push({ row, from: left + inset.length, to: end });
  }
  const tail = view.rows.slice(foot + 1).map(row => row.slice(0, columnOffset(row, end)));
  if (laterWidget(tail, -1) || laterCompletedReply(tail, -1) ||
    tail.some(row => /^ *┃(?:\s*$| {2}\S)/u.test(row) || /^ *╹▀{8,}/u.test(row) ||
    (agent === 'mimo' && UNTIMED_REPLY.test(row)))) return failed('competing-widget');
  return { ...bar, top, editable, tail, main, prefix, decorated };
}

/** A captured viewport can establish the editor contents without a terminal cursor. */
export function readBarEditor(view: NudgeView, agent = 'opencode', mode?: 'command') {
  const layout = barLayout(view, agent, mode);
  if ('reason' in layout) return layout;
  const { top, foot, gutter, end, editable, tail, main } = layout;
  const footer = tail[0] ?? '';
  const busy = agent === 'mimo' ? interruptVisible(tail) : tail.some(row => /\besc (?:to )?interrupt\b/u.test(row)) ||
    (/\besc\b/u.test(footer) && /\binterrupt\b/u.test(tail[1] ?? '')) ||
    /^ {3,}[⠀-⣿] /u.test(main(0));
  const trimmedContent = editable.some(({ row }) => {
    const physical = view.untrimmedRow?.(row)?.text;
    return physical !== undefined && /[^ ]/u.test(physical.slice(view.rows[row]!.length, columnOffset(physical, end)));
  });
  const offsets = editable.map(({ row, from }) => columnOffset(view.rows[row]!, from - 3) + 3);
  const pieces = editable.map(({ row }, i) => barInputText(view, row, offsets[i]!, end));
  const cursor = view.cursor;
  const focused = cursor && !view.cursorHidden && !layout.decorated && cursor.y > top && cursor.y < foot - 2 &&
    cursor.x >= gutter.length && cursor.x < end;
  // MiMo paints the field to its edge in text ink. At the start, only an
  // empty row or a proved grey suggestion can have padding. After a direct
  // edit over that suggestion, preserve every cell up to the final caret.
  let suggestion: string | undefined;
  if (agent === 'mimo' && focused && !trimmedContent && cursor) {
    const first = editable[0]!;
    const column = cursor.x - first.from;
    const welcomeStart = first.from > 5 && cursor.y === first.row;
    if (welcomeStart && column === 0 && wrappedWelcome(pieces) &&
        pieces.every((piece, i) => mimoHint(view.styled?.[first.row + i], offsets[i]!, piece))) {
      suggestion = pieces.join('\n');
    } else if (pieces.length === 1 && (column === 0 || column === -1)) {
      const text = pieces[0]!.replace(/ +$/u, '');
      if (mimoHint(view.styled?.[cursor.y], offsets[0]!, text, column < 0)) suggestion = text;
      if (suggestion || (!text && column === 0)) pieces[0] = text;
    } else if (view.expectedDraft && view.suggestionBeforePaste && !busy) {
      // A direct edit can leave the second hint row painted with spaces.
      // A one-row suggestion cannot account for a second editable row.
      if (welcomeStart && pieces.length === 2 && /^ *$/u.test(pieces[1]!) &&
          wrappedWelcome(view.suggestionBeforePaste.split('\n'))) pieces.pop();
      if (cursor.y === first.row + pieces.length - 1) {
        const last = pieces.at(-1)!;
        const at = columnOffset(last, column);
        if (/^ +$/u.test(last.slice(at))) pieces[pieces.length - 1] = last.slice(0, at);
      }
    }
  }
  const occupied = trimmedContent || pieces.some(piece => piece !== '') ||
    editable.some(cell => main(cell.row) !== layout.prefix);
  return { top, foot, gutter, end, editable, busy, occupied, trimmedContent, offsets, pieces, suggestion,
    cursor: focused ? cursor : undefined };
}

/** Reading a recorded line never grants focus for mail, a schedule or a submit. */
export function barObservation(view: NudgeView): boolean {
  return !view.cursor && !view.cursorHidden && !view.mailbox && view.whenBusy === undefined &&
    !view.queueDraft && !view.requireDraftEnd && !view.exactEmpty && !view.proveDraft &&
    view.suggestionBeforePaste === undefined;
}

export function readBarInput(view: NudgeView, agent = 'opencode'): BarInputProof {
  const editor = readBarEditor(view, agent);
  if ('reason' in editor) return editor;
  const { top, foot, gutter, end, editable, cursor, busy, trimmedContent, occupied } = editor;
  if (!cursor) return { reason: 'cursor', busy: false };
  return { busy, foot, gutter, end, span: {
    frame: { top, bottom: foot }, marker: { row: top + 1, column: editable[0]!.from },
    editable, cursor, trimmedContent, occupied,
  } };
}

/** Restore text ink beyond the caret, including typed spaces lost by the viewport trim. */
export function barInputText(view: NudgeView, y: number, start: number, end: number): string {
  const physical = view.untrimmedRow?.(y) ?? view.styled?.[y];
  const row = physical?.text ?? view.rows[y] ?? '';
  const limit = columnOffset(row, end);
  let last = start + row.slice(start, limit).replace(/ +$/u, '').length;
  for (const span of physical?.spans ?? []) {
    if (span.from < limit && span.to > last && span.fg !== null && span.fg !== '#ffffff' &&
        span.fg !== '#808080') last = Math.min(limit, span.to);
  }
  return row.slice(start, last);
}

/** Grey text is a suggestion, even if its letters equal the staged line. */
export function barHintInk(view: NudgeView, y: number, start: number, length: number): boolean {
  const line = view.untrimmedRow?.(y) ?? view.styled?.[y];
  return line?.spans.some(span => span.fg === '#808080' && span.from < start + length && span.to > start) ?? false;
}

export function barComposerVisible(view: NudgeView): boolean {
  return readBarInput(view).span !== undefined;
}

/** Read the single empty input row independently of a turn touching its top. */
export function beforeBarSubmit(view: NudgeView, agent: string): NudgeView['barBefore'] {
  const box = readBarEditor(view, agent, 'command');
  if (!view.styled || 'reason' in box || box.occupied || box.trimmedContent ||
      box.cursor?.x !== box.editable[0]!.from) return;
  const { top, end, gutter } = box;
  const above = view.styled.slice(0, top).map(line => barHistoryLine(line, end));
  if (above.at(-1)?.text.startsWith(gutter)) {
    // A command list shares the editor's gutter. A previous turn starts
    // with text and has a distinct gutter from the empty editor.
    const first = composerTop(view.rows, box.foot, gutter);
    const ink = (row: number) => view.styled![row]!.spans.find(span =>
      span.from < gutter.length && span.to >= gutter.length)?.fg;
    if (!view.rows[first]!.startsWith(gutter + '  ') || ink(top - 1) === ink(top)) return;
    return { above, end, gutter, agent, touching: above.slice(first).map(line => line.text) };
  }
  return { above, end, gutter, agent };
}

/** Compare only the focused frame and any attached command rows. The answer
 * can grow above them and a sidebar can share the same physical lines. */
export function barSubmitPane(view: NudgeView, agent: string, command: boolean) {
  const box = readBarEditor(view, agent, command ? 'command' : undefined);
  if ('reason' in box || !box.cursor || box.trimmedContent) return;
  const { top, foot, end, cursor, editable } = box;
  const left = editable[0]!.from - 3;
  let first = top;
  if (command) {
    while (first > 0) {
      const row = view.rows[first - 1]!;
      if (row[columnOffset(row, left)] !== '┃' && row[columnOffset(row, end - 1)] !== '┃') break;
      first--;
    }
  }
  if (newBarControls(view, first, end)) return;
  const rows = [];
  for (let i = first; i <= foot; i++) {
    const line = view.untrimmedRow?.(i, true);
    if (!line) return;
    const from = columnOffset(line.text, left);
    const to = columnOffset(line.text, end);
    const spans = line.spans.filter(span => span.to > from && span.from < to).map(span => ({
      ...span, from: Math.max(span.from, from) - from, to: Math.min(span.to, to) - from,
    }));
    rows.push([line.text.slice(from, to), spans]);
  }
  const key = JSON.stringify([left, end, cursor.x, cursor.y - top, rows]);
  const label = editable.length === 1 && linePaste.test(box.pieces[0]!)
    ? { row: cursor.y, from: editable[0]!.from, to: cursor.x } : undefined;
  return { key, label };
}

/** In the inset MiMo editor three captions wrap under their shortcut columns. */
export function splitMimoControls(view: NudgeView, foot: number, left: number, end: number) {
  if (left <= 2 || view.viewportCols !== end + left) return false;
  const keys = withoutWelcomeArt(view.rows[foot + 1] ?? '');
  const labels = withoutWelcomeArt(view.rows[foot + 2] ?? '');
  if (keys.indexOf('tab ') !== left + 1 || !/^ +tab \w+ \w+ *ctrl\+\w +@ \w+ +\$ \w+ +\/$/u.test(keys) ||
    stringWidth(labels) > end) return false;
  const columns = Array.from(labels.matchAll(/\S+/gu), word => stringWidth(labels.slice(0, word.index)));
  return columns.length === 3 && ['ctrl+', '@', '/'].every((key, i) => keys.indexOf(key) === columns[i]);
}

/** A count says nothing about adjacent input. Check the entire focused editor. */
export function matchBarBox(view: NudgeView, body: string, previous: ReadonlySet<string> | null,
  agent: 'opencode' | 'mimo') {
  const editor = readBarEditor(view, agent);
  if ('reason' in editor) return undefined;
  const { pieces, editable, cursor, busy, trimmedContent, offsets } = editor;
  const first = editable[0]!;
  const label = pieces.length === 1 ? linePaste.exec(pieces[0]!) : null;
  if (label && body === label[1]) return;
  if (busy || trimmedContent || view.viewerEchoPending || cursor?.y !== editable.at(-1)!.row ||
    pieces.some((piece, i) => barHintInk(view, first.row + i, offsets[i]!, piece.length))) return label ? false : undefined;
  if (label) {
    // A final space in default ink may have been trimmed from the visible row.
    const length = cursor.x - first.from;
    return length >= pieces[0]!.length && length <= label[1]!.length + 1 &&
      matchesLinePaste(label, body, previous) ? 'label' : false;
  }
  if (cursor.x !== first.from + stringWidth(pieces.at(-1)!)) return;
  // Follow the shortcut layout. A lone Tab hint has no second key to identify it.
  const full = previous && fullEditor(view, editor.top, editor.foot, rows => rows.length === 1 &&
    (agent === 'mimo' ? /\btab (?:\S+ \S+ +ctrl\+[a-z] \S+|(?:switch|select) mode)$/u :
      /\bctrl\+p \S+$/u).test(rows[0]!), agent === 'mimo' ? withoutWelcomeArt : undefined);
  const width = first.to - first.from - 2;
  // On the compact start screen a word can move down when the text
  // exactly fills the row. Require both visible rows and the end caret.
  const compact = agent === 'mimo' && pieces.length === 2 && splitMimoControls(view, editor.foot, first.from - 3, first.to);
  const match = matchProseRows(pieces, body, compact ? width - 1 : width, full ? 'full' : undefined, width, view.proseWrap, 'bar');
  if (match === 'folded' && !previous) return 'partial';
  // Leave MiMo's visible wraps and their retry policy to its usual reader.
  if (match === true && agent === 'mimo') return compact ? 'visible' : undefined;
  return match || undefined;
}

export function barComposerGeometry(rows: readonly string[], styled?: readonly StyledLine[], agent = 'opencode'):
  { first: number; last: number; foot: number } | undefined {
  const bar = barLayout({ rows, styled }, agent);
  if ('reason' in bar || bar.decorated) return undefined;
  return { first: bar.top + 1, last: bar.foot - 3, foot: bar.foot };
}

const composerCache = new WeakMap<readonly StyledLine[], number | null>();
const mimoComposerCache = new WeakMap<readonly StyledLine[], number | null>();

/** Built-in readers use the measured bar; configured replacements use their signature. */
export function barResultComposer(lines: readonly StyledLine[], index: number, signature: CompiledSignature,
  context: { matches: (line: StyledLine, test: CompiledSignature['composer']) => boolean }): boolean {
  if (!signature.builtIn) return context.matches(lines[index]!, signature.composer);
  const cache = signature.name === 'mimo' ? mimoComposerCache : composerCache;
  let foot = cache.get(lines);
  if (foot === undefined) {
    foot = barComposerGeometry(lines.map(line => line.text), lines, signature.name)?.foot ?? null;
    cache.set(lines, foot);
  }
  return foot === index;
}

/** Keep transcript cells to the left of the editor edge and omit tool gutters. */
export function barContentRegion(lines: readonly StyledLine[], agent = 'opencode'): readonly StyledLine[] {
  const bar = barFrame({ rows: lines.map(line => line.text), styled: lines });
  if (!bar) return lines;
  const cropped = lines.map(line => {
    const colour = line.spans.find(span => span.from <= 2 && span.to > 2)?.fg;
    if ((line.text.startsWith('  ┃') || line.text.startsWith('  ╹▀')) &&
        (colour === '#0a0a0a' || colour === '#fb7185')) return { ...line, text: '', spans: [] };
    const boundary = columnOffset(line.text, bar.end);
    const right = line.text.slice(boundary);
    if (!/^ {4,}\S/u.test(right) && !right.startsWith('█')) return line;
    return { ...line, text: line.text.slice(0, boundary).trimEnd(),
      spans: line.spans.filter(span => span.from < boundary).map(span => ({ ...span, to: Math.min(span.to, boundary) })) };
  });
  // Separate repaints of the transcript and editor can leave hard breaks
  // in the blank space between them. Require the entire recognised input
  // box to be marked as one wrap before using its width in the transcript.
  const foot = lines[bar.foot]!;
  if (!foot.wrapped) return cropped;
  const box = barComposerGeometry(cropped.map(line => line.text), cropped, agent);
  if (!box || !cropped.slice(box.first - 1, box.foot + 1).every(line => line.wrapped)) return cropped;
  // The edge can stop short of the terminal, particularly beside a panel.
  // Count padding before removing the panel. The mode row wraps into
  // the edge even when the edge itself is the last row on screen.
  const mode = lines[box.foot - 1]!;
  const width = Math.max(stringWidth(foot.text) + (foot.wrapPadding ?? 0),
    stringWidth(mode.text) + (mode.wrapPadding ?? 0));
  return cropped.map((line, i) => {
    if (!line.wrapped) return line;
    if (i > 0 && i < box.first - 1) {
      // A real continuation can start with a prompt or another control,
      // even after a space or a spare cell before a wide character.
      const above = cropped[i - 1]!.text;
      if (stringWidth(above) >= width - 1 && !(agent === 'mimo' && above.endsWith('█'))) return line;
    }
    return { ...line, wrapped: false, confirmedWrap: false };
  });
}

/** Join actual terminal wraps only when returning text. The filter needs
 * the original physical indices for screenshots and partial views. */
export function barText(lines: readonly StyledLine[], tidy: (text: string) => string): string[] {
  const result: string[] = [];
  for (const [i, line] of lines.entries()) {
    if (i > 0 && line.wrapped) {
      result[result.length - 1] += ' '.repeat(lines[i - 1]!.wrapPadding ?? 0) + tidy(line.text);
    } else result.push(tidy(line.text));
  }
  return result;
}

/** MiMo counts the blank lower gutter of an echo as a turn boundary. */
export function barPrompt(lines: readonly StyledLine[], row: number, tidy: (text: string) => string): string {
  let end = row;
  if (tidy(lines[row]!.text) === '  ┃' && row > 0) end--;
  let first = end;
  while (first > 0 && lines[first]!.wrapped) first--;
  if (!/^ {2}┃ {2}\S/u.test(lines[first]!.text)) return tidy(lines[row]!.text);
  while (lines[end + 1]?.wrapped) end++;
  return barText(lines.slice(first, end + 1), tidy)[0]!;
}
