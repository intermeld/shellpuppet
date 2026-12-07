import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const [mode, file] = process.argv.slice(2);
const clear = '\x1b[2J\x1b[H';
const idle = clear + '› \x1b[2mAsk Codex to do anything\x1b[0m';
const busy = clear + readFileSync(new URL('./reasoning/codex-working.ansi', import.meta.url), 'utf8');
let buffered = '';
let ignored = false;
let working = false;
let transcript = '';
const echoRows = text => '› ' + text.match(new RegExp('.{1,' + (process.stdout.columns - 3) + '}', 'gu')).join('\r\n  ');
const editor = () => clear + transcript + (buffered ? echoRows(buffered) + '\x1b[s\r\n\r\n  ? for shortcuts\x1b[u' : idle.slice(clear.length));
const startTurn = () => { working = true; process.stdout.write(busy); };

process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  appendFileSync(file, chunk);
  for (const char of chunk) {
    if (char === '\x7f') buffered = buffered.slice(0, -1);
    else if (char !== '\r') buffered += char;
    else if (mode === 'codex-echo') {
      transcript = echoRows(buffered) + '\r\n';
      buffered = '';
      if (!ignored) {
        ignored = true;
        working = true;
        process.stdout.write(clear + transcript + '• Working (2s • esc to interrupt)\r\n' + idle.slice(clear.length));
      }
    } else if (!ignored) { ignored = true; startTurn(); }
    else {
      appendFileSync(file + '.consumed', buffered + '\n');
      buffered = '';
    }
  }
  if (!working && mode === 'codex-echo') process.stdout.write(editor());
  if (!working && mode === 'codex-visible') process.stdout.write(clear + '› ' + buffered);
});
process.stdout.write(idle);
const timer = setInterval(() => {
  if (!working && existsSync(file + '.busy')) startTurn();
  if (working && existsSync(file + '.idle')) {
    clearInterval(timer);
    working = false;
    if (mode === 'codex-echo') transcript += '• Done\r\n\r\n\x1b[2m  Worked for 2s • 11:25\x1b[0m\r\n\r\n';
    process.stdout.write(mode === 'codex-echo' ? editor() : idle);
  }
}, 20);
