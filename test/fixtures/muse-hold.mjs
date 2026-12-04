// Draw a captured Muse approval screen and keep the menu waiting.
import { existsSync, readFileSync } from 'node:fs';

process.stdout.write(readFileSync(process.argv[2], 'utf8'));
const finished = process.argv[3];
setInterval(() => { if (existsSync(finished)) process.exit(0); }, 50);
