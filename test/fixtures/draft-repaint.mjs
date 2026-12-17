import * as fs from 'node:fs';

const input = process.argv[2];
const screen = fs.readFileSync(process.argv[3]);
// The recording ends while painting the footer; Claude returns its caret to
// the empty composer after a repaint.
const paint = () => process.stdout.write(screen + '\x1b[31;3H');
paint();
process.stdin.setRawMode?.(true);
process.stdin.resume();
let first = true;
process.stdin.on('data', bytes => {
  fs.appendFileSync(input, bytes);
  if (first) {
    first = false;
    // A status repaint leaves the person's input buffered and unpainted.
    process.stdout.write('\x1b[2J\x1b[H');
    paint();
  }
});
