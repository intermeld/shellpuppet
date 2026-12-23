import { afterEach, expect, it, vi } from 'vitest';
import { commandList } from '../../src/agents/muse/input.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { hideReasoning, latestResult, signatureFor } from '../../src/core/reasoning.js';
import { submitOutcome } from '../../src/core/session.js';
import { museCompletion, museSlash } from '../fixtures/museSlash.js';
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
  let enterAt: number | undefined;
  const paints: { at: number; screen: string }[] = [];
  const paintAt = (at: number, screen: string) => paints.push({ at, screen });
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(f.session, 'pauseSubmit').mockImplementation(ms => {
    const end = now + ms;
    while (paints.length && paints[0]!.at <= end) {
      const paint = paints.shift()!;
      now = paint.at;
      f.bytes(paint.screen);
    }
    now = end;
    return Promise.resolve();
  });
  const submit = async (echo: string, after = draw(''), body = command, submitMode: 'on' | 'auto' = 'auto') => {
    f.observed.write = data => {
      if (data === '\r') enterAt = now;
      f.bytes(data === '\r' ? after : echo);
    };
    const result = await f.session.writeWithResult(body, { submitMode });
    return { writes: f.writes, ...submitOutcome(result, true) };
  };
  return { ...f, draw, submit, paintAt, enterAt: () => enterAt, elapsed: () => now };
}

function afterTurn(draft: string, list = false, cols = 80, rows = 24) {
  return museSlash(draft, { cols, rows, commands: list ? [command] : [] })
    .replace('\x1b[2J', '\x1b[2J\x1b[H❯ Say hello\r\n◆ Hello');
}

const seven = ['/sandpile', '/silk', '/sable', '/sample', command, '/soon', '/sandboxes'];

for (const mode of ['rgb', 'palette', 'ansi', 'mono', 'shared'] as const) {
  it('reads the whole seven-row list and the marked command in ' + mode, async () => {
    const f = await editor('muse');
    f.bytes(museCompletion('/s', mode, true, seven));
    const { screen } = await f.session.snapshot();
    const view = f.session['nudgeView']();
    expect(view.cursor).toEqual({ x: 4, y: 20 });
    expect(view.styled.slice(12, 22).map(row => !!row.wrapped))
      .toEqual([false, true, false, true, false, false, false, false, true, false]);
    if (mode === 'rgb') {
      expect(view.styled[15]!.spans.slice(2)).toMatchObject([
        { from: 14, to: 24, fg: '#8a9098' }, { from: 24, to: 25, fg: '#5aa0ff' }, { from: 25, to: 35, fg: '#8a9098' },
      ]);
    }
    expect(commandList(view.rows, view.styled, 80)).toMatchObject({ start: 12, end: 19, first: 20, selected: seven[0] });
    expect(f.session.answerablePrompt(screen)).toBeNull();
    expect(latestResult(view.styled, signatureFor('muse')!)).toMatchObject({ found: false, reason: 'prompt-typed' });
    expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
    expect(f.writes).toEqual([]);
  });

  it('holds Enter on a list with no selection in ' + mode, async () => {
    const f = await editor('muse');
    expect(await f.submit(museCompletion(command, mode, true, [command], -1)))
      .toEqual({ writes: [command], outcome: 'withheld', reason: 'line-not-seen' });
  });

  for (const position of ['above', 'inside']) {
    it.each(['/s', '/st', '/sta', command])('checks %s ' + position + ' Voice in ' + mode, async draft => {
      const f = await editor('muse');
      const commands = draft === '/s' ? seven : draft === '/st' ? [command, '/stop'] : [command];
      const empty = museCompletion('', mode, position === 'above', []);
      f.bytes(empty);
      await f.session.snapshot();
      const echo = museCompletion(draft, mode, position === 'above', commands);
      const result = await f.submit(echo, empty, draft);
      expect(result).toEqual(draft === command
        ? { writes: [draft, '\r'], outcome: 'submitted' }
        : { writes: [draft], outcome: 'withheld', reason: 'line-not-seen' });
    });
  }
}

