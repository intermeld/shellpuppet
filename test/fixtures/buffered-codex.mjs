import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const [mode, file] = process.argv.slice(2);
const clear = '\x1b[2J\x1b[H';
const idle = clear + '› \x1b[2mAsk Codex to do anything\x1b[0m';
const busy = clear + readFileSync(new URL('./reasoning/codex-working.ansi', import.meta.url), 'utf8');
let buffered = '';
let ignored = false;
let working = false;
const startTurn = () => { working = true; process.stdout.write(busy); };

process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  appendFileSync(file, chunk);
  for (const char of chunk) {
    if (char !== '\r') buffered += char;
    else if (!ignored) { ignored = true; startTurn(); }
    else {
      appendFileSync(file + '.consumed', buffered + '\n');
      buffered = '';
    }
  }
  if (!working && mode === 'codex-visible') process.stdout.write(clear + '› ' + buffered);
});
process.stdout.write(idle);
const timer = setInterval(() => {
  if (!working && existsSync(file + '.busy')) startTurn();
  if (working && existsSync(file + '.idle')) {
    clearInterval(timer);
    process.stdout.write(idle);
  }
}, 20);
