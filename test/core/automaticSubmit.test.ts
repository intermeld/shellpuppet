import { expect, it } from 'vitest';
import { submitOutcome } from '../../src/core/session.js';
import { claudeTurn } from '../integration/nudge-frame.js';
import { recordedSession } from '../integration/recorded-nudge.js';

const permission = '\x1b[?25lDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No';
const approval = ['Would you like to run the following command?', '  Stage 1/2',
  '  inspect example', '⟩ 1. Approve', '  2. Abort the entire command (esc)'].join('\r\n');

const done = '✻ Worked for 3s · done 11:21';
const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(120) + '\x1b[0m';
const choices = ['Do you want to proceed?', '❯ 1. Yes', '  2. No'];

async function claudeEditor(history: string[], column = 3) {
  const f = recordedSession('claude');
  Reflect.set(f.session, 'command', 'claude');
  f.bytes('\x1b[?2004h' + [...history, rule, '❯\u00a0', rule, '  Opus medium'].join('\r\n') +
    '\x1b[' + (history.length + 2) + ';' + column + 'H');
  await f.session.snapshot();
  return f;
}

it.each([
  { source: 'quoted approval', lines: ['● Example', ...choices.map(row => '  ' + row)] },
  { source: 'previous request', lines: [claudeTurn('1. Read the notes'), '  2. List the changes', '', '● Done.'] },
  { source: 'instructions', lines: ['● Steps', '  1. Open the application', '  2. Pick a file', '  Press Enter to continue.'] },
])('allows a follow-up below a completed Claude turn containing $source', async ({ lines }) => {
  const f = await claudeEditor([...lines, '', done, '']);
  await f.session.writeWithResult('Continue\nplease', { submitMode: 'auto' });
  expect(f.writes).toEqual(['\x1b[200~Continue\nplease\x1b[201~\r']);
});

it('checks the echoed line below a completed Claude turn before automatic Enter', async () => {
  const f = await claudeEditor([...choices, done]);
  f.observed.write = data => f.bytes('\x1b[6;3H\x1b[K' + (data === '\r' ? '' : data));
  await f.session.writeWithResult('Continue', { submitMode: 'auto' });
  expect(f.writes).toEqual(['Continue', '\r']);
});

const suggestion = 'Try "write a test for <filepath>"';
const dim = '\x1b[2m' + suggestion;
const inverse = '\x1b[7mT\x1b[0;2m' + suggestion.slice(1);
const shortDone = '✻ Worked for 3s';
const parked = '\x1b[?25l\x1b[34;110H';

async function finishedEditor(hint: string, completion = done, numbered = false, cursor = '', later = '') {
  const example = numbered ? [claudeTurn('1. Read the notes'), '  2. List the changes', '', '● Done.'] :
    ['● Example', ...choices.map(row => '  ' + row)];
  const history = [...Array<string>(10).fill(''), ...example, '', completion, ...Array<string>(13).fill('')];
  const f = await claudeEditor(history);
  f.bytes('\x1b[31;3H' + hint + '\x1b[0m' + later + (cursor || '\x1b[31;3H'));
  await f.session.snapshot();
  return f;
}

for (const numbered of [false, true]) {
  it.each([
    { hint: dim, completion: done }, { hint: inverse, completion: done },
    { hint: dim, completion: shortDone }, { hint: '', completion: shortDone },
  ])('pastes a follow-up below a completed ' + (numbered ? 'request' : 'example') + ' (%#)', async ({ hint, completion }) => {
    const f = await finishedEditor(hint, completion, numbered, hint === inverse ? parked : '');
    const result = await f.session.writeWithResult('Continue\nplease', { submitMode: 'auto' });
    expect({ held: result.writeWithheld, writes: f.writes }).toEqual({
      held: undefined, writes: ['\x1b[200~Continue\nplease\x1b[201~\r'],
    });
  });
}

it.each([dim, inverse])('submits only the new echoed line over a focused Claude suggestion (%#)', async hint => {
  const f = await finishedEditor(hint, done, false, hint === inverse ? parked : '');
  f.observed.write = data => f.bytes('\x1b[?25h\x1b[31;3H\x1b[K' + (data === '\r' ? '' : data));
  await f.session.writeWithResult('Continue', { submitMode: 'auto' });
  expect(f.writes).toEqual(['Continue', '\r']);
});