it.each([24, 25, 26])('checks the RGB list above Voice at 80x%i after the echo', async rows => {
  const f = await editor('muse', 80, rows);
  const draw = (commands: string[]) => museCompletion('/s', 'rgb', true, commands, 0, rows);
  f.paintAt(95, draw(seven));
  expect(await f.submit(draw([]), f.draw(''), '/s')).toEqual({
    writes: ['/s'], outcome: 'withheld', reason: 'line-not-seen',
  });
});

it.each(['mono', 'shared', 'rgb'] as const)('accepts a clear mark among seven choices in %s', async mode => {
  const f = await editor('muse');
  expect(await f.submit(museCompletion(command, mode, true, seven, 4)))
    .toEqual({ writes: [command, '\r'], outcome: 'submitted' });
});

it.each([
  ['unfamiliar ink', '\x1b[35m  /status  Unknown row', 'withheld'],
  ['ordinary text ink', '\x1b[38;2;204;211;219m  /status  Quoted example', 'submitted'],
] as const)('distinguishes an aligned row in %s above Voice', async (_name, row, outcome) => {
  const f = await editor('muse');
  const echo = museCompletion('/sta', 'rgb', true, []) + '\x1b7\x1b[19;1H' + row + '\x1b8';
  expect(await f.submit(echo, f.draw(''), '/sta')).toMatchObject({
    writes: outcome === 'submitted' ? ['/sta', '\r'] : ['/sta'], outcome,
  });
});

function above(draft: string, busy: boolean, commands: string[]) {
  const turn = busy ? '◇ Running (esc to interrupt)' : '\x1b[1;38;2;204;211;219m◆ Example reply\x1b[0m';
  return museSlash(draft, { above: true, commands })
    .replace('\x1b[2J', '\x1b[2J\x1b[H❯ Example request\r\n' + turn);
}

for (const busy of [false, true]) {
  it.each([['/sta', [command]], [command, [command]], ['/s', seven]] as const)(
    'checks %s above Voice at 80x24 ' + (busy ? 'during' : 'after') + ' a turn', async (draft, commands) => {
      const f = await editor('muse');
      const empty = above('', busy, []);
      f.bytes(empty);
      await f.session.snapshot();
      f.paintAt(commands.length === 1 ? 31 : 92, above(draft, busy, [...commands]));
      const result = await f.submit(above(draft, busy, []), empty, draft, 'on');
      if (draft === command) {
        expect(result).toEqual({ writes: [draft, '\r'], outcome: 'submitted' });
        expect(f.enterAt()).toBe(400);
      } else {
        expect(result).toEqual({ writes: [draft], outcome: 'withheld', reason: 'line-not-seen' });
      }
    });
}

it('reads the selected token above Voice even when it is not the first row', async () => {
  const f = await editor('muse');
  f.bytes(museSlash('/s', { above: true, commands: seven }));
  await f.session.snapshot();
  const view = f.session['nudgeView']();
  expect(view.cursor).toEqual({ x: 4, y: 21 });
  expect(view.styled[13]!.wrapped).toBeFalsy();
  expect(view.styled.slice(14).every(line => line.wrapped)).toBe(true);
  expect(view.untrimmedRow(13)?.spans).toMatchObject([
    { from: 0, to: 2, fg: 'p242' }, { from: 2, to: 11, fg: 'p75', bold: true },
    { from: 11, to: 14, fg: 'p242' }, { from: 14, to: 80, fg: 'p246' },
  ]);
  expect(view.untrimmedRow(14)?.spans).toMatchObject([
    { from: 0, to: 2, fg: 'p242' }, { from: 2, to: 14, fg: 'p252', bold: false }, { from: 14, to: 80, fg: 'p246' },
  ]);
  f.bytes(f.draw(''));
  await f.session.snapshot();
  expect(await f.submit(museSlash(command, { above: true, commands: seven, selected: 4 })))
    .toEqual({ writes: [command, '\r'], outcome: 'submitted' });
});

