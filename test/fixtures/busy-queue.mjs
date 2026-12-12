import { appendFileSync } from 'node:fs';

const input = process.argv[2];
let draft = '';
const queued = [];

function paint() {
  const rows = ['• Working (4s • esc to interrupt)'];
  if (queued.length) rows.push('• Queued follow-up inputs', ...queued.map(line => '  ↳ ' + line),
    '    shift+← edit last queued message');
  rows.push('', '› ' + (draft || '\x1b[2mAsk Codex to do anything\x1b[0m'));
  const cursor = `\x1b[${rows.length};${3 + draft.length}H`;
  rows.push('', '  GPT-example high · Context 90% left · weekly 75% left',
    draft ? '  tab to queue message' : '  ? for shortcuts');
  process.stdout.write('\x1b[2J\x1b[H' + rows.join('\r\n') + cursor);
}

process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  appendFileSync(input, chunk);
  for (const key of chunk) {
    if (key === '\x15') draft = '';
    else if (key === '\t') {
      if (draft) queued.push(draft);
      draft = '';
    } else draft += key;
  }
  paint();
});
paint();
