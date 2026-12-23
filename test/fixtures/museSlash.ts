/** Muse Code 1.5.1 cell runs at 80x24. Only the draft ends with CRLF.
 * Writing the rule and each description to the margin makes xterm wrap
 * the draft, any subsequent choices and the closing rule. */
export function museSlash(draft: string, {
  cols = 80, rows = 24, commands = ['/status'], selected = 0, clipped = false,
  description = 'Show current session status',
}: { cols?: number; rows?: number; commands?: string[]; selected?: number;
  clipped?: boolean; description?: string } = {}) {
  const rule = '\x1b[0;2;38;5;242m';
  const label = '\x1b[0;38;5;246m';
  const gap = '\x1b[0;38;5;242m  ';
  const title = 'Voice input (Alt+V to start)';
  const top = rows - commands.length - (clipped ? 1 : 3);
  const colour = commands.includes(draft) ? 75 : 252;
  const choices = commands.map((command, i) => {
    const ink = i === selected ? '\x1b[1;38;5;75m' : '\x1b[38;5;252m';
    return gap + ink + command + gap + label + description.padEnd(cols - command.length - 4);
  });
  return '\x1b[2J\x1b[' + top + ';1H' +
    rule + '── ' + label + title + rule + ' ' + '─'.repeat(cols - title.length - 4) +
    '\x1b[0;38;5;75m❯\x1b[0m\x1b[C\x1b[38;5;' + colour + 'm' + draft + '\r\n' +
    choices.join('') + (clipped ? '' : rule + '─'.repeat(cols)) +
    '\x1b[0m\x1b[?25h\x1b[' + (top + 1) + ';' + (draft.length + 3) + 'H';
}