it.each([
  ['unmarked', museSlash(command, { above: true, selected: -1 })],
  ['partly drawn token', museSlash(command, { above: true, commands: ['/'] })],
  ['another selection', museSlash(command, { above: true, commands: seven })],
  ['two marks', museSlash(command, { above: true, commands: [command, '/start'] })
    .replace('[38;5;252m/start', '[1;38;5;75m/start')],
  ['wrong ink', museSlash(command, { above: true }).replace('[1;38;5;75m', '[1;38;5;246m')],
  ['misaligned descriptions', museSlash(command, { above: true, commands: [command, '/start'] })
    .replace('/start   ', '/start  ').replace(/(\/start.*?)Inspect/u, '$1Inspect!')],
  ['conflicting lists', museSlash(command, { above: true }) + '\x1b7\x1b[24;1H⟩ /start\x1b[K\x1b8'],
  ['caret in the middle', museSlash(command, { above: true }) + '\x1b[22;5H'],
])('holds Enter for %s above Voice', async (_case, echo) => {
  const f = await editor('muse');
  expect(await f.submit(echo)).toEqual({ writes: [command], outcome: 'withheld', reason: 'line-not-seen' });
});

it.each(['/start a conversation', '  /start   A quoted example', '❯ /start'])(
  'keeps ordinary conversation above Voice neutral (%s)', async text => {
    const f = await editor('muse');
    const echo = above(command, false, []) + '\x1b7\x1b[20;1H' + text + '\x1b8';
    expect(await f.submit(echo)).toEqual({ writes: [command, '\r'], outcome: 'submitted' });
  });

it('keeps wrapped choices above Voice visible while hiding reasoning, ignoring prompts and holding mail', async () => {
  const f = await editor('muse');
  const echo = museSlash('/sta', { above: true, description: 'Continue? [y/n]' })
    .replace(' '.repeat(160), '\x1b[38;2;103;108;116m' + '◆ Private example'.padEnd(160));
  f.bytes(echo);
  const { screen } = await f.session.snapshot();
  const view = f.session['nudgeView']();
  expect(view.cursor).toEqual({ x: 6, y: 21 });
  expect(view.styled.slice(18).every(line => line.wrapped)).toBe(true);
  expect(f.session.answerablePrompt(screen)).toBeNull();
  expect(detectPrompt(screen, 'muse')).toBeNull();
  expect(latestResult(view.styled, signatureFor('muse')!))
    .toEqual({ found: false, reason: 'prompt-typed', status: ['Example footer'] });
  const visible = hideReasoning(view.styled, signatureFor('muse')!)?.lines.join('\n');
  expect(visible).not.toContain('Private example');
  expect(visible).toContain('/status  Continue? [y/n]');
  expect(visible).toContain('❯ /sta');
  expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
  expect(await f.session.writeWithResult('later', { submitMode: 'auto' })).toMatchObject({ writeWithheld: 'draft' });
  expect(f.writes).toEqual([]);
});

for (const [cols, rows] of [[80, 24], [120, 40]] as const) {
  it.each([15, 95, 300, 400])('holds /sta after a finished Muse turn with the list %i ms late at ' + cols, async delay => {
    const f = await editor('muse', cols, rows);
    const draw = (draft: string, list = false) => afterTurn(draft, list, cols, rows);
    f.bytes(draw(''));
    await f.session.snapshot();
    f.paintAt(delay, draw('/sta', true));
    const result = await f.submit(draw('/sta'), draw(''), '/sta', cols === 80 ? 'on' : 'auto');
    expect({ ...result, enterAt: f.enterAt() }).toEqual({
      writes: ['/sta'], outcome: 'withheld', reason: 'line-not-seen', enterAt: undefined,
    });
  });
}

it.each([15, 95, 300, 400])('checks a matching Muse selection %i ms after the echo', async delay => {
  const f = await editor('muse');
  f.paintAt(delay, afterTurn(command, true));
  expect(await f.submit(afterTurn(command))).toEqual({ writes: [command, '\r'], outcome: 'submitted' });
  expect(f.enterAt()).toBe(400);
});

it('times a list-free Muse command from the echo, including when the echo itself is late', async () => {
  const f = await editor('muse');
  const body = '/unknown-command';
  f.paintAt(500, afterTurn(body));
  expect(await f.submit(afterTurn(''), afterTurn(''), body)).toEqual({ writes: [body, '\r'], outcome: 'submitted' });
  expect(f.enterAt()).toBe(650);
});

it('submits an unknown Muse command once after a quiet echo', async () => {
  const f = await editor('muse');
  const body = '/unknown-command';
  expect(await f.submit(afterTurn(body), afterTurn(''), body)).toEqual({ writes: [body, '\r'], outcome: 'submitted' });
  expect(f.enterAt()).toBe(400);
  expect(f.elapsed()).toBe(700);
});

