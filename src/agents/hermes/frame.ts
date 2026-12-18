import type { CellStyle, StyledLine } from '../../core/renderer.js';
import { stringWidth } from '../../core/stringWidth.js';

export const GOLD = '#ffbf00';
export const CREAM = '#fff8dc';
const GREY = '#8b8682';
const hints = new Set([
  'Set a reminder or schedule a recurring task',
  "Summarize what's in this folder",
  'Draft a reply to the last email in my inbox',
  'Plan a feature, then build it step by step',
  'Explain this error and how to fix it',
  'Ask anything, or type / for commands…',
  'Find and fix a failing test',
  'Research this topic and write me a brief',
  'What changed in this repo recently?',
  'Turn these notes into a to-do list',
  'Type / to browse commands, or Ctrl+P for the palette',
]);
export const busyHint = '☤ ❯ type to redirect this turn · Tab queues it for after';
const legacyActivity = String.raw`(?:updated \d+ memor(?:y|ies)|ran \d+ commands?|called \d+ tools?|(?:edited|read) \d+ files?|searched \d+ paths?)`;

function counted(noun: string): string {
  const plural = noun === 'memory' ? 'memories' : noun + 's';
  return String.raw`(?:1 ${noun}|(?:[2-9]|[1-9]\d+) ${plural})`;
}

// The collector prints each noun once, in first-seen order (at most three nouns).
// A legacy singleton already has its own branch. Requiring its comma here keeps
// repeated groups unambiguous and preserves the counts accepted on older screens.
function nounList(nouns: readonly string[], legacySingleton?: string): string {
  const choices = nouns.map(noun => {
    const rest = nouns.filter(other => other !== noun);
    if (!rest.length) return counted(noun);
    const next = ', ' + nounList(rest);
    return counted(noun) + (noun === legacySingleton ? next : `(?:${next})?`);
  });
  return '(?:' + choices.join('|') + ')';
}

const activity = '(?:' + [
  legacyActivity,
  String.raw`edited ${counted('file')} (?:\+0 -[1-9]\d*|\+[1-9]\d* -(?:0|[1-9]\d*))`,
  'read ' + nounList(['file', 'page', 'skill'], 'file'),
  'ran ' + nounList(['command', 'script'], 'command'),
  'updated ' + nounList(['memory', 'task list', 'skill'], 'memory'),
  '(?:searched the web|searched sessions|listed skills) ' + counted('time'),
  'browsed ' + counted('page'),
  'delegated ' + counted('task'),
].join('|') + ')';
export const summary = new RegExp(String.raw`^─ (?:\d+m)?\d+(?:\.\d+)?s · (?:${activity} · )*(?:\+\d+ more · )?\d{1,2}:\d{2} [AP]M$`, 'u');
const plainRule = /^─{4,}$/u;
const reviewPrefix = '  💾 Self-improvement review: ';
const skillChange = String.raw`Skill '[\w.-]+' (?:created|patched|written)(?: \([\w./-]+\))?`;
const skillReview = new RegExp('^' + reviewPrefix + skillChange + '(?: · ' + skillChange + ')*$', 'u');
const labelledRule = /^(─{4,} )(\S.*?) (─)$/u;
const spinner = /^── [⠀-⣿] .+ ─{3,}/u;
const gauge = /(?<= · )\[[█░]{10}\]/u;
const duration = String.raw`(?:\d+h(?: \d+m)?|\d+m(?: \d+s)?|\d+(?:\.\d+)?s)`;
const compactDuration = String.raw`(?:${duration}|\d+\.\dd)`;
const frozenDuration = String.raw`(?:${duration}|\d+d \d+h \d+m|\d+h \d+m \d+s)`;
const initialFooter = new RegExp(String.raw`^ ☤ \S+ · ctx -- · \[░{10}\] -- · (?:○ cold · )?${duration} · ⏲ ${duration} · .+ {2}/ commands · @ files · ! shell$`, 'u');
const usage = /^ ☤ \S+ · ~?\d+(?:\.\d+)?[KM]?\/\d+(?:\.\d+)?[KM]? pinned · \[[░█]{10}\] ~?\d+% · (?<detail>◎ \d+(?:\.\d+)?% · (?<cold>○ cold · )?)?◷ \d+(?:\.\d+)?s · ↑ \d+ t\/s · /u;
const idleTime = new RegExp(`^ · ⏲ ${frozenDuration} · ✓ ${compactDuration}(?= · |$)`, 'u');
// Clipping can stop inside the duration or after its following separator.
const secondsPrefix = String.raw`[0-5]?\ds?`;
const clippedClock = [
  String.raw`\d+(?:s|\.\d*|\.\d+s)?`,
  String.raw`\d+m(?: ${secondsPrefix})?`,
  String.raw`\d+h(?: \d+(?:m(?: ${secondsPrefix})?)?)?`,
  String.raw`\d+d(?: \d+(?:h(?: \d+m?)?)?)?`,
  `${frozenDuration} (?:·.*)?`,
].join('|');
const clippedIdleTime = new RegExp(String.raw`^ · ⏲(?: (?:${clippedClock}))?\.\.\.$`, 'u');
const busyClock = '^' + duration + ' · ⏱ ' + duration;
const busyTime = new RegExp(busyClock + '(?: +enter interrupt · tab queue · ctrl\\+c stop)?$', 'u');
const compactBusyTime = new RegExp(busyClock + '(?: · …[^\\s·]+)?$', 'u');
const idleGaugeColours = new Set(['#8fbc8f', '#ffd700', '#ff8c00', '#ff6b6b']);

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

