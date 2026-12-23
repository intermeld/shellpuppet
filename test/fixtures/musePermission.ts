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
