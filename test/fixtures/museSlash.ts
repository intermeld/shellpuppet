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
