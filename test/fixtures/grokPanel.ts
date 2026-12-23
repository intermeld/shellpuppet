import { stringWidth } from '../../src/core/stringWidth.js';

/** The divider occupies the final cell of the left pane, even on blank rows. */
export function besidePanel(rows: string[], width: number, title = 'Other work') {
  if (!width) return rows;
  return rows.map((row, i) => {
    const left = ['', '  ' + title, '  │  Example', '  水色', '  1 (•) Ignore'][i] ?? '';
    return left + ' '.repeat(width - stringWidth(left) - 1) + '│' + row;
  });
}

export function sideApproval(command = 'inspect sample', last = 'Allow for this turn') {
  return ['', '     > Check the sample', '', '   ♦ Checking files… 3s', '', '  │',
    '  │  >  Check the sample files', '  │  │ ' + command, '  │  : --details',
    '  │  This operation needs approval.', '  │',
    '  │  2 (•) Yes, proceed', '  │  3 (○) No, reject', '  │    (○) ' + last, '  │',
    '  Sample mode', '  2/3:select  │  Tab:next option  │  Ctrl+f:collapse  │  Ctrl+c:cancel        [unified]', ''];
}

/** One continuous write fills the terminal, including the blank rows. */
export function paintedApproval(cols: number, left: number, command?: string) {
  const body = sideApproval(command);
  return besidePanel([...Array<string>(24 - body.length).fill(''), ...body], left)
    .map(row => row + ' '.repeat(cols - stringWidth(row))).join('');
}

export function sideTurn(cols: number, draft = '') {
  const rule = '─'.repeat(cols - 6);
  return ['', '  │  ♦ Thinking…', '  │  Private intermediate text', '', '     > Review the sample',
    '     The sample passed.', '     Worked for 2s', '', '  ┌' + rule + '┐',
    ('  │ > ' + draft).padEnd(cols - 3) + '│', '  └' + rule + '┘', '',
    '  Shift+Tab:mode  │  Ctrl+x:shortcuts', ''];
}
