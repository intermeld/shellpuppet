import { readFileSync } from 'node:fs';

/** Two drawings of the same synthetic command, with only the argument list visible. */
export function omittedMusePermission(cols: 80 | 83): string[] {
  return readFileSync(new URL('./muse-omitted-' + cols + '.txt', import.meta.url), 'utf8').trimEnd().split(/\r?\n/u);
}

/** Use the captured rows at their original widths and slice the same argument list for taller panes. */
export function paintedMusePermission(cols: number, hidden: boolean, compact: boolean) {
  const box = omittedMusePermission(cols === 83 ? 83 : 80);
  const border = box[0]!.slice(0, cols).padEnd(cols, '─');
  let rows: string[];
  if (hidden) {
    rows = box.slice(1, -1);
    if (cols !== 80 && cols !== 83) {
      const argv = rows.slice(3, -3).map(row => row.slice(16)).join('');
      const parts = [];
      for (let start = 0; start < argv.length; start += cols - 16) {
        parts.push((start ? ' '.repeat(16) : '  Current argv: ') + argv.slice(start, start + cols - 16));
      }
      rows.splice(3, rows.length - 6, ...parts);
      const hint = 'ctrl+o view full command';
      rows[1] = '  … 9 command rows omitted'.padEnd(cols - hint.length) + hint;
    }
    if (cols === 83 && !compact) rows[rows.length - 4] += '     ';
    if (!compact) rows.splice(-3, 0, '');
  } else {
    const head = 'inspect ' + 'a'.repeat(58);
    // The two spaces in this argument fill the last two columns at width 80.
    rows = musePermission(cols, head, 'b'.repeat(50) + '  folder');
    if (cols < 100) rows.splice(3, 0, '    --mode quick --check');
    else rows[2] += ' --mode quick --check';
    if (compact) rows = rows.filter(Boolean);
  }
  return [border, ...rows.map((text, i) => (i % 2 === 0) !== compact ? text.padEnd(cols) : text), '─'.repeat(cols)];
}

/** The menu itself wraps at the margin, including inside quoted paths. */
export function musePermission(cols: number, command = 'inspect ' + 'a'.repeat(68) + ' --mode quick',
  argument = 'folder/' + 'b'.repeat(53) + '/file') {
  const wrap = (label: string, value: string) => {
    const width = cols - label.length;
    const rows = [label + value.slice(0, width)];
    for (let start = width; start < value.length; start += width) {
      rows.push(' '.repeat(label.length) + value.slice(start, start + width));
    }
    return rows;
  };
  return ['Would you like to run the following command?', '', ...wrap('  $ ', command),
    '  Stage 1/2', ...wrap('  Current argv: ', JSON.stringify(['inspect', argument])), '',
    '⟩ 1. Allow once (y)', '  2. Always allow (p)', '  3. Abort the entire command (esc)'];
}
