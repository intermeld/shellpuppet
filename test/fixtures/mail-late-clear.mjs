import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const [file] = process.argv.slice(2);
const idle = readFileSync(new URL('reasoning/claude-answered.ansi', import.meta.url), 'utf8');
let draft = '', waitingForClear = false, started = false;
process.stdin.setRawMode(true);
process.stdin.resume();
const paint = () => process.stdout.write('\x1b[2J\x1b[H' + idle + (draft
  ? '\x1b[31;1H\x1b[J❯\u00a0' + draft + '\x1b7\r\n\x1b[0;38;2;136;136;136m' + '─'.repeat(120) + '\x1b[0m\x1b8\x1b[?25h'
  : '\x1b[31;3H'));
process.stdin.on('data', bytes => {
  appendFileSync(file, bytes);
  for (const c of bytes.toString()) {
    if (c === '\r') {
      if (draft.startsWith('[ShellPuppet]')) waitingForClear = true;
      else draft = '';
    } else draft += c;
  }
  paint();
});
setInterval(() => {
  if (!started && existsSync(file + '.start')) { started = true; paint(); }
  if (waitingForClear && existsSync(file + '.dismiss')) {
    waitingForClear = false;
    draft = '';
    paint();
  }
}, 30).unref();
