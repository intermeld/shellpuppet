import { appendFileSync } from 'node:fs';

const [input, layout] = process.argv.slice(2);
const { columns, rows } = process.stdout;
const rule = '─'.repeat(columns);
let draft = '';

// Synthetic word-wrapped editor. Repaint the whole frame, then restore the input cursor.
function paint() {
  const lines = ['> '];
  for (const word of draft.split(' ')) {
    const last = lines.length - 1;
    const space = lines[last].endsWith(' ') ? '' : ' ';
    if (lines[last].length + space.length + word.length > columns) {
      lines.push((layout === 'wrong-indent' ? '   ' : '  ') + word);
    } else {
      lines[last] += space + word;
    }
  }
  const top = rows - lines.length - 3;
  const column = lines.at(-1).length + 1 - Number(layout === 'inside-word' && draft !== '');
  process.stdout.write(`\x1b[2J\x1b[${top};1H` + [rule, ...lines, rule, '? for shortcuts'].join('\r\n') +
    `\x1b[${top + lines.length};${column}H`);
}

process.stdin.setRawMode(true);
process.stdin.on('data', bytes => {
  appendFileSync(input, bytes);
  draft = (draft + bytes.toString()).split('\r').at(-1);
  paint();
});
paint();
