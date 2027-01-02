import type { CellStyle, StyledLine } from '../../core/renderer.js';
import { stringWidth } from '../../core/stringWidth.js';
import { BRONZE, GREY, colour, ink, paintedStatus } from './frame.js';

const marker = /^(?:⚠(?: |$)|\?(?: ❯)?\s*$)/u;
const base = /^╰─+╯$/u;
const side = /^│ .* │$/u;
const roof = /^╭─+╮$/u;
const labelled = /^╭─ \S.* ─+╮$/u;
const countdown = / {2}\(\d+s\)$/u;

export const consentFooter = '  Choice [default 2]:';

/** Cheap probe for the renderer. The status follows the input in the modern
 * layout and precedes it in classic. Below 64 columns Hermes drops the lower
 * rule and the arrow, independently of the panel's vertical budget. */
export function hasPromptFooter(rows: readonly string[], agent = 'hermes'): boolean {
  if (agent !== 'hermes') return rows.at(-1) === consentFooter || /^(?:⚠|\?) ❯$/u.test(rows.at(-3) ?? '');
  return rows.at(-1)?.trimEnd() === consentFooter || rows.slice(-3).some(row => marker.test(row.trimEnd()));
}

export function incompleteMenu(rows: readonly string[]): boolean {
  if (hasPromptFooter(rows)) return true;
  // During a repaint the last row may be inside the panel or its controls.
  // Do not offer an embedded numbered list to the generic chooser reader.
  const last = rows.at(-1)?.trimEnd() ?? '';
  if (roof.test(last) || labelled.test(last)) return true;
  // A later composer supersedes quoted panels, including copies of their
  // controls. The generic numbered reader would still see a focused choice.
  if (last.startsWith(' ☤ ') && rows.some(row => /^│ +❯ (?:\[[ x]\] )?(?:\d\.|\[\d+\]) .*│\s*$/u.test(row))) return true;
  let i = rows.length - 1;
  while (i >= 0 && i >= rows.length - 5 && !side.test(rows[i]!.trimEnd()) && !base.test(rows[i]!.trimEnd())) i--;
  if (i < 0 || i < rows.length - 5) return false;
  if (base.test(rows[i]!.trimEnd())) i--;
  while (i >= 0 && side.test(rows[i]!.trimEnd())) i--;
  return i < 0 || roof.test(rows[i]!.trimEnd()) || labelled.test(rows[i]!.trimEnd());
}

function plain(s: CellStyle): boolean {
  return s.fg !== null && !s.dim && !s.inverse;
}

const edge = (s: CellStyle) => plain(s) && s.fg === BRONZE && !s.bold && !s.italic;
const italic = (s: CellStyle) => plain(s) && s.italic && !s.bold;
const strong = (s: CellStyle) => plain(s) && s.bold && !s.italic;
const focus = (s: CellStyle) => strong(s) && s.fg === '#ffd700';

export function content(line: StyledLine): string {
  return line.text.slice(2, -2).trimEnd();
}

/** Check only the written content. Hermes can skip the space before a
 * number and the padding before the right border with a cursor movement. */
export function painted(line: StyledLine, kind: 'command' | 'strong' | 'choice' | 'selected'): boolean {
  const text = content(line);
  if (!text.trim()) return false;
  const from = 2 + text.length - text.trimStart().length;
  return ink(line, from, 2 + text.length, kind === 'command' ? italic :
    kind === 'strong' ? strong : kind === 'selected' ? focus : s => plain(s) && !s.bold && !s.italic);
}

function paintedSide(row: StyledLine): boolean {
  return !row.wrapped && side.test(row.text) && ink(row, 0, 1, edge) &&
    ink(row, row.text.length - 1, row.text.length, edge);
}

function inlineTitle(row: StyledLine): boolean {
  return labelled.test(row.text) && ink(row, 0, 2, edge) && ink(row, 3, 4, focus) &&
    ink(row, row.text.length - 2, row.text.length, edge);
}

/** An ordinary reply also ends with a rule. Only a question title or
 * focused numbered choices can displace an editor during a repaint. */
export function panelAbove(lines: readonly StyledLine[], end: number): number | undefined {
  let i = end - 1;
  if (countdown.test(lines[i]?.text ?? '')) i--;
  while (lines[i]?.text === '') i--;
  if (base.test(lines[i]?.text ?? '') && colour(lines[i]!, BRONZE)) i--;
  let choices = 0;
  let selected = 0;
  while (i >= 0 && paintedSide(lines[i]!)) {
    const row = lines[i--]!;
    const option = /^(?: {2})?(❯ | {2})(?:\[[ x]\] )?(?:\d\.|\[\d+\]) \S/u.exec(content(row));
    if (option && painted(row, option[1] === '❯ ' ? 'selected' : 'choice')) {
      choices++;
      if (option[1] === '❯ ') selected++;
    }
  }
  const head = lines[i];
  if (head && inlineTitle(head)) return i;
  const title = lines[i + 1];
  if (head && roof.test(head.text) && colour(head, BRONZE) && title && paintedSide(title) &&
      painted(title, 'strong')) return i;
  if (choices >= 2 && selected === 1) return i + 1;
}

