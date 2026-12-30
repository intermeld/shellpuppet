/**
 * Shared reading of a composer for modules that already tell typed text from
 * a placeholder. The busy, turn and composer patterns are that module's own
 * signature. They are applied here, rather than by calling the reading
 * engine, so loading a module does not cycle back through the module registry.
 */
import type { AgentSignature } from '../core/reasoning.js';
import type { CellStyle, StyledLine } from '../core/renderer.js';
import { stringWidth } from '../core/stringWidth.js';
import type { NudgeReadiness, NudgeView, ProseRow, ProseWrap } from './types.js';
import type { OwnedInputSpan } from './structuralInput.js';

interface WordLayout {
  /** Zero-width breaks measured with one cell reserved on the right. */
  breaks: RegExp;
  countTrailingSpaces?: boolean;
}

/** How one module treats the composer its signature already names. */
export interface ReadingNudgeRule {
  /** Select a live composer, or defer to the signature's previous selection. */
  selectComposer?: (lines: readonly StyledLine[], view: NudgeView, composer: RegExp) => number | undefined;
  /** Composer text that is a placeholder, once the prompt glyph is removed. */
  placeholder: string;
  /**
   * The recorded placeholder's own ink. Both the exact words and this ink
   * are required. A row with no spans does not match.
   */
  placeholderInk: (line: StyledLine) => boolean;
  /** An idle editor displaying a replaceable suggestion across its input rows. */
  suggestedPrompt?: (rows: readonly StyledLine[], at: number, view: NudgeView) => boolean | 'unknown';
  /** Match an owned typed echo in the measured layout of a suggestion replacement. */
  matchesPastedDraft?: (rows: readonly StyledLine[], at: number, view: NudgeView, expected: string) => boolean;
  /**
   * The program rotates its hint text, so any composer text drawn wholly in
   * the placeholder's ink counts as empty. Only for a program whose typed
   * text is never drawn in that ink.
   */
  anyHintInPlaceholderInk?: boolean;
  /** A status row that ends the input region and is not composer text. */
  /**
   * A status row that ends the composer. It receives the rows below so a
   * module can require that the row really is the footer, not draft text
   * shaped like it.
   */
  status?: (line: StyledLine, below: readonly StyledLine[]) => boolean;
  /**
   * Non-blank continuations are unknown unless this matcher proves the exact
   * line that was typed, using the module's own layout.
   */
  matchesDraft?: (rows: readonly StyledLine[], expected: string, view: NudgeView, at: number) => boolean;
  /**
   * Full-width rule rows the program paints directly above its composer, such
   * as a labelled rule. When exactly one row on the screen matches, the row
   * below it is a fresh row, even if xterm marked it as a wrap.
   */
  ruleRows?: readonly RegExp[];
  /** The ink a declared rule row is drawn in. Typed text in a draft has other ink. */
  ruleInk?: (line: StyledLine) => boolean;
  /** Extra cells the framed editor reserves on the right when wrapping its input. */
  wrappedRightMargin?: number;
  /** Breaks inside words in this editor's indented rows. */
  wordLayout?: WordLayout;
  /**
   * The program takes a submitted line while a turn runs (it queues it or
   * hands it to the turn). A busy turn with a visible, empty composer is then
   * `queue`, and a typed line is judged in the composer as usual.
   */
  queueWhileBusy?: boolean;
  /** An occupied composer takes precedence over a busy signal, including after Enter. */
  draftBeforeBusy?: boolean;
  /** The module has already proved that this busy composer owns the live frame. */
  composerFramed?: boolean;
  /**
   * Judge the non-blank rows below the lower rule as a whole. Contiguous
   * rows start directly under the rule with no gaps. A panel or dialog
   * painted below the composer could hold the input focus.
   */
  queueFooter?: (rows: readonly StyledLine[], contiguous: boolean) => boolean;
  /** Check the idle footer before typing and before accepting an expected draft. */
  idleFooter?: (rows: readonly StyledLine[], contiguous: boolean) => boolean;
  /** A wrapped owned mailbox draft can displace this module's footer below the viewport. */
  clippedFooterOnWrappedDraft?: boolean;
}