it('does not treat a vanishing conflicting selection as a list-free Muse echo', async () => {
  const f = await editor('muse');
  f.paintAt(50, above('/sta', false, [command]));
  f.paintAt(150, above('/sta', false, []));
  expect(await f.submit(afterTurn('/sta'), afterTurn(''), '/sta')).toEqual({
    writes: ['/sta'], outcome: 'withheld', reason: 'line-not-seen',
  });
});

it('requires a matching list to remain present through the last drain', async () => {
  const f = await editor('muse');
  const renderer = f.session['renderer'];
  const flush = renderer.flush.bind(renderer);
  let drains = 0;
  vi.spyOn(renderer, 'flush').mockImplementation(() => {
    if (f.elapsed() === 400 && ++drains === 2) f.bytes(above(command, false, []));
    return flush();
  });
  expect(await f.submit(above(command, false, [command]))).toEqual({
    writes: [command], outcome: 'withheld', reason: 'line-not-seen',
  });
  expect(drains).toBeGreaterThanOrEqual(2);
});

it('restarts the quiet period when a Muse slash draft disappears', async () => {
  const f = await editor('muse');
  f.paintAt(300, afterTurn(''));
  f.paintAt(350, afterTurn('/sta'));
  f.paintAt(440, afterTurn('/sta', true));
  expect(await f.submit(afterTurn('/sta'), afterTurn(''), '/sta')).toEqual({
    writes: ['/sta'], outcome: 'withheld', reason: 'line-not-seen',
  });
});

it('does not extend the Muse submit deadline for a late slash echo', async () => {
  const f = await editor('muse');
  f.paintAt(2300, afterTurn('/sta'));
  expect(await f.submit(afterTurn(''), afterTurn(''), '/sta')).toEqual({
    writes: ['/sta'], outcome: 'withheld', reason: 'line-not-seen',
  });
  expect(f.elapsed()).toBe(2400);
});

it.each(agents)('leaves the ordinary %s Enter delay unchanged', async agent => {
  const f = await editor(agent);
  await f.submit(f.draw('hello'), f.draw(''), 'hello');
  expect(f.enterAt()).toBe(agent === 'muse' ? 400 : agent === 'codex' ? 1200 : 150);
});

it.each(['claude', 'codex', 'grok', 'hermes'] as const)('checks a late competing choice before %s Enter', async agent => {
  const f = await editor(agent);
  const body = '/sta';
  const echo = f.draw(body);
  const choice = {
    claude: echo.replace('\x1b[H', '\x1b[H> /status   Inspect\r\n  /start    Start\r\n')
      .replace('\x1b[2;7H', '\x1b[4;7H'),
    codex: '\x1b[2J\x1b[H\x1b[7m› /status   Inspect\x1b[0m\r\n\r\n' +
      echo.slice(echo.indexOf('› ')).replace('\x1b[2;7H', '\x1b[3;7H'),
    grok: echo + '\x1b7\x1b[6;1H  ┌───────────────────┐\r\n  │ > /status         │\r\n  └───────────────────┘\x1b8',
    hermes: echo.replace('\r\n\x1b[38;2;192;', '\r\n\x1b[48;2;51;51;85;38;2;255;215;0m /status  Inspect\x1b[0m\r\n\x1b[38;2;192;'),
  };
  f.paintAt(100, choice[agent]);
  f.paintAt(150, echo);
  const result = await f.submit(echo, f.draw(''), body);
  expect({ ...result, enterAt: f.enterAt() }).toMatchObject({ writes: [body], outcome: 'withheld', enterAt: undefined });
});

it.each(agents)('reports a submitted %s command when the exact draft clears', async agent => {
  const f = await editor(agent);
  expect(await f.submit(f.draw(command))).toEqual({ writes: [command, '\r'], outcome: 'submitted' });
  expect(f.enterAt()).toBe(agent === 'muse' ? 400 : agent === 'codex' ? 1200 : 150);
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
  ['bold description only', command, museSlash(command, { selected: -1 }).replace('Inspect', '\x1b[1;38;5;75mInspect')],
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