/** A number immediately acts on a menu. Only a deliberate key
 * should reach it, including between the panel and footer repaints. */
export function keysOnly(rows: readonly string[], styles: () => readonly StyledLine[]): boolean {
  if (!rows.slice(-3).some(row => marker.test(row) || side.test(row) || base.test(row) || labelled.test(row))) return false;
  const lines = styles();
  if (panelAbove(lines, lines.length) !== undefined) return true;
  return lines.slice(-3).some(line => marker.test(line.text) && ink(line, 0, 1, italic) &&
    (/^[⚠?](?: ❯)?$/u.test(line.text) || lines.slice(-9).some(row => base.test(row.text) && colour(row, BRONZE))));
}

function hiddenCaption(line: StyledLine): boolean {
  return line.spans.length === 0 && line.text === '[reasoning hidden: 1 line]';
}

function controls(lines: readonly StyledLine[]) {
  const end = lines.length - 1;
  const classic = !lines[end]!.text.startsWith(' ☤ ');
  const last = classic ? end : end - 1;
  const narrow = marker.test(lines[last]?.text ?? '');
  const input = narrow ? last : last - 1;
  const prompt = lines[input];
  const status = lines[classic ? input - 2 : end];
  const hint = input - (classic ? 3 : 2);
  const help = lines[hint];
  if (!help || !prompt || !status || !marker.test(prompt.text) || !paintedStatus(status) ||
      !lines[input - 1]?.text || lines.slice(hint).some(line => line.wrapped)) return;
  const symbol = prompt.text[0]!;
  const prefix = narrow ? symbol : symbol + ' ❯';
  if ((narrow && prompt.text.startsWith(symbol + ' ❯')) || (prompt.text !== prefix && !prompt.text.startsWith(prefix + ' ')) ||
      !ink(prompt, 0, prefix.length, italic)) return;
  if (!narrow) {
    const rule = lines[input + 1]!;
    if (!/^─{4,}$/u.test(rule.text) || !colour(rule, classic ? BRONZE : GREY)) return;
  }
  const rule = lines[input - 1]!;
  if (classic) {
    if (!/^─{4,}$/u.test(rule.text) || !colour(rule, BRONZE)) return;
  } else if (!hiddenCaption(rule) && !(rule.text.startsWith('──') && ink(rule, 0, 2, s => s.fg === GREY))) return;
  const timer = countdown.exec(help.text);
  const until = timer?.index ?? help.text.length;
  if ((!timer && symbol !== '?') || !/^ {2}\S/u.test(help.text) || !ink(help, 2, until, italic) ||
      (timer && !ink(help, until + 2, help.text.length, edge))) return;
  // The changing caption is below the hint in modern mode. Classic can
  // draw a spinner above the hint instead. The filtered wait sees a marker
  // in place of the caption, with the same control rows either side.
  let gap = hint - 1;
  let visibleEnd = classic ? end : hint;
  const previous = lines[gap];
  if (classic && previous?.text && ((/^ {2}\S/u.test(previous.text) && ink(previous, 2, previous.text.length, italic)) ||
      hiddenCaption(previous))) {
    visibleEnd = --gap;
  }
  const tight = lines[gap]?.text !== '';
  if (tight && (symbol !== '⚠' || prompt.text !== prefix)) return;
  // After a resize the box can stay at the top while the controls move down.
  // Only empty rows may separate the two.
  while (lines[gap]?.text === '') gap--;
  return { bottom: gap, tight, hint, end: visibleEnd, clarify: symbol === '?', placeholder: prompt.text !== prefix };
}

/** The timed controls can crowd out the separator and even the bottom
 * border. In that case the box must start at the top of the viewport. */
export function panel(lines: readonly StyledLine[]) {
  const footer = controls(lines);
  if (!footer) return;
  const floor = lines[footer.bottom];
  const clipped = !floor || !base.test(floor.text);
  if (clipped && !footer.tight) return;
  if (!clipped && (floor.wrapped || !colour(floor, BRONZE))) return;
  const bottom = clipped ? footer.bottom + 1 : footer.bottom;
  const width = clipped ? lines[0]!.text.length : floor.text.length;
  let first = bottom;
  while (first > 0 && side.test(lines[first - 1]!.text)) {
    const row = lines[--first]!;
    if (!paintedSide(row) || stringWidth(row.text) !== width) return;
  }
  if (first === bottom && !clipped) return;
  const top = first - 1;
  if (footer.tight && bottom > 0 && top !== 0) return;
  const head = lines[top];
  if (head && (head.wrapped || stringWidth(head.text) !== width)) return;
  // A filtered wait can see one marker instead of the unreadable box.
  const hidden = clipped && bottom === 1 && head?.spans.length === 0 && /^\[reasoning hidden: \d+ lines?\]$/u.test(head.text);
  if (footer.clarify) {
    if (!head || !inlineTitle(head)) return;
  } else if (head && !hidden && (!roof.test(head.text) || !colour(head, BRONZE))) return;
  return { ...footer, bottom, clipped, first, top };
}
