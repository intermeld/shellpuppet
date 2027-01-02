import type { CellStyle, StyledLine } from '../../core/renderer.js';
import { stringWidth } from '../../core/stringWidth.js';

export const GOLD = '#ffbf00';
export const CREAM = '#fff8dc';
export const GREY = '#8b8682';
export const BRONZE = '#cd7f32';
export const busyHint = '☤ ❯ type to redirect this turn · Tab queues it for after';
export const summary = /^─ (?:\d+m)?\d+(?:\.\d+)?s · (?:.+ · )?\d{1,2}:\d{2} [AP]M$/u;
const plainRule = /^─{4,}$/u;
const labelledRule = /^(─{4,} )(\S.*?) (─)$/u;
const spinner = /^── [⠀-⣿] .+ ─{3,}/u;
const running = /⏱|enter interrupt/u;
const welcome = 'Welcome to Hermes Agent! Type your message or /help for commands.';

/** Every character in the slice must have a measured style. */
export function ink(line: StyledLine, from: number, to: number, match: (style: CellStyle) => boolean): boolean {
  let end = from;
  for (const span of line.spans) {
    if (span.to <= end) continue;
    if (span.from > end || !match(span)) return false;
    end = span.to;
    if (end >= to) return true;
  }
  return false;
}

export function colour(line: StyledLine, fg: string | null, bold = false): boolean {
  return ink(line, 0, line.text.length, s => s.fg === fg && s.bold === bold && !s.dim && !s.italic && !s.inverse);
}

export function transcriptRule(line: StyledLine | undefined): boolean {
  return !!line && line.text === '─'.repeat(40) && colour(line, GOLD);
}

