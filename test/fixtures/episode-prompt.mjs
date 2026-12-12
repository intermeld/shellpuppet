// A child that repaints without receiving input, including on a PTY resize.
const agent = process.argv[2];
let tick = 0;
function paint() {
  const cols = process.stdout.columns;
  const rows = agent === 'claude' ? [
    '─'.repeat(cols - 1),
    ' Accessing workspace:',
    ' /example/workspace',
    '',
    ...(cols < 90 ? [' Do you trust the files in this folder?', ' Review the files before continuing.'] :
      [' Do you trust the files in this folder? Review the files before continuing.']),
    '',
    ' ❯ No, exit',
    '   Yes, I trust this folder',
    '',
    ' Enter to confirm · Esc to cancel',
  ] : [
    '  ┃  △ Permission required',
    '  ┃  $ inspect sample.txt',
    '  ┃   Allow once   Always allow   Reject',
    '  ┃',
    '    ' + ['⠙', '⠹', '⠸'][tick % 3] + ' Waiting ' + String(tick),
  ];
  process.stdout.write('\x1b[2J\x1b[H' + rows.join('\r\n'));
}
process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdin.on('data', () => process.exit(0));
process.stdout.on('resize', paint);
if (agent === 'opencode') setInterval(() => { tick++; paint(); }, 150);
paint();
