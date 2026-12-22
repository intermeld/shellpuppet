import { expect, it } from 'vitest';
import { submitOutcome } from '../../src/core/session.js';
import { frame } from '../integration/nudge-frame.js';
import { recordedSession } from '../integration/recorded-nudge.js';

function completion(command: string, selected = false) {
  const background = selected ? '51;51;85' : '26;26;46';
  const name = selected ? '255;215;0' : '255;248;220';
  const help = selected ? '255;191;0' : '136;136;136';
  return '\x1b[48;2;' + background + ';38;2;' + name + 'm ' + command +
    ' \x1b[38;2;' + help + 'm End the current session\x1b[0m';
}

const editor = (draft: string) => frame('hermes', 105, 'word', draft);
const command = '/exit';
const echo = editor(command);
const withList = (rows: string) => echo.replace('\r\n\x1b[38;2;192;', '\r\n' + rows + '\r\n\x1b[38;2;192;');

it('protects a Hermes command already waiting above the completion', async () => {
  const f = recordedSession('hermes');
  Reflect.set(f.session, 'command', 'hermes');
  f.bytes(withList(completion(command)));
  await f.session.snapshot();
  const result = await f.session.writeWithResult(command, { submitMode: 'auto' });
  expect(f.writes).toEqual([]);
  expect(result.writeWithheld).toBe('draft');
});

async function submit(paint: string) {
  const f = recordedSession('hermes');
  Reflect.set(f.session, 'command', 'hermes');
  f.bytes(editor(''));
  await f.session.snapshot();
  f.observed.write = text => f.bytes(text === '\r' ? editor('') : paint);
  const result = await f.session.writeWithResult(command, { submitMode: 'auto' });
  return { writes: f.writes, outcome: submitOutcome(result).outcome };
}

it.each([
  { name: 'without a list', paint: echo },
  { name: 'with the command between the lower rule and usage', paint: withList(completion(command)) },
  { name: 'with the matching completion selected', paint: withList(completion(command, true)) },
])('submits the first Hermes slash command $name', async ({ paint }) => {
  expect(await submit(paint)).toEqual({ writes: [command, '\r'], outcome: 'submitted' });
});

it.each([
  { name: 'another command', paint: withList(completion('/edit', true)) },
  { name: 'a prefix match', paint: withList(completion('/exit-plan')) },
  { name: 'plain output', paint: withList(' /exit  End the current session') },
  { name: 'a second choice', paint: withList(completion(command) + '\r\n' + completion('/edit', true)) },
  { name: 'the cursor on the completion', paint: withList(completion(command)) + '\x1b[4;7H' },
  { name: 'an edited command', paint: withList(completion(command)).replace('❯ \x1b[0m/exit', '❯ \x1b[0m/edit') },
])('holds Hermes Enter with $name below or inside the input box', async ({ paint }) => {
  expect(await submit(paint)).toEqual({ writes: [command], outcome: 'withheld' });
}, 10_000);
