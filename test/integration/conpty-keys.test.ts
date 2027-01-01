import { expect, it } from 'vitest';
import { keyToBytes } from '../../src/core/keys.js';
import { Session } from '../../src/core/session.js';

// Delimit the entire input at the reader. A key report can span data events.
const program = [
  'process.stdin.setRawMode(true)',
  "let input = ''",
  "process.stdin.on('data', bytes => {",
  'input += bytes',
  "if (input.endsWith('#')) console.log('INPUT ' + Buffer.from(input.slice(0, -1)).toString('hex') + ' END')",
  '})',
  "process.stdout.write('\\x1b[>5uREADY\\r\\n')",
].join(';');

it.skipIf(process.platform !== 'win32')('delivers viewer and named Ctrl+J as Ctrl+J with detailed key reports', async () => {
  const session = new Session('keys', { command: process.execPath, args: ['-e', program], shell: false, cols: 300 }, {
    registerConsoleHostWindow() {}, queueConsoleHostEnd() {},
  });
  try {
    const ready = await session.waitFor({ text: 'READY' }, { timeout: 20_000 });
    expect(ready.matched, ready.screen).toBe(true);
    await session.write('a\nb');
    await session.write(keyToBytes('enter')!);
    await session.write('\x1b[13;5u');
    await session.write('\x1b[13;28;10;1;8;1_\x1b[13;28;10;0;8;1_');
    await session.write('\n', { humanInput: true });
    await session.write(keyToBytes('ctrl+j')!, { humanInput: true, explicitKey: true });
    await session.write('\b', { humanInput: true });
    await session.write('\x1b[200~a\nb\r\nc\x1b[201~', { humanInput: true });
    await session.write('\x1b[200~', { humanInput: true });
    await session.write('\r', { humanInput: true });
    await session.write('#', { humanInput: true });
    const result = await session.waitFor({ text: ' END' }, { timeout: 20_000 });
    expect(result.matched, result.screen).toBe(true);
    const ctrlJ = '\x1b[106;5u';
    expect(Buffer.from(/INPUT (\w+) END/.exec(result.screen)![1]!, 'hex').toString())
      .toBe('a' + ctrlJ + 'b\r\x1b[13;5u\x1b[13;5u' + ctrlJ + ctrlJ +
        '\x1b[127;5u\x1b[200~a\nb\r\nc\x1b[201~\x1b[200~\r');
  } finally {
    await session.kill();
  }
});
