import { afterEach, expect, it, vi } from 'vitest';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { latestResult, signatureFor } from '../../src/core/reasoning.js';
import { submitOutcome } from '../../src/core/session.js';
import { museSlash } from '../fixtures/museSlash.js';
import { frame } from '../integration/nudge-frame.js';
import { recordedSession } from '../integration/recorded-nudge.js';

const agents = ['muse', 'claude', 'codex', 'grok', 'hermes'] as const;
const command = '/status';

afterEach(() => vi.restoreAllMocks());

async function editor(agent: typeof agents[number], cols = agent === 'hermes' ? 105 : 80, rows = 24) {
  const f = recordedSession(agent, { cols, rows });
  Reflect.set(f.session, 'command', agent);
  const draw = (draft: string) => frame(agent, cols, 'word', draft);
  f.bytes(draw(''));
  await f.session.snapshot();
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(f.session, 'pauseSubmit').mockImplementation(ms => {
    now += ms;
    return Promise.resolve();
  });
  const submit = async (echo: string, after = draw(''), body = command, submitMode: 'on' | 'auto' = 'auto') => {
    f.observed.write = data => f.bytes(data === '\r' ? after : echo);
    const result = await f.session.writeWithResult(body, { submitMode });
    return { writes: f.writes, ...submitOutcome(result, true) };
  };
  return { ...f, draw, submit };
}

it.each(agents)('reports a submitted %s command when the exact draft clears', async agent => {
  const f = await editor(agent);
  expect(await f.submit(f.draw(command))).toEqual({ writes: [command, '\r'], outcome: 'submitted' });
});

it.each(['codex', 'hermes'] as const)('recognises a cleared %s editor before its hint returns', async agent => {
  const f = await editor(agent);
  const empty = f.draw(command) + '\x1b[2;3H\x1b[K';
  expect(await f.submit(f.draw(command), empty)).toEqual({ writes: [command, '\r'], outcome: 'submitted' });
});

const panel = (title: string) => '\x1b[2J\x1b[H' + [
  '╭──────────────────────────╮',
  '│ ' + title.padEnd(24) + ' │',
  '│ Session information      │',
  '│ Esc to close             │',
  '╰──────────────────────────╯',
].join('\r\n');

it.each(agents)('recognises a new panel for the submitted %s command', async agent => {
  const f = await editor(agent);
  expect(await f.submit(f.draw(command), panel('Status'), command, 'on')).toEqual({
    writes: [command, '\r'], outcome: 'submitted',
  });
});

it.each(agents)('leaves an unrelated %s panel unconfirmed', async agent => {
  const f = await editor(agent);
  expect(await f.submit(f.draw(command), panel('Settings'))).toEqual({
    writes: [command, '\r'], outcome: 'unconfirmed',
  });
});

it('recognises the new chooser for the requested command', async () => {
  const f = await editor('claude');
  const chooser = '\x1b[2J\x1b[HChoose a model\r\n  Swift\r\n❯ Careful';
  expect(await f.submit(f.draw('/model'), chooser, '/model')).toEqual({
    writes: ['/model', '\r'], outcome: 'submitted',
  });
});

function choices(draft: string, ...rows: string[]) {
  return frame('muse', 80, 'word', draft).replace('\r\n\x1b[2;38;', '\r\n' + rows.join('\r\n') + '\r\n\x1b[2;38;');
}

function below(draft: string, ...rows: string[]) {
  return frame('muse', 80, 'word', draft) + '\x1b7\x1b[4;1H' + rows.join('\r\n') + '\x1b8';
}

it('submits the exact marked Muse command under the input', async () => {
  const f = await editor('muse');
  expect(await f.submit(choices(command, '  /start    Start', '⟩ /status   Inspect'))).toEqual({
    writes: [command, '\r'], outcome: 'submitted',
  });
});