const GLYPH = /^\s*[❯›>]/u;
const STRIP_GLYPH = /^\s*(?:❯[\u00a0 ]?|›[\u00a0 ]?|>[\u00a0 ]*)/u;

/** Ink after the prompt glyph, or every ink cell when the row has no glyph. */
export function bodyStyles(line: StyledLine, stripMarker = true): CellStyle[] {
  const ink: CellStyle[] = [];
  for (const { segment, index } of graphemes.segment(line.text)) {
    if (!/\S/u.test(segment)) continue;
    const span = line.spans.find(item => item.from <= index && item.to > index);
    if (span) ink.push(span);
  }
  return stripMarker && GLYPH.test(line.text) ? ink.slice(1) : ink;
}

/** A complete composer leaves no visible output after its final footer row. */
export function onlyBlankRowsAfter(rows: readonly string[], footer: number): boolean {
  return rows.slice(footer + 1).every((row) => row.trim() === '');
}

export function lastMatchingRow(rows: readonly string[], pattern: RegExp): number {
  for (let i = rows.length - 1; i >= 0; i--) if (pattern.test(rows[i]!)) return i;
  return -1;
}

function stripGlyph(text: string): string {
  return text.replace(STRIP_GLYPH, '').trim();
}

/**
 * Plain rows and styled rows are one visible viewport. When both are set
 * their text must match, and the styled rows are the ones read. A difference
 * is not one screen.
 */
function linesOf(view: NudgeView): readonly StyledLine[] | null {
  if (view.styled !== undefined && view.styled.length > 0) {
    if (view.styled.length !== view.rows.length) return null;
    for (let i = 0; i < view.styled.length; i++) {
      if (view.styled[i]?.text !== view.rows[i]) return null;
    }
    return view.styled;
  }
  return view.rows.map((text) => ({ text, spans: [] }));
}

function pattern(source: string | undefined): RegExp | null {
  return source === undefined ? null : new RegExp(source, 'u');
}

/** Last non-wrapped row matching the signature's composer, or -1. */
function composerIndex(lines: readonly StyledLine[], composer: RegExp): number {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line === undefined || line.wrapped === true) continue;
    if (composer.test(line.text)) return i;
  }
  return -1;
}

/**
 * A busy line counts only from the latest echoed turn down, including the
 * status under the composer. An older spinner left in the scrollback does not.
 * With no echoed turn, the whole screen counts: a false busy only waits.
 */
export function turnIsBusy(lines: readonly StyledLine[], reading: AgentSignature, composerAt: number): boolean {
  const tests = (reading.busy ?? []).flatMap((test) => {
    const compiled = pattern(test.text);
    return compiled === null ? [] : [compiled];
  });
  if (tests.length === 0) return false;
  const turn = pattern(reading.turn?.text);
  let start = 0;
  if (turn !== null) {
    for (let i = composerAt - 1; i >= 0; i--) {
      const line = lines[i];
      if (line === undefined || line.wrapped === true) continue;
      if (turn.test(line.text)) {
        start = i + 1;
        break;
      }
    }
  }
  // Every row counts, wrapped or not: xterm marks a separately painted busy
  // row as a wrap after a full-width row, and a false busy only waits.
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    if (tests.some((test) => test.test(line.text))) return true;
  }
  return false;
}

/**
 * Rows of the live composer. Continuations stop at the signature's frame,
 * and at a status row the module names, so the footer under that boundary
 * is not part of the draft. A non-blank row before an unproven boundary is
 * reported separately and is never treated as empty. When the caller holds
 * the exact line it typed, those rows are kept instead: the whole region must
 * then spell that line, so any row that is not part of it fails the match.
 */
