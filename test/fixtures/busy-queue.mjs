import { appendFileSync, readFileSync } from 'node:fs';

const file = process.argv[2];
const [empty, typed, queued] = JSON.parse(readFileSync(file, 'utf8'));
process.stdin.setRawMode(true);
process.stdin.on('data', bytes => {
  appendFileSync(file + '.input', bytes);
  process.stdout.write(bytes.toString() === '\t' ? queued : typed);
});
process.stdout.write(empty);