it.each(['/sta', command])('replays the Muse 1.5.1 cells and keeps %s occupied', async draft => {
  const f = await editor('muse');
  f.bytes(museSlash(draft));
  const { screen } = await f.session.snapshot();
  const view = f.session['nudgeView']();
  expect(view.cursor).toEqual({ x: draft.length + 2, y: 20 });
  expect(view.cursorHidden).toBe(false);
  expect(view.styled.slice(19).map(row => !!row.wrapped)).toEqual([false, true, false, true]);
  expect(view.styled[19]!.spans).toMatchObject([
    { from: 0, to: 3, fg: 'p242', dim: true }, { from: 3, to: 31, fg: 'p246', dim: false },
    { from: 31, to: 80, fg: 'p242', dim: true },
  ]);
  expect(view.styled[20]!.spans).toMatchObject([
    { fg: 'p75' }, { fg: null }, { fg: draft === command ? 'p75' : 'p252' },
  ]);
  expect(view.untrimmedRow(21)?.spans).toMatchObject([
    { from: 0, to: 2, fg: 'p242' }, { from: 2, to: 9, fg: 'p75', bold: true, inverse: false },
    { from: 9, to: 11, fg: 'p242' }, { from: 11, to: 80, fg: 'p246' },
  ]);
  expect(view.styled[22]!.spans).toMatchObject([{ from: 0, to: 80, fg: 'p242', dim: true }]);
  expect(f.session.answerablePrompt(screen)).toBeNull();
  expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
  expect(f.writes).toEqual([]);
  expect(latestResult(view.styled, signatureFor('muse')!)).toEqual({ found: false, reason: 'prompt-typed', status: [] });
});

it.each([[80, 24], [120, 40]])('submits once with the Muse 1.5.1 list at %ix%i', async (cols, rows) => {
  const f = await editor('muse', cols, rows);
  const empty = museSlash('', { cols, rows, commands: [] });
  expect(await f.submit(museSlash(command, { cols, rows }), empty, command, 'on')).toEqual({
    writes: [command, '\r'], outcome: 'submitted',
  });
});

it('selects the only bold command among several margin-filled Muse rows', async () => {
  const f = await editor('muse');
  const body = '/sample';
  const echo = museSlash(body, { commands: ['/same', body, '/samples'], selected: 1 });
  expect(await f.submit(echo, f.draw(''), body)).toEqual({ writes: [body, '\r'], outcome: 'submitted' });
});

it.each([
  ['prefix', '/sta', museSlash('/sta')],
  ['short echo', command, museSlash('/sta')],
  ['other selection', command, museSlash(command, { commands: [command, '/start'], selected: 1 })],
  ['two bold commands', command, museSlash(command, { commands: [command, '/start'] })
    .replace('[38;5;252m/start', '[1;38;5;75m/start')],
  ['clipped lower edge', command, museSlash(command, { commands: [command, '/start'], clipped: true })],
  ['bold description only', command, museSlash(command, { selected: -1 }).replace('Show', '\x1b[1;38;5;75mShow')],
  ['wrong bold colour', command, museSlash(command).replace('[1;38;5;75m', '[1;38;5;246m')],
  ['misplaced caret', command, museSlash(command) + '\x1b[21;5H'],
])('holds Enter on the Muse 1.5.1 list with %s', async (_case, body, echo) => {
  const f = await editor('muse');
  expect(await f.submit(echo, f.draw(''), body)).toEqual({
    writes: [body], outcome: 'withheld', reason: 'line-not-seen',
  });
});

it('reads a highlighted Muse command with the painted caret at the end of the draft', async () => {
  const f = await editor('muse');
  const echo = choices(command, '  \x1b[7m/status\x1b[0m  Inspect', '  /start   Start') +
    '\x1b[?25l\x1b[7m \x1b[0m\x1b[4;1H';
  const empty = f.draw('') + '\x1b[7m \x1b[0m\x1b[4;1H';
  expect(await f.submit(echo, empty)).toEqual({ writes: [command, '\r'], outcome: 'submitted' });
});

it('keeps unfamiliar status rows neutral under a focused Muse editor', async () => {
  const f = await editor('muse');
  expect(await f.submit(below(command, '❯ status output', '  /tmp/cache', '  New footer'))).toEqual({
    writes: [command, '\r'], outcome: 'submitted',
  });
});

it('does not retry a Muse command that remains in the input', async () => {
  const f = await editor('muse');
  const draft = f.draw(command);
  expect(await f.submit(draft, draft)).toEqual({ writes: [command, '\r'], outcome: 'unconfirmed' });
});

