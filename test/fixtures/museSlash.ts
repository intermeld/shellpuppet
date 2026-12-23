/** Muse Code 1.5.1 cell runs. Filling the last column makes xterm mark
 * the following row as wrapped, even across the Voice rules. */
export function museSlash(draft: string, {
  cols = 80, rows = 24, commands = ['/status'], selected = 0, clipped = false,
  description = 'Inspect the current example', above = false,
}: { cols?: number; rows?: number; commands?: string[]; selected?: number;
  clipped?: boolean; description?: string; above?: boolean } = {}) {
  const rule = '\x1b[0;2;38;5;242m';
  const label = '\x1b[0;38;5;246m';
  const gap = '\x1b[0;38;5;242m  ';
  const title = 'Voice input (Alt+V to start)';
  const wide = cols === 120 && rows === 40 && !clipped;
  const top = wide ? 25 : rows - (above ? 0 : commands.length) - (clipped ? 1 : 3);
  const colour = commands.includes(draft) ? 75 : 252;
  const width = Math.max(0, ...commands.map(command => command.length));
  const choices = commands.map((command, i) => {
    const ink = i === selected ? '\x1b[1;38;5;75m' : '\x1b[38;5;252m';
    const token = i === selected ? command + gap + ' '.repeat(width - command.length) : command.padEnd(width + 2);
    return gap + ink + token + label + description.padEnd(cols - width - 4);
  });
  const voice = rule + '── ' + label + title + rule + ' ' + '─'.repeat(cols - title.length - 4);
  const bottom = clipped ? '' : rule + '─'.repeat(cols);
  const caret = '\x1b[0m\x1b[?25h\x1b[' + (top + 1) + ';' + (draft.length + 3) + 'H';
  // A single choice at 80x24 and the Voice rule at 120x40 follow
  // margin-filled blanks. The seven-row list starts on a fresh row.
  const blanks = wide || (above && commands.length === 1) ? 2 : 0;
  const first = top - (above ? commands.length : 0) - blanks;
  const start = '\x1b[2J\x1b[' + first + ';1H' + ' '.repeat(cols * blanks);
  if (above) {
    return start + choices.join('') + voice + '\x1b[0;38;5;75m❯ \x1b[38;5;' + colour + 'm' +
      draft.padEnd(cols - 2) + bottom + '\x1b[0m' + 'Example footer'.padEnd(69) + caret;
  }
  return start + voice +
    '\x1b[0;38;5;75m❯\x1b[0m\x1b[C\x1b[38;5;' + colour + 'm' + draft + '\r\n' +
    choices.join('') + bottom + caret;
}

const colours = {
  rgb: ['38;2;103;108;116', '38;2;138;144;152', '38;2;204;211;219', '38;2;90;160;255'],
  palette: ['38;5;242', '38;5;246', '38;5;252', '38;5;75'],
  ansi: ['90', '37', '97', '94'],
  mono: ['39', '39', '39', '39'],
  shared: ['90', '90', '37', '37'],
} as const;

/** At 80x24 the seven choices occupy rows 12 to 18 above Voice. Only
 * rows 13 and 15 follow a margin fill. One space in row 15 changes ink. */
export function museCompletion(draft: string, mode: keyof typeof colours, above: boolean,
  commands: string[], selected = 0, rows = 24) {
  const [rule, label, body, marker] = colours[mode];
  const paint = (fg: string, text: string, attr = '') => '\x1b[0;' + attr + fg + 'm' + text;
  const width = Math.max(0, ...commands.map(command => command.length));
  const descriptions = ['Set example options', 'Try a different operation', 'Inspect a file',
    'Browse the collection', 'Inspect the current example', 'Stop an example operation', 'Show the remaining example jobs'];
  const choices = commands.map((command, i) => {
    const token = i === selected
      ? paint(marker, command, '1;') + paint(rule, ' '.repeat(width + 2 - command.length))
      : paint(body, command.padEnd(width + 2));
    const wrap = commands.length === 7 && (i === 0 || i === 2);
    const description = descriptions[i]!;
    const detail = i === 3 ? paint(label, description.slice(0, 10)) + paint(marker, ' ') + paint(label, description.slice(11))
      : paint(label, wrap ? description.padEnd(80 - width - 4) : description);
    return paint(rule, '  ') + token + detail + (wrap ? '' : '\r\n');
  }).join('');
  const top = rows - 4 - (above ? 0 : commands.length);
  const voice = paint(rule, '── ', '2;') + paint(label, 'Voice input (Alt+V to start)') + paint(rule, ' ' + '─'.repeat(48), '2;');
  const input = paint(marker, '❯ ') + paint(commands.includes(draft) ? marker : body, draft) + '\r\n';
  return '\x1b[2J\x1b[' + (top - (above ? commands.length : 0)) + ';1H' + (above ? choices : '') +
    voice + input + (above ? '' : choices) + paint(rule, '─'.repeat(80), '2;') +
    '\x1b[0m\x1b[?25h\x1b[' + (top + 1) + ';' + (draft.length + 3) + 'H';
}
