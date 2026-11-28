import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2];
const inputFile = process.argv[3];
const readSignal = process.argv[4];
const capture = mode === 'draft' ? 'claude-prompt-typed'
  : mode === 'queueing' ? 'claude-thinking' : 'claude-answered';
const initialScreen = fs.readFileSync(path.join(here, 'reasoning', `${capture}.ansi`));
const acceptance = mode.startsWith('acceptance-');
if (acceptance) {
  // The launcher uses the default grid. Replay the captured layout after the
  // driver has set its measured size, and only when the programme is ready.
  const start = setInterval(() => {
    if (!fs.existsSync(inputFile + '.start')) return;
    clearInterval(start);
    process.stdout.write(initialScreen);
  }, 20);
} else process.stdout.write(initialScreen);
process.stdin.setRawMode?.(true);
process.stdin.resume();
let draft = '';
let paintTimer;
let waited = false;
let submits = 0;

function paintDraft() {
  process.stdout.write('\x1b[2J\x1b[H');
  process.stdout.write(initialScreen);
  if (draft) process.stdout.write('\x1b[31;1H\x1b[J❯\u00a0' + draft +
    '\r\n\x1b[0;38;2;136;136;136m' + '─'.repeat(120) + '\x1b[0m');
}

async function readDuringPaste() {
  const state = JSON.parse(fs.readFileSync(path.join(process.env.SHELLPUPPET_HOME, 'daemon.json'), 'utf8'));
  const get = async route => {
    const response = await fetch(`http://127.0.0.1:${state.port}/messages/${route}`, { headers: {
      authorization: 'Bearer ' + state.token, 'x-shellpuppet-session': process.env.SHELLPUPPET_SESSION,
      'x-shellpuppet-session-token': process.env.SHELLPUPPET_SESSION_TOKEN,
    } });
    if (!response.ok) throw new Error(route + ' returned ' + response.status);
    return response.json();
  };
  // The wait-only case leaves the mailbox as the wait returned it. The
  // consuming case also marks the entry read on daemons where a wait peeks.
  const wait = await get('wait?timeoutMs=0');
  if (mode === 'acceptance-wait') await get('inbox');
  fs.writeFileSync(inputFile + '.wait', JSON.stringify({ wait, submits }));
}

function acceptanceInput(data) {
  // SGR press and release reports leave the text alone, even when the PTY
  // coalesces a report and ordinary input in the same read.
  data = data.replace(/\x1b\[<\d+;\d+;\d+[Mm]/g, '');
  if (!data) return;
  const noSignal = mode === 'acceptance-no-signal';
  for (const char of data) {
    if (char === '\r') {
      submits++;
      // The no-signal mode consumes the first paste silently and holds the next one in view.
      const hold = mode === 'acceptance-sticky' || (noSignal && submits > 1);
      const consume = !hold || fs.existsSync(inputFile + '.consume');
      if (consume) draft = '';
      fs.appendFileSync(inputFile + '.decisions', consume ? 'consume\n' : 'ignore\n');
    } else if (char === '\x15') draft = '';
    else draft += char;
  }
  if ((mode === 'acceptance-wait' || mode === 'acceptance-wait-only') && !waited && draft.includes('session_inbox')) {
    waited = true;
    void readDuringPaste().catch(error => fs.writeFileSync(inputFile + '.wait', JSON.stringify({ error: String(error) })));
  }
  clearTimeout(paintTimer);
  if (mode === 'acceptance-slow-paint' && !draft && data.includes('\r')) {
    process.stdout.write('\x1b[2J\x1b[H' + fs.readFileSync(path.join(here, 'reasoning', 'claude-thinking.ansi')));
  } else if (draft && (mode === 'acceptance-slow-paint' || (noSignal && submits === 0))) {
    paintTimer = setTimeout(paintDraft, 1200);
  } else paintDraft();
}

process.stdin.on('data', (bytes) => {
  fs.appendFileSync(inputFile, bytes);
  fs.appendFileSync(`${inputFile}.events`, `${JSON.stringify({ data: bytes.toString(), at: Date.now() })}\n`);
  if (acceptance) return acceptanceInput(bytes.toString());
  if (mode === 'unpainted') {
    if (bytes.toString() !== '\r') draft += bytes.toString();
    process.stdout.write('\x1b[2J\x1b[H' + initialScreen);
    return;
  }
  if (mode === 'withhold' || mode === 'delayed' || mode === 'editor') {
    for (const ch of bytes.toString()) {
      if (ch === '\r') {
        if (mode !== 'withhold' || fs.existsSync(inputFile + '.accept')) draft = '';
      } else if (ch === '\x15') draft = '';
      else if (ch === '\x7f') draft = draft.slice(0, -1);
      else draft += ch;
    }
    if (mode === 'delayed') {
      if (!draft) process.stdout.write('\x1b[2J\x1b[H' +
        fs.readFileSync(path.join(here, 'reasoning', 'claude-thinking.ansi')));
      return;
    }
    if (!draft) process.stdout.write('\x1b[2J\x1b[H' + initialScreen);
    else process.stdout.write('\x1b[31;1H\x1b[J❯\u00a0' + draft + '\r\n' +
      '\x1b[0;38;2;136;136;136m' + '─'.repeat(120) + '\x1b[0m');
    return;
  }
  if (mode !== 'ready' && mode !== 'queueing' && mode !== 'mouse-ready') return;
  const data = mode === 'mouse-ready'
    ? bytes.toString().replace(/\x1b\[<\d+;\d+;\d+[Mm]/g, '') : bytes.toString();
  if (data === '') return;
  if (mode === 'queueing') {
    if (data === '\r') {
      process.stdout.write('\x1b[2J\x1b[H');
      process.stdout.write(initialScreen);
    } else {
      process.stdout.write('\x1b[31;1H\x1b[2K❯\u00a0' + data);
    }
    return;
  }
  if (data === '\r' || data === '\x15') {
    process.stdout.write('\x1b[2J\x1b[H');
    process.stdout.write(initialScreen);
  } else {
    process.stdout.write('\x1b[31;1H\x1b[J❯\u00a0' + data + '\r\n' +
      '\x1b[0;38;2;136;136;136m' + '─'.repeat(120) + '\x1b[0m');
  }
});

let read = false;
setInterval(async () => {
  if (read || !fs.existsSync(readSignal)) return;
  read = true;
  const state = JSON.parse(fs.readFileSync(path.join(process.env.SHELLPUPPET_HOME, 'daemon.json'), 'utf8'));
  const limit = fs.readFileSync(readSignal, 'utf8') === 'read-one' ? '?limit=1' : '';
  const response = await fetch(`http://127.0.0.1:${state.port}/messages/inbox${limit}`, {
    headers: {
      authorization: `Bearer ${state.token}`,
      'x-shellpuppet-session': process.env.SHELLPUPPET_SESSION,
      'x-shellpuppet-session-token': process.env.SHELLPUPPET_SESSION_TOKEN,
    },
  });
  fs.writeFileSync(`${readSignal}.result`, JSON.stringify(await response.json()));
}, 50).unref();