export function completed(line: StyledLine | undefined): boolean {
  return !!line && summary.test(line.text) && ink(line, 0, line.text.length, s => s.dim && s.fg === null);
}

function isSummary(row: StyledLine | string | undefined): boolean {
  return typeof row === 'string' ? summary.test(row) : completed(row);
}

/** A completed summary may be followed by one soft-wrapped skill review. */
export function summaryBefore(lines: readonly (StyledLine | string)[], top: number, cols = 0): number {
  if (isSummary(lines[top - 1])) return top - 1;
  const parts: string[] = [];
  for (let i = top - 1; i > 0; i--) {
    const row = lines[i]!;
    const text = typeof row === 'string' ? row : row.text;
    if (typeof row !== 'string' && !colour(row, null)) break;
    // Text-only snapshots lack wrap flags. A continued skill record fills the
    // preceding row, except for a single trimmed space between its fields.
    const padding = !parts.length ? 0 : typeof row === 'string' ? cols - stringWidth(text) : row.wrapPadding ?? 0;
    if (padding < 0 || padding > 1) break;
    parts.push(text + ' '.repeat(padding));
    if (typeof row === 'string' ? !text.startsWith(reviewPrefix) : row.wrapped) continue;
    const previous = lines[i - 1]!;
    if (typeof previous !== 'string' && previous.wrapped) break;
    if (isSummary(previous) && skillReview.test(parts.reverse().join(''))) return i - 1;
    break;
  }
  return -1;
}

function footerKind(text: string): 'initial' | 'idle' | 'busy' | 'clipped' | undefined {
  if (initialFooter.test(text)) return 'initial';
  // Hermes paints the gauge before its frozen clock. The fields between them
  // vary, and the width-limited footer can cut off the clock or idle marker.
  const bar = gauge.exec(text);
  if (text.startsWith(' ☤ ') && bar) {
    const clock = text.indexOf(' · ⏲', bar.index + bar[0].length);
    if (clock >= 0) {
      const tail = text.slice(clock);
      if (text.endsWith('...') ? clippedIdleTime.test(tail) : idleTime.test(tail)) return 'idle';
    } else if (text.endsWith('...') && !/[⏲⏱✓]/u.test(text.slice(bar.index + bar[0].length))) {
      // At narrower widths even the clock's glyph may be clipped away.
      return 'clipped';
    }
  }
  const prefix = usage.exec(text);
  if (prefix) {
    const time = text.slice(prefix[0].length);
    if (!prefix.groups?.detail) return compactBusyTime.test(time) ? 'busy' : undefined;
    if (!prefix.groups.cold && busyTime.test(time)) return 'busy';
  }
  if (/^ ☤ \S+ · ctx -- · \[░{10}\] -- · \d+[smh] · ⏱ \d+s +enter interrupt · tab queue · ctrl\+c stop$/u.test(text)) return 'busy';
}