function composerRegion(
  lines: readonly StyledLine[],
  reading: AgentSignature,
  at: number,
  rule: ReadingNudgeRule,
  matchingExpected: boolean,
): { rows: readonly StyledLine[]; unproven: boolean } | null {
  const first = lines[at];
  if (first === undefined) return null;
  const frame = pattern(reading.frame?.text);
  // A draft can contain a rule-shaped line. All the text up to the closing
  // rule belongs to the input, including any earlier imitation of that rule.
  let closing = -1;
  if (frame && !rule.selectComposer && !rule.matchesDraft) {
    for (let i = lines.length - 1; i > at; i--) {
      if (frame.test(lines[i]!.text)) { closing = i; break; }
    }
  }
  const rows: StyledLine[] = [first];
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) break;
    // xterm can mark the frame row under a wrapped draft as a wrap too. While
    // matching the exact line the daemon typed, a frame row in the module's
    // own rule ink still ends the region: typed text is never drawn in it.
    if (i >= closing && frame !== null && frame.test(line.text) &&
      (line.wrapped !== true || (matchingExpected && rule.ruleInk?.(line) === true))) break;
    if (rule.status?.(line, lines.slice(i + 1)) === true) break;
    if (rule.matchesDraft && !matchingExpected && line.text.trim() !== '') {
      return { rows, unproven: true };
    }
    rows.push(line);
  }
  return { rows, unproven: false };
}

/**
 * Blank, or the exact placeholder drawn in the placeholder's own ink, or, for
 * a module whose hint text rotates, any text drawn wholly in that ink.
 */