it.each([
  { name: 'bare Enter', hint: dim, body: '' },
  { name: 'bare Enter with a painted caret', hint: inverse, body: '', cursor: parked },
  { name: 'typed suggestion words', hint: suggestion },
  { name: 'a typed first letter', hint: 'T\x1b[2m' + suggestion.slice(1) },
  { name: 'an off-centre caret', hint: dim, cursor: '\x1b[31;4H' },
  { name: 'a footer caret', hint: dim, cursor: '\x1b[33;4H' },
  { name: 'no visible caret', hint: dim, cursor: parked },
  { name: 'a later confirmation', hint: dim, later: '\x1b[34;1HContinue? (y/n)' },
  { name: 'a later approval', hint: dim, later: '\x1b[22;1H' + choices.join('\r\n') },
  { name: 'an incomplete duration', hint: dim, completion: '✻ Worked for' },
])('keeps the Claude hold for $name', async ({ hint, body, cursor, later, completion }) => {
  const f = await finishedEditor(hint, completion, false, cursor, later);
  await f.session.writeWithResult(body ?? 'Continue\nplease', { submitMode: 'auto' });
  expect(f.writes).toEqual([]);
});

it('does not accept a dim suggestion as the echo after typing', async () => {
  const f = await finishedEditor('\x1b[2mContinue');
  await f.session.writeWithResult('Continue', { submitMode: 'auto' });
  expect(f.writes).toEqual(['Continue']);
}, 10_000);

it('keeps a new confirmation below an earlier Claude menu live', async () => {
  const f = await claudeEditor([...choices, done]);
  f.bytes('\x1b[9;1HContinue? (y/n)\x1b[6;3H');
  await f.session.writeWithResult('', { submitMode: 'auto' });
  expect(f.writes).toEqual([]);
});

it.each([
  { lines: [done, ...choices], column: 3 },
  { lines: [...choices, done], column: 1 },
  { lines: [...choices, done, ...choices], column: 3 },
])('keeps automatic Enter off a live Claude approval near an editor (%#)', async ({ lines, column }) => {
  const f = await claudeEditor(lines, column);
  const result = await f.session.writeWithResult('', { submitMode: 'auto' });
  expect(result.writeWithheld).toBe('prompt-showing');
  expect(f.writes).toEqual([]);
});

it('holds automatic Enter on a staged Muse approval before the first prompt scan', async () => {
  const f = recordedSession('muse');
  Reflect.set(f.session, 'command', 'muse');
  f.bytes(approval);
  await f.session.snapshot();
  const result = await f.session.writeWithResult('', { submitMode: 'auto' });
  expect(f.writes).toEqual([]);
  expect(result.writeWithheld).toBe('prompt-showing');
  await f.session.writeEnter();
  expect(f.writes).toEqual(['\r']);
});

it.each([
  ['claude', '', permission], ['claude', 'Review\nagain', permission],
  ['muse', '', approval], ['muse', 'Review\nagain', approval],
] as const)('holds automatic Enter over a settled %s question (%#)', async (agent, text, question) => {
  const f = recordedSession(agent);
  Reflect.set(f.session, 'command', agent);
  f.bytes('\x1b[?2004h' + question);
  const { screen } = await f.session.snapshot();
  // The staged Muse menu has been visible for longer than its settling interval.
  f.session.answerablePrompt(screen, Date.now() - 2000);
  expect(f.session.answerablePrompt(screen)).not.toBeNull();
  const result = await f.session.writeWithResult(text, { submitMode: 'auto' });
  expect(f.writes).toEqual([]);
  expect(result.inputBytes).toBe(0);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'prompt-showing' });
  await f.session.writeEnter();
  await f.session.write('\r', { humanInput: true });
  expect(f.writes).toEqual(['\r', '\r']);
});

it('checks for a question arriving between chunks before automatic Enter', async () => {
  const f = recordedSession('claude');
  Reflect.set(f.session, 'command', 'claude');
  f.observed.write = () => f.bytes(permission);
  const result = await f.session.writeWithResult('x'.repeat(1024) + '\nmore', { submitMode: 'auto' });
  expect(f.writes).toEqual(['x'.repeat(1024)]);
  expect(result.inputBytes).toBe(1024);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'prompt-showing' });
});

it('requires a named key for a bare Enter on a waiting permission question', async () => {
  const f = recordedSession('claude');
  f.bytes(permission);
  await f.session.snapshot();
  const result = await f.session.writeWithResult('', { submitMode: 'on' });
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'prompt-showing' });
  expect(f.writes).toEqual([]);
  await f.session.writeEnter();
  expect(f.writes).toEqual(['\r']);
}, 10_000);
