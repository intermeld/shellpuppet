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
let submitted = '';
function acceptDraft() {
  if (draft) submitted = draft;
  draft = '';
}
let paintTimer;
let waited = false;
let submits = 0;

function paintDraft(screen = initialScreen) {
  const turn = submitted ? '\x1b7\x1b[7;1H\x1b[2K\x1b[48;2;55;55;55m❯ ' + submitted + '\x1b[0m\x1b8' : '';
  process.stdout.write('\x1b[2J\x1b[H' + screen + turn + (draft ? '\x1b[31;1H\x1b[J❯\u00a0' + draft +
    '\x1b7\r\n\x1b[0;38;2;136;136;136m' + '─'.repeat(120) + '\x1b[0m\x1b8\x1b[?25h' : ''));
}

// The existence of these files signals completion to the other process.
function publish(file, value) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(value));
  fs.renameSync(file + '.tmp', file);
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
  publish(inputFile + '.wait', { wait, submits });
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
      const hold = mode === 'acceptance-sticky';
      const consume = !hold || fs.existsSync(inputFile + '.consume');
      if (consume) acceptDraft();
      fs.appendFileSync(inputFile + '.decisions', consume ? 'consume\n' : 'ignore\n');
    } else if (char === '\x15') draft = '';
    else draft += char;
  }
  if ((mode === 'acceptance-wait' || mode === 'acceptance-wait-only') && !waited && draft.includes('session_inbox')) {
    waited = true;
    void readDuringPaste().catch(error => publish(inputFile + '.wait', { error: String(error) }));
  }
  clearTimeout(paintTimer);
  if (noSignal && !draft && data.includes('\r')) {
    process.stdout.write('\x1b[2J\x1b[H');
    const reveal = setInterval(() => {
      if (fs.existsSync(inputFile + '.reveal')) { clearInterval(reveal); paintDraft(); }
    }, 20);
  } else if (mode === 'acceptance-slow-paint' && !draft && data.includes('\r')) {
    paintDraft(fs.readFileSync(path.join(here, 'reasoning', 'claude-thinking.ansi')));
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
        if (mode !== 'withhold' || fs.existsSync(inputFile + '.accept')) acceptDraft();
      } else if (ch === '\x15') draft = '';
      else if (ch === '\x7f') draft = draft.slice(0, -1);
      else draft += ch;
    }
    if (mode === 'delayed') {
      if (!draft) paintDraft(fs.readFileSync(path.join(here, 'reasoning', 'claude-thinking.ansi')));
      else { clearTimeout(paintTimer); paintTimer = setTimeout(paintDraft, 300); }
      return;
    }
    paintDraft();
    return;
  }
  if (mode !== 'ready' && mode !== 'queueing' && mode !== 'mouse-ready') return;
  const data = mode === 'mouse-ready'
    ? bytes.toString().replace(/\x1b\[<\d+;\d+;\d+[Mm]/g, '') : bytes.toString();
  if (data === '') return;
  for (const ch of data) {
    if (ch === '\r') acceptDraft();
    else if (ch === '\x15') draft = '';
    else draft += ch;
  }
  if (!draft) paintDraft();
  else if (mode === 'queueing') process.stdout.write('\x1b[31;1H\x1b[2K❯\u00a0' + draft);
  else {
    paintDraft();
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
  publish(`${readSignal}.result`, await response.json());
}, 50).unref();