function boundary(line: StyledLine): boolean {
  return transcriptRule(line) || spinning(line) || /^(?:[?⚠☤] ❯|◆ | {2}Choice \[|❯ )/u.test(line.text) ||
    /(?:\(y\/n\)|\[y\/n\])\s*:?\s*$/iu.test(line.text);
}

export function completed(line: StyledLine | undefined): boolean {
  return !!line && !line.wrapped && summary.test(line.text) && ink(line, 0, line.text.length, s => s.dim && s.fg === null);
}

function turnBefore(lines: readonly StyledLine[], top: number, footer: StyledLine) {
  // The painted greeting, tip and blank row start a new session even when
  // the previous terminal contents are still visible above them.
  const greeting = lines[top - 3];
  if (greeting?.text === welcome && !greeting.wrapped && colour(greeting, CREAM) &&
      lines[top - 1]?.text === '') return { welcome: top - 3 };
  // A compact startup can omit the greeting. Both usage values are still
  // unset, so a shell prompt in the preceding output belongs to the launcher.
  if (/-- · \[░+\] --/u.test(footer.text)) return {};
  for (let i = top - 1; i >= 0; i--) {
    const row = lines[i]!;
    if (row.wrapped) continue;
    if (row.spans[0]?.dim && plainRule.test(row.text)) return;
    if (summary.test(row.text)) return completed(row) && !lines[i + 1]?.wrapped &&
      !lines[i - 1]?.spans[0]?.dim && !lines[i + 1]?.spans[0]?.dim ? { summary: i } : undefined;
    if (!boundary(row)) continue;
    // A failed request leaves one plain line between the echoed turn and the input.
    const error = lines[i + 1];
    const user = lines[i - 1];
    if (i === top - 2 && transcriptRule(row) && error?.text && !error.wrapped && colour(error, null) &&
        user?.text.startsWith('❯ ') && ink(user, 0, 1, s => s.fg === GOLD && s.bold) &&
        transcriptRule(lines[i - 2])) return {};
    return;
  }
  return {};
}

export function readyScreen(screen: string): boolean {
  const [top, input, bottom, footer] = screen.trimEnd().split('\n').slice(-4).map(row => row.trimEnd());
  return !!top && (plainRule.test(top) || labelledRule.test(top)) && !!input?.startsWith('❯ ') &&
    !!bottom && plainRule.test(bottom) && stringWidth(top) === bottom.length &&
    !!footer?.startsWith(' ☤ ') && !running.test(footer);
}

function upperRule(line: StyledLine): boolean {
  if (plainRule.test(line.text)) return colour(line, GREY);
  const m = labelledRule.exec(line.text);
  if (!m) return false;
  const start = m[1]!.length;
  return ink(line, 0, start, s => s.fg === GREY) &&
    ink(line, start, start + m[2]!.length, s => s.fg === '#daa520') &&
    ink(line, line.text.length - 1, line.text.length, s => s.fg === GREY);
}

export function spinning(line: StyledLine | undefined): boolean {
  return !!line && spinner.test(line.text) && ink(line, 0, 2, s => s.fg === GREY) &&
    ink(line, 3, 4, s => s.fg === GOLD && s.bold);
}

export interface Composer {
  top: number;
  first: number;
  bottom: number;
  busy: boolean;
  summary?: number;
  welcome?: number;
}

export function draftInk(s: CellStyle, busy: boolean): boolean {
  return (s.fg === null || (!busy && s.fg === CREAM)) && !s.bold && !s.dim && !s.italic && !s.inverse;
}

export function idleHint(line: StyledLine): boolean {
  return ['#888888', '#b8860b'].some(fg => ink(line, 2, line.text.length,
    s => s.fg === fg && s.italic && !s.bold && !s.dim && !s.inverse));
}

export function paintedStatus(footer: StyledLine): boolean {
  const { text } = footer;
  if (!text.startsWith(' ☤ ') || footer.wrapped) return false;
  const grey = ink(footer, 0, text.length, s => !s.dim && !s.italic && !s.inverse &&
    (s.fg === GREY && !s.bold || s.fg === '#ffd700' && s.bold));
  return grey || (ink(footer, 1, 2, s => s.fg === '#c0c0c0') &&
    ink(footer, 3, 4, s => s.fg === '#ffd700' && s.bold));
}

/** A single slash completion can sit between the lower rule and usage row.
 * Only the exact command in the normal or selected menu colours can bridge that gap. */
export function commandCompletion(line: StyledLine): string | undefined {
  const command = /^ (\/[\w-]+)(?: |$)/u.exec(line.text)?.[1];
  if (!command || line.wrapped) return;
  if (ink(line, 1, 1 + command.length, s => !s.dim && !s.inverse && !s.italic &&
    ((s.bg === '#1a1a2e' && s.fg === CREAM) || (s.bg === '#333355' && s.fg === '#ffd700')))) return command;
}

export function composer(lines: readonly StyledLine[], allowCompletion = false): Composer | undefined {
  let foot = lines.length - 1;
  while (foot > 1 && !lines[foot]!.text.startsWith(' ☤ ')) {
    const line = lines[foot]!;
    if (!line.wrapped && (boundary(line) || completed(line) || /^\s*[╭┌][─━═]/u.test(line.text))) return;
    foot--;
  }
  // The usage row fixes the lower edge. A divider pasted into a draft is text.
  if (foot < 3) return;
  const completion = allowCompletion && commandCompletion(lines[foot - 1]!);
  const bottom = foot - (completion ? 2 : 1);
  const edge = lines[bottom]!;
  const footer = lines[foot]!;
  if (!plainRule.test(edge.text) || !colour(edge, GREY) || !paintedStatus(footer)) return;
  const kind = running.test(footer.text) ? 'busy' : 'idle';
  if ((completion && kind !== 'idle') || lines[foot + 1]?.wrapped) return;
  let first = bottom - 1;
  // Locate the styled upper edge first. Neither a trimmed space nor a
  // double-width glyph changes which rows the two painted rules enclose.
  while (first > 0 && !(kind === 'busy' ? spinning(lines[first - 1]) : upperRule(lines[first - 1]!))) {
    const row = lines[first]!;
    if (!row.text || !ink(row, 0, row.text.length, s => draftInk(s, kind === 'busy'))) return;
    first--;
  }
  const top = first - 1;
  const rule = lines[top];
  const head = lines[first];
  if (!rule || !head) return;
  if (completion && (first !== bottom - 1 || head.text !== '❯ ' + completion)) return;
  if (kind === 'busy' && spinning(rule) && /^☤ ❯(?: |$)/u.test(head.text) && ink(head, 0, 3, s => s.fg === '#b8860b' && s.italic)) {
    return { top, first, bottom, busy: true };
  }
  if (kind === 'busy' || !upperRule(rule) || stringWidth(rule.text) !== edge.text.length ||
      !/^❯(?: |$)/u.test(head.text) || !ink(head, 0, 1, s => s.fg === CREAM && !s.bold && !s.italic)) return;
  if (head.text.length > 2 && !idleHint(head) && !ink(head, 2, head.text.length, s => draftInk(s, false))) return;
  const turn = turnBefore(lines, top, lines[foot]!);
  if (turn) return { top, first, bottom, busy: false, ...turn };
}