it('holds Enter with the caret in the middle of a Muse command', async () => {
  const f = await editor('muse');
  expect(await f.submit(f.draw(command) + '\x1b[2;4H')).toEqual({
    writes: [command], outcome: 'withheld', reason: 'line-not-seen',
  });
});

it.each([choices, below])('submits a new Muse command with an aligned list at %s', async draw => {
  const f = await editor('muse');
  const body = '/sample-tool';
  const echo = draw(body, '  /sample', '❯ /sample-tool   Inspect', '  /sample-tools');
  expect(await f.submit(echo, f.draw(''), body, 'on')).toEqual({ writes: [body, '\r'], outcome: 'submitted' });
});

it.each([
  ['partial command', '/sta', '/sta', ['⟩ /status']],
  ['short echo', command, '/sta', ['⟩ /status']],
  ['different echo', command, '/start', ['⟩ /status']],
  ['different selection', command, command, ['  /status', '⟩ /start']],
  ['two selections', command, command, ['⟩ /status', '⟩ /start']],
  ['unmarked choices', command, command, ['  /status', '  /start']],
  ['misaligned choices', command, command, ['  /start', '  ⟩ /status']],
  ['bare slash', '/', '/', ['⟩ /status']],
] as const)('holds automatic Enter for a Muse %s', async (_case, body, draft, rows) => {
  const f = await editor('muse');
  expect(await f.submit(choices(draft, ...rows), f.draw(''), body)).toEqual({
    writes: [body], outcome: 'withheld', reason: 'line-not-seen',
  });
});

it('holds when the selected command under the lower rule would change the draft', async () => {
  const f = await editor('muse');
  expect(await f.submit(below(command, '> /status-long', '  /status'))).toEqual({
    writes: [command], outcome: 'withheld', reason: 'line-not-seen',
  });
});

it('ignores a matching title from an older panel', async () => {
  const f = await editor('muse');
  const previous = panel('Status');
  const echo = previous + f.draw(command).replace('\x1b[2J\x1b[H', '\x1b[7;1H')
    .replace('\x1b[2;10H', '\x1b[8;10H');
  expect(await f.submit(echo, previous)).toEqual({ writes: [command, '\r'], outcome: 'unconfirmed' });
});

it('treats the Muse list as an occupied editor and keeps mail and later typing out', async () => {
  const f = await editor('muse');
  f.bytes(choices('/st', '❯ /start   Start?', '  /status  Check (y/n)'));
  const { screen } = await f.session.snapshot();
  expect(detectPrompt(screen, 'muse')).toBeNull();
  expect(f.session.answerablePrompt(screen)).toBeNull();
  expect(latestResult(f.session['renderer'].styledLines().lines, signatureFor('muse')!))
    .toMatchObject({ found: false, reason: 'prompt-typed' });
  expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
  expect(await f.session.writeWithResult('later', { submitMode: 'auto' })).toMatchObject({ writeWithheld: 'draft' });
  expect(f.writes).toEqual([]);
});

it('keeps a separate approval below the Muse choices answerable', async () => {
  const f = await editor('muse');
  f.bytes(below(command, '⟩ /status', 'Would you like to run the following command?',
    '  Stage 1/1', '  Current argv: ["task"]', '⟩ 1. Allow this stage once (y)', '  2. Abort the entire command (esc)'));
  const { screen } = await f.session.snapshot();
  expect(detectPrompt(screen, 'muse')?.selectedOption).toBe(0);
});

it.each([
  '\x1b[2J\x1b[H',
  '\x1b[2J\x1b[H◆ Running (esc to interrupt)',
  '\x1b[2J\x1b[H❯ /status\r\n◆ Answer',
  '\x1b[2J\x1b[HStatus',
  '\x1b[2J\x1b[HAllow this?\r\n❯ 1. Yes\r\n  2. No',
])('keeps ambiguous Muse output unconfirmed (%#)', async after => {
  const f = await editor('muse');
  expect(await f.submit(f.draw(command), after)).toEqual({ writes: [command, '\r'], outcome: 'unconfirmed' });
});