/** Text-only callers can recognise the recorded phrases within the full idle frame. */
export function readyScreen(screen: string): boolean {
  const rows = screen.trimEnd().split('\n').map(row => row.trimEnd());
  const [top, input, bottom, footer] = rows.slice(-4);
  if (!top || !(plainRule.test(top) || labelledRule.test(top)) || !input ||
      !(input.startsWith('❯ ') && hints.has(input.slice(2))) ||
      !bottom || !plainRule.test(bottom) || bottom.length !== top.length || !footer) return false;
  const kind = footerKind(footer);
  return kind === 'initial' || (kind === 'idle' && summaryBefore(rows, rows.length - 4, bottom.length + 1) >= 0);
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

export interface Composer { top: number; first: number; bottom: number; busy: boolean; idle: boolean; initial: boolean }

export function draftInk(s: CellStyle, busy: boolean): boolean {
  return (s.fg === null || (!busy && s.fg === CREAM)) && !s.bold && !s.dim && !s.italic && !s.inverse;
}

export function idleHint(line: StyledLine): boolean {
  return ['#888888', '#b8860b'].some(fg => ink(line, 2, line.text.length,
    s => s.fg === fg && s.italic && !s.bold && !s.dim && !s.inverse));
}

export function paintedFooter(footer: StyledLine, edge: StyledLine): ReturnType<typeof footerKind> {
  if (!plainRule.test(edge.text) || !colour(edge, GREY)) return;
  const { text } = footer;
  const kind = footerKind(text);
  const bar = gauge.exec(text);
  if (!kind || !bar) return;
  if ((kind === 'idle' || kind === 'clipped') && footer.wrapped) return;
  if (text.endsWith('...')) {
    // The clipped footer can use one terminal cell fewer than the rules.
    const width = stringWidth(text);
    if ((kind === 'idle' || kind === 'clipped') && (width === edge.text.length || width === edge.text.length - 1) &&
        colour(footer, GREY)) return kind;
    return;
  }
  const modelEnd = kind === 'idle' ? 4 : text.indexOf(' · ');
  if (!ink(footer, 1, 2, s => s.fg === '#c0c0c0') ||
      !ink(footer, 3, modelEnd, s => s.fg === '#ffd700' && s.bold) ||
      !ink(footer, bar.index, bar.index + bar[0].length, s => s.fg === '#8a7a4a' ||
        (s.bold && (kind === 'idle' ? idleGaugeColours.has(s.fg ?? '') : s.fg === '#8fbc8f')))) return;
  return kind;
}

export function composer(lines: readonly StyledLine[], allowClippedBeforeClock = false): Composer | undefined {
  let foot = lines.length - 1;
  while (foot >= 0 && lines[foot]!.text.trim() === '') foot--;
  const edge = lines[foot - 1];
  if (!edge) return;
  const kind = paintedFooter(lines[foot]!, edge);
  if (!kind || (kind === 'clipped' && !allowClippedBeforeClock) || (foot !== lines.length - 1 && kind !== 'initial')) return;
  let first = foot - 2;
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
  if (kind === 'busy' && spinning(rule) && /^☤ ❯(?: |$)/u.test(head.text) && ink(head, 0, 3, s => s.fg === '#b8860b' && s.italic)) {
    return { top, first, bottom: foot - 1, busy: true, idle: false, initial: false };
  }
  if (kind === 'busy' || !upperRule(rule) || rule.text.length !== edge.text.length ||
      !/^❯(?: |$)/u.test(head.text) || !ink(head, 0, 1, s => s.fg === CREAM && !s.bold && !s.italic)) return;
  if (kind !== 'initial' && (summaryBefore(lines, top) < 0 || (head.text.length > 2 &&
      !idleHint(head) && !ink(head, 2, head.text.length, s => draftInk(s, false))))) return;
  return { top, first, bottom: foot - 1, busy: false, idle: true, initial: kind === 'initial' };
}