function rowClear(line: StyledLine, rule: ReadingNudgeRule, exactEmpty = false): boolean {
  const text = stripGlyph(line.text);
  if (text === '') return true;
  if (!rule.placeholderInk(line)) return false;
  return text === rule.placeholder || (!exactEmpty && rule.anyHintInPlaceholderInk === true);
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Paint the expected line into the available cells. A word-wrapping editor
 * moves an overflowing word to a fresh row and drops its separator there.
 * Both layouts split oversized words at cell boundaries. */
function* wrappedPieces(tokens: readonly string[], room: number, width: number, wrapWords: boolean):
  Generator<{ text: string; separator?: boolean }> {
  let row = '';
  let cells = 0;
  for (let token of tokens) {
    if (row && wrapWords && token.trimStart() && cells + stringWidth(token) > room) {
      yield { text: row.trimEnd(), separator: token.startsWith(' ') };
      row = '';
      cells = 0;
      room = width;
      token = token.replace(/^ +/u, '');
    }
    for (const { segment } of graphemes.segment(token)) {
      const size = stringWidth(segment);
      if (cells + size > room) {
        yield { text: row.trimEnd() };
        row = '';
        cells = 0;
        room = width;
      }
      row += segment;
      cells += size;
    }
  }
  yield { text: row };
}

/** Claude and Muse use a two-cell gutter on both hard breaks and soft wraps.
 * Each agent has already established its own frame and focused caret. */
export function matchesMultilineBox(view: NudgeView, span: OwnedInputSpan, body: string): boolean {
  const { styled, viewportCols } = view;
  if (!body.trim() || !styled || !viewportCols || span.trimmedContent || view.viewerEchoPending) return false;
  const first = span.marker.row;
  const last = span.frame.bottom - 1;
  const rows = styled.slice(first, last + 1);
  if (span.cursor.y !== last || rows.some((row, i) =>
    (i > 0 && row.text !== '' && !row.text.startsWith('  ')) ||
    bodyStyles(row, i === 0).some(style => style.dim || style.inverse))) return false;
  const pieces = rows.map(row => row.text.slice(2));
  if (span.cursor.x !== 2 + stringWidth(pieces.at(-1)!)) return false;
  const width = viewportCols - 2;
  return [width, width - 1, width - 2].some(size => matchesMultilineDraft(pieces, body, size));
}

/** A hard break consumes a whole row, even for an empty line. Use one
 * wrapping policy throughout the box. Never infer breaks from indentation. */
function matchesMultilineDraft(pieces: readonly string[], body: string, width: number): boolean {
  const lines = body.split(/\r?\n/u);
  if (lines.length > pieces.length || lines.some(line => /\p{Cc}/u.test(line) || line.trimEnd() !== line)) return false;
  const matches = (words: boolean) => {
    let row = 0;
    for (const line of lines) {
      const tokens = words ? line.match(/ *[^ ]+/gu) ?? [] : [line];
      for (const { text } of wrappedPieces(tokens, width, width, words)) {
        if (pieces[row++] !== text) return false;
      }
    }
    return row === pieces.length;
  };
  return width > 0 && (matches(false) || matches(true));
}

function sameWrap(piece: string | undefined, row: { text: string; separator?: boolean }, painted: boolean) {
  return piece === row.text || (painted && row.separator === true && piece === row.text + ' ');
}

/** Only the right padding of a non-final row is lost to the viewport reader.
 * Compare complete rows, including leading input spaces and the final tail. */
export function matchesWrappedDraft(pieces: readonly string[], expected: string, width: number, firstWidth = width,
  layout: 'cells' | 'cells-or-words' | 'painted-words' | 'paths' | WordLayout = 'cells-or-words',
  wrap?: ProseWrap): boolean {
  if (!expected || /[\r\n\t]/u.test(expected) || width <= 0 || firstWidth <= 0 || !pieces.length) return false;
  if (pieces.some((piece, i) => stringWidth(piece) > (i ? width : firstWidth))) return false;
  if (pieces.length === 1) return pieces[0] === expected;
  // OpenCode and MiMo can paint the separator before the overflowing word.
  const painted = layout === 'painted-words' || layout === 'paths';
  const matches = (rows: Iterable<ProseRow>) => {
    let i = 0;
    for (const row of rows) {
      if (!sameWrap(pieces[i++], row, painted)) return false;
    }
    return i === pieces.length;
  };
  // For a fully visible bar, compare from the first row under one layout
  // throughout. Reuse the same predictions as for a scrolled editor.
  const bar = painted && width === firstWidth;
  if (bar) {
    if (!expected.startsWith(pieces[0]!)) return false;
    const rows = predictedRows(expected, width, wrap);
    if (matches(rows.words)) return true;
    // The editor reserves two cells for an emoji even when the terminal
    // reports one. Keep that measurement separate from a hidden tail.
    const wide = /\p{Emoji_Presentation}/u.test(expected);
    const key = wide ? 'wideBreaks' : 'breaks';
    if (matches(rows[key] ??= barBreakRows(expected, width, wide))) return true;
  }
  if (matches(wrappedPieces([expected], firstWidth, width, false))) return true;
  if (layout === 'cells' || (bar && layout !== 'paths')) return false;
  const matchesWords = (tokens: readonly string[]) => matches(wrappedPieces(tokens, firstWidth, width, true));
  const words = expected.match(/ *[^ ]+| +$/gu) ?? [];
  if (!bar && matchesWords(words)) return true;
  if (layout === 'paths') return matchesWords(words.flatMap(word => word.split(/(?<=[/\\-])(?=\S)/u)));
  if (typeof layout === 'string') return false;
  // Muse measures the spaces with the preceding word. Grok measures them
  // with the following word. Only a row end can hide those cells.
  const measured = layout.countTrailingSpaces ? expected.match(/ *[^ ]+ *| +$/gu) ?? [] : words;
  const parts = measured.flatMap(word => word.split(layout.breaks));
  // A part too wide for a fresh row has no proven punctuation layout.
  return parts.every(part => stringWidth(part.replace(/^ +/u, '')) <= width) && matchesWords(parts);
}

/** The renderer drops trailing blank rows. Allow a bottom spacer beneath
 * the controls, without counting unused screen space as part of the box. */
export function fullEditor(view: NudgeView, top: number, bottom: number, footer: (rows: readonly string[]) => boolean,
  readFooter?: (row: string) => string) {
  if (top !== 0 || !view.viewportRows) return false;
  const below = view.rows.slice(bottom + 1);
  if (readFooter) for (let i = 0; i < below.length; i++) below[i] = readFooter(below[i]!);
  while (below.length && !below.at(-1)!.trim()) below.pop();
  const unused = view.viewportRows - bottom - 1 - below.length;
  if (unused < 0 || unused > 1) return false;
  return !below.length || footer(below);
}

/** A cut can end part way through a row or even a word. Compare the last
 * piece at each earlier row start, with all preceding breaks in place. */
function earlierWrap(body: string, pieces: readonly string[], rows: readonly ProseRow[]) {
  const last = pieces.at(-1)!;
  let offset = 0;
  for (let i = 0; i < rows.length && offset + last.length < body.length; i++) {
    const start = i + 1 - pieces.length;
    if (start >= 0 && body.startsWith(last, offset) &&
        pieces.every((piece, j) => j === pieces.length - 1 || sameWrap(piece, rows[start + j]!, true))) return true;
    const row = rows[i]!;
    if (row.next !== undefined) offset = row.next;
    else {
      offset += row.text.length;
      while (body[offset] === ' ') offset++;
    }
  }
  return false;
}

const MIN_TAIL_ROWS = 5;
const MIN_TAIL_CHARS = 200;

function predictedRows(body: string, width: number, wrap?: ProseWrap) {
  const widths = wrap?.body === body ? wrap.widths : undefined;
  let rows = widths?.get(width);
  if (!rows) {
    const words = body.match(/ *[^ ]+| +$/gu) ?? [];
    rows = { words: Array.from(wrappedPieces(words, width, width, true)) };
    widths?.set(width, rows);
  }
  return rows;
}

const barBreak = /^[ \t/\\.,;:!?()[\]{}\u00a0\u00ad\u1680\u2000-\u200b\u2010\u202f\u205f\u3000-\u3002\uff01\uff0c\uff1a\uff1f-]/u;

/** Some bar editors measure each piece through its final space or punctuation.
 * Move back to the last such break on overflow. Only split an oversized piece. */
function barBreakRows(body: string, width: number, wideEmoji = false): ProseRow[] {
  const rows: ProseRow[] = [];
  let start = 0;
  let cells = 0;
  let lastBreak = 0;
  let used = 0;
  for (const { segment, index } of graphemes.segment(body)) {
    const cellsInGlyph = stringWidth(segment);
    const size = wideEmoji && cellsInGlyph === 1 && /^\p{Emoji_Presentation}$/u.test(segment) ? 2 : cellsInGlyph;
    if (size > width) return [];
    // After moving the piece, a wide glyph may still need a fresh row.
    while (cells + size > width) {
      const next = lastBreak > start ? lastBreak : index;
      const separator = body[next - 1] === ' ';
      rows.push({ text: body.slice(start, next - Number(separator)), separator, next });
      cells = lastBreak > start ? cells - used : 0;
      start = next;
    }
    cells += size;
    if (barBreak.test(segment)) {
      lastBreak = index + segment.length;
      used = cells;
    }
  }
  rows.push({ text: body.slice(start) });
  return rows;
}

/** An inset editor without a scroll mark needs at least this many visible
 * rows after the first hidden row. Reuse the prediction when the echo arrives. */
export function mayShowProseTail(wrap: ProseWrap, width: number, height: number): boolean {
  if (wrap.body.length <= MIN_TAIL_CHARS || width <= 0) return false;
  const rows = predictedRows(wrap.body, width, wrap);
  const limit = Math.max(height, MIN_TAIL_ROWS);
  return rows.words.length > limit || (rows.breaks ??= barBreakRows(wrap.body, width)).length > limit;
}

/** Compare from the caret back to the first visible character. The editor
 * has already removed its borders and continuation indents. A soft wrap
 * can hide one word separator. Never discard a visible space or skip a row. */
export function matchProseRows(pieces: readonly string[], body: string, width: number,
  scroll?: 'above' | 'full', wrapWidth = width, wrap?: ProseWrap, layout: 'words' | 'bar' = 'words'):
  boolean | 'folded' | 'partial' {
  if (!pieces.length || width <= 0 || /\p{Cc}/u.test(body) || pieces.some(piece => !piece.trim())) return false;
  let end = body.length;
  for (let i = pieces.length - 1; i >= 0; i--) {
    const piece = pieces[i]!;
    if (!body.endsWith(piece, end)) return false;
    end -= piece.length;
    if (i && body[end - 1] === ' ' && !piece.startsWith(' ') && !pieces[i - 1]!.endsWith(' ')) end--;
  }
  const cells = stringWidth(body);
  if (end === 0) return scroll !== 'above' && pieces.length > 1 && cells > width;
  if (cells <= width || end === 1) return false;
  // We matched every row after the first, plus the visible part of the
  // first. With no following row, require 200 visible characters instead.
  const enough = pieces.length > 1 || Array.from(pieces[0]!).length >= 200;
  const clipped = enough && (scroll === 'above' || (scroll === 'full' && cells > width * pieces.length));
  const last = pieces.at(-1)!;
  const repeated = body.indexOf(last) < body.length - last.length;
  if (clipped && !repeated) return 'folded';
  // Without a scroll mark, predict the breaks from the beginning of the
  // message. Matching a suffix alone cannot establish the first visible break.
  if (wrapWidth > 0 && (clipped || (pieces.length >= MIN_TAIL_ROWS && Array.from(pieces.join('')).length >= MIN_TAIL_CHARS))) {
    // Only the predicted rows survive a poll. Compare the actual rows and
    // check for an ambiguous ending again on every reading.
    const matches = (rows: readonly ProseRow[]) => {
      const first = rows.length - pieces.length;
      return first > 0 && pieces.every((piece, i) => sameWrap(piece, rows[first + i]!, true));
    };
    const rows = predictedRows(body, wrapWidth, wrap);
    if (repeated && earlierWrap(body, pieces, rows.words)) return 'partial';
    const words = clipped || matches(rows.words);
    // A complete match under one layout cannot rule out a shorter echo
    // under the other. Compare the entire tail under each layout in turn.
    if (layout === 'bar' && (repeated || !words)) {
      const breaks = rows.breaks ??= barBreakRows(body, wrapWidth);
      if (repeated && earlierWrap(body, pieces, breaks)) return 'partial';
      if (matches(breaks)) return 'folded';
    }
    if (words) return 'folded';
  }
  return 'partial';
}

/** Restore spaces beyond the visible text only as far as the insertion point. */
export function cursorTail(piece: string, column: number | undefined): string {
  return piece + ' '.repeat(Math.max(0, (column ?? 0) - stringWidth(piece)));
}

/** A terminal wrap has no application indent. The renderer excludes the
 * unused cell before a wide glyph from the written spaces at its margin. */
export function matchesTerminalWrap(rows: readonly StyledLine[], expected: string, prefix: number, cursorX?: number): boolean | undefined {
  if (rows.length < 2 || !rows.slice(1).every(row => row.wrapped)) return undefined;
  const text = rows.map((row, i) => i === rows.length - 1 ? cursorTail(row.text, cursorX) :
    row.text + ' '.repeat(row.wrapPadding ?? 0)).join('');
  return text.slice(prefix) === expected;
}

export function promptDraft(rows: readonly StyledLine[], expected: string, view: NudgeView, at: number,
  rightMargin?: number, wordLayout?: WordLayout): boolean {
  const head = rows[0]!.text;
  const prefix = /^\s*[❯›>][\u00a0 ]?/u.exec(head)?.[0];
  if (!prefix) return false;
  const tail = rows.at(-1)!.text;
  const last = at + rows.length - 1;
  const cursor = view.cursor?.y === last ? view.cursor.x : undefined;
  if ((view.proveDraft || view.requireDraftEnd) && (cursor === undefined || cursor < stringWidth(tail))) return false;
  const raw = rows.map(row => row.text);
  raw[raw.length - 1] = cursorTail(tail, cursor);
  raw[0] = raw[0]!.slice(prefix.length);
  if (rows.length === 1) return raw[0] === expected;
  const indent = ' '.repeat(stringWidth(prefix));
  // A hard break in an unsent paste must account for a whole editor row.
  // This comparison can permit an edit but cannot confirm a submission.
  if (view.proveDraft && /[\r\n]/u.test(expected)) {
    return raw.slice(1).every(piece => !piece || piece.startsWith(indent)) &&
      raw.map((piece, i) => i ? piece.slice(indent.length) : piece).join('\n') === expected.replace(/\r\n?/gu, '\n');
  }
  const indented = raw.slice(1).every(piece => piece.startsWith(indent));
  // A word break can hide one or more input spaces in the right padding.
  // Without ownership, a layout must also spell the line without restoring any.
  const visibleOrOwned = (pieces: readonly string[]) => view.mailbox !== true ||
    view.mailBodyUncontested === true || pieces.join('') === expected;
  const physical = matchesTerminalWrap(rows, expected, prefix.length, cursor);
  if (physical && (!indented || visibleOrOwned(raw))) return true;
  const end = view.viewportCols ?? stringWidth(view.rows[last + 1] ?? '');
  if (physical === undefined && visibleOrOwned(raw) && matchesWrappedDraft(raw, expected, end, end - indent.length)) return true;
  if (!indented) return false;
  const pieces = raw.map((piece, i) => i === 0 ? piece : piece.slice(indent.length));
  if (!visibleOrOwned(pieces)) return false;
  const margins = rightMargin === undefined ? [0, 1] : [0, 1, rightMargin];
  return margins.some(margin => {
    const width = end - indent.length - margin;
    return matchesWrappedDraft(pieces, expected, width, width, margin === 1 ? wordLayout : undefined);
  });
}

/**
 * Busy wins over an empty composer: a running turn often leaves the
 * placeholder in place. A blank row, or the exact placeholder in its own
 * ink, is empty. Any other text is a draft, including unstyled text.
 * A row that might continue the composer, and a viewport whose plain and
 * styled rows disagree, are unknown. No composer at all is unknown.
 */
/**
 * xterm marks the row after a row that fills the full width as a wrap, even
 * when the program painted it separately. Muse Code and Claude Code pad their
 * rows to the full width, so the rules around the composer, the composer row
 * and the row under it can all carry the mark. A module may declare the rule
 * rows it paints around its composer and the ink it paints them in. Every row
 * that matches a declared rule in that ink is a fresh row, and so is the row
 * under it. Typed text cannot stand in for a rule: the ink check refuses typed
 * ink. Without an ink check, only a single unmarked match counts, and only the
 * row under it is freed. Every other wrap keeps its mark.
 */
function unwrapBelowRules(lines: readonly StyledLine[], rule: ReadingNudgeRule): readonly StyledLine[] {
  const rules = rule.ruleRows ?? [];
  if (rules.length === 0) return lines;
  const matchesRule = (line: StyledLine): boolean => rules.some((test) => test.test(line.text));
  const inked = rule.ruleInk;
  if (inked === undefined) {
    const matches = lines.flatMap((line, i) => (matchesRule(line) && line.wrapped !== true ? [i] : []));
    if (matches.length !== 1) return lines;
    const below = matches[0]! + 1;
    if (lines[below]?.wrapped !== true) return lines;
    return lines.map((item, i) => (i === below ? { ...item, wrapped: false } : item));
  }
  const fresh = new Set<number>();
  lines.forEach((line, i) => {
    if (!matchesRule(line) || !inked(line)) return;
    fresh.add(i);
    fresh.add(i + 1);
  });
  if (![...fresh].some((i) => lines[i]?.wrapped === true)) return lines;
  return lines.map((item, i) => (fresh.has(i) && item.wrapped === true ? { ...item, wrapped: false } : item));
}

/** A declared rule row, in the rule ink when the module names one, directly above the composer and directly below its region. */
function framedByRules(lines: readonly StyledLine[], at: number, below: number, rule: ReadingNudgeRule): boolean {
  const rules = rule.ruleRows ?? [];
  if (rules.length === 0) return false;
  const isRule = (line: StyledLine | undefined): boolean => line !== undefined &&
    rules.some((test) => test.test(line.text)) && (rule.ruleInk === undefined || rule.ruleInk(line));
  return isRule(lines[at - 1]) && isRule(lines[below]);
}

/** Ignore trailing blank rows, but record any gap before or within the footer. */
export function footerBelow(lines: readonly StyledLine[], lowerRule: number) {
  const physical = lines.slice(lowerRule + 1);
  const rows = physical.filter(row => row.text.trim() !== '');
  return { rows, contiguous: rows.every((row, i) => row === physical[i]) };
}

export function readingReadiness(view: NudgeView, reading: AgentSignature, rule: ReadingNudgeRule): NudgeReadiness {
  const composer = pattern(reading.composer.text);
  if (composer === null) return 'unknown';
  const viewport = linesOf(view);
  if (viewport === null) return 'unknown';
  const lines = unwrapBelowRules(viewport, rule);
  const at = rule.selectComposer?.(lines, view, composer) ?? composerIndex(lines, composer);
  if (at < 0) return 'unknown';
  if (!rule.selectComposer && reading.frame?.text) {
    // A second prompt glyph inside the same editor cannot start a new draft.
    const frame = new RegExp(reading.frame.text, 'u');
    for (let i = at - 1; i >= 0; i--) {
      const line = lines[i]!;
      if (frame.test(line.text) || rule.ruleRows?.some(test => test.test(line.text))) break;
      if (composer.test(line.text)) return 'draft';
    }
  }
  const busy = turnIsBusy(lines, reading, at);
  const checkBusyDraft = rule.draftBeforeBusy === true || (view.whenBusy !== undefined && view.expectedDraft === undefined);
  if (busy && !checkBusyDraft && rule.queueWhileBusy !== true) return 'busy';
  const region = composerRegion(lines, reading, at, rule, view.expectedDraft !== undefined);
  if (region === null || region.unproven) return busy ? 'busy' : 'unknown';
  if (busy) {
    if (checkBusyDraft && region.rows.some(line => !rowClear(line, rule, view.exactEmpty))) return 'draft';
    if (view.whenBusy === 'skip' || rule.queueWhileBusy !== true) return 'busy';
  }
  if (busy && rule.composerFramed !== true) {
    const below = at + region.rows.length;
    const { rows: footer, contiguous } = footerBelow(lines, below);
    // A wrapped input can push the model footer below the viewport. The
    // original empty frame was already checked before typing; accept only our
    // complete draft between the same rules when no replacement panel appears.
    const ownedDraftWithClippedFooter = rule.clippedFooterOnWrappedDraft === true && view.mailbox === true &&
      view.expectedDraft !== undefined &&
      region.rows.length > 1 && footer.length === 0;
    if (!framedByRules(lines, at, below, rule) || rule.queueFooter === undefined ||
      (!ownedDraftWithClippedFooter && !rule.queueFooter(footer, contiguous))) return 'busy';
  }
  const clear = view.expectedDraft === undefined && rowClear(region.rows[0]!, rule, view.exactEmpty) &&
    region.rows.slice(1).every(line => line.text.trim() === '');
  if (!busy && rule.idleFooter && (clear || view.expectedDraft !== undefined)) {
    const { rows: footer, contiguous } = footerBelow(lines, at + region.rows.length);
    if (!rule.idleFooter(footer, contiguous)) return clear ? 'unknown' : 'draft';
  }
  if (view.expectedDraft !== undefined) {
    // A rotating hint can spell the expected words, but it is never typed input
    // when the module proves that hint ink cannot be used for a person's draft.
    if (rule.anyHintInPlaceholderInk === true && region.rows.some(line => rule.placeholderInk(line))) return 'draft';
    if (rule.matchesDraft) return rule.matchesDraft(region.rows, view.expectedDraft, view, at) ? 'ready' : 'draft';
    // A focused frame can repeat a previous turn unless the matching text
    // could be a late viewer echo. Mail and schedules keep the duplicate guard.
    const direct = rule.composerFramed && !view.mailbox && view.whenBusy === undefined && !view.viewerEchoPending;
    if (!direct && !view.proveDraft && lines.slice(0, at).some((line) =>
      composer.test(line.text) && stripGlyph(line.text) === view.expectedDraft)) return 'draft';
    const margin = rule.wrappedRightMargin !== undefined && region.rows.length > 1 &&
      framedByRules(lines, at, at + region.rows.length, rule) ? rule.wrappedRightMargin : undefined;
    if (promptDraft(region.rows, view.expectedDraft, view, at, margin, rule.wordLayout)) return 'ready';
    return !busy && view.suggestionBeforePaste != null &&
      rule.matchesPastedDraft?.(region.rows, at, view, view.expectedDraft) ? 'ready' : 'draft';
  }
  if (!clear && !busy && !view.exactEmpty && rule.suggestedPrompt && view.suggestionBeforePaste !== null) {
    const suggestion = rule.suggestedPrompt(region.rows, at, view);
    if (suggestion === 'unknown' && view.suggestionBeforePaste === undefined) return 'unknown';
    if (suggestion === true) {
      const text = region.rows.map(row => row.text).join('\n');
      if (view.suggestionBeforePaste === undefined || view.suggestionBeforePaste === text) return { suggestion: text };
    }
  }
  // A draft during a running turn waits: the person may be typing a reply.
  if (busy) return clear ? 'queue' : 'busy';
  return clear ? 'ready' : 'draft';
}
