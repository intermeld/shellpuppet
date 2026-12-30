import { ink } from './opencodeMimoFrames.js';

/** Synthetic frames with independently positioned text, scroll tracks and carets. */
function paint(above: string[], input: string[], below: string[], x: number) {
  return '\x1b[2J\x1b[H' + [...above, ...input, ...below].join('\r\n') +
    '\x1b[' + (above.length + input.length) + ';' + (x + 1) + 'H';
}

const status = ' Sample Model · ctx ░░░░ 6% · example';
export function qoderBox(cols: number, pieces: string[], options: { header?: string[]; footer?: string; title?: boolean;
  x?: number; theme?: string; mixed?: boolean; reset?: boolean; hidden?: boolean | 'missing' | 'misplaced' } = {}) {
  const { header = [' ▪ Last response', ' Default Shift+Tab to Edit'], footer = status,
    title, theme = '149;148;144', mixed, hidden } = options;
  const edge = ink(theme, '─'.repeat(cols));
  const top = title ? ink(theme, '─'.repeat(cols - 12)) + ink('18;120;60', ' Section ') +
    (options.reset ? '─' : ink(theme, '─')) + ink(mixed ? '31;10;80' : theme, '──') : edge;
  const input = pieces.map((piece, i) => (i ? '   ' : ' > ') + (piece ? ink('238;238;235', piece) :
    ink('149;149;143', '  Type your message or @path/to/file')));
  const caret = '\x1b[38;2;0;0;0;48;2;238;238;235m';
  if (hidden === true) input[input.length - 1] += caret + ' \x1b[0m';
  if (hidden === 'misplaced') input[0] = ' > ' + caret + pieces[0]![0] + '\x1b[0m' + ink('238;238;235', pieces[0]!.slice(1));
  return paint([...header, top], input, [edge, footer], options.x ?? 3 + pieces.at(-1)!.length) +
    (hidden ? '\x1b[?25l' : '');
}

export function grokBox(cols: number, pieces: string[], options: { bar?: string; marker?: boolean;
  above?: string[]; below?: string[]; x?: number } = {}) {
  const { bar, marker = true, above = ['     > First request', '     A reply', '     Worked for 3s', ''],
    below = ['  Grok sample █░░ 5%', '  Enter:send  │  Shift+Tab:mode'.padEnd(cols - 11) + '[unified]'] } = options;
  const input = pieces.map((piece, i) => (i || !marker ? '  │   ' : '  │ > ') +
    piece.padEnd(cols - (bar ? 11 : 9)) + (bar ? bar[i] + ' ' : '') + '│');
  const caption = ' Grok sample · review ─┘';
  return paint([...above, '  ┌' + '─'.repeat(cols - 6) + '┐'], input,
    ['  └' + '─'.repeat(cols - 5 - caption.length) + caption, ...below], options.x ?? 6 + pieces.at(-1)!.length);
}

export function paragraphs(lengths: number[]) {
  return lengths.map((length, i) => ('Strawberries grow well in raised beds. '.repeat(4)).slice(0, length - 2).trimEnd()
    .padEnd(length - 2, '.') + '.' + (i % 10));
}

export function welcome(cols: number, height: number, pieces: string[], bar?: string) {
  const above = [...Array<string>(height - pieces.length - 10).fill(''), '  Sample project', '', '',
    '   Tip: Open a new example.', ''];
  const channel = 'Grok Build  9.5.2 [unified]';
  const below = ['', '  example v  Local v'.padEnd(cols - 2 - channel.length) + channel, ''];
  return grokBox(cols, pieces, { above, below, bar });
}
