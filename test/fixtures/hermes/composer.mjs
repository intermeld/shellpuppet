import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const [input, state, paintMode] = process.argv.slice(2);
const busy = state === 'busy' || state === 'finishing' || state === 'busy-resized';
const frames = {
  'cold-welcome': ['cold-welcome.ansi', 23],
  'welcome-long': ['welcome-long-129.ansi', 23],
  'post-turn-clipped': ['post-turn-clipped-99.ansi', 33],
  'post-turn-review': ['post-turn-review-112.ansi', 24],
  'initial-top-112': ['initial-top-112.ansi', 3],
  'initial-transcript-112': ['initial-transcript-112.ansi', 11],
};
const [fixture, inputRow] = frames[state] ?? [busy ? 'busy.ansi' : 'welcome.ansi', 35];
let screen = readFileSync(new URL(fixture, import.meta.url), 'utf8');
let column = busy ? 4 : 2;
let body = '';

process.stdin.setRawMode(true);
process.stdin.on('data', bytes => {
  appendFileSync(input, bytes);
  // The PTY may deliver a paste and its submit key in one read.
  for (const part of bytes.toString().split(/([\t\r])/u)) {
    if (part) receive(part);
  }
});
function receive(data) {
  if (data === '\t' && state === 'finishing') {
    // The old turn finished with the unsubmitted text still in the idle composer.
    screen = readFileSync(new URL('welcome.ansi', import.meta.url), 'utf8');
    column = 2;
    const repaint = () => process.stdout.write('\x1b[2J\x1b[H' + screen + '\x1b[35;3H\x1b[0m\x1b[K' + body);
    if (paintMode === '--slow-finishing-paint') setTimeout(repaint, 750);
    else repaint();
    return;
  }
  if (data === '\t' || data === '\r') {
    body = '';
    // These recordings start on a blank terminal. Erase the old draft before replaying one.
    process.stdout.write('\x1b[2J\x1b[H' + screen);
    return;
  }
  body += data;
  process.stdout.write('\x1b[' + inputRow + ';' + (column + 1) + 'H\x1b[0m\x1b[K' + body);
}
if (state === 'busy-resized' || paintMode === '--wait-for-paint') {
  if (paintMode === '--wait-for-paint') writeFileSync(input + '.armed', '');
  const start = setInterval(() => {
    if (!existsSync(input + '.start')) return;
    clearInterval(start);
    process.stdout.write('\x1b[H' + screen);
  }, 20);
} else process.stdout.write('\x1b[H' + screen);
