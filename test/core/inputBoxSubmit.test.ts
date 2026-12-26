import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IPty } from 'node-pty';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { matchBox as codexBox } from '../../src/agents/codex/box.js';
import { matchBox as openCodeBox } from '../../src/agents/opencode/nudge.js';
import { Session, submitOutcome } from '../../src/core/session.js';

const first = 'An idle canvas holds samples of amber violet silver and jade.';
const line = first + ' ' + first + ' Every label fits inside the same notebook.';
const pathLine = 'A sample entry. '.repeat(3) + 'D:\\work\\archives\\colour-notes\\summer-index.md beside the autumn-index.md sample.';
const wrapped: Record<number, string[]> = {
  80: [first + ' An idle canvas', 'holds samples of amber violet silver and jade. Every label fits inside the', 'same notebook.'],
  120: [first + ' An idle canvas holds samples of amber violet silver and', 'jade. Every label fits inside the same notebook.'],
};
const clear = '\x1b[2J\x1b[H';
const at = (y: number, x = 0) => '\x1b[' + (y + 1) + ';' + (x + 1) + 'H';

const codexWelcome = ['  \x1b[38;2;99;168;248m>_ \x1b[0;1mOpenAI Codex\x1b[0;2m (v0.174.0)\x1b[0m', '     D:\\scratch', ''];

function codex(cols: number, pieces: string[], choices: string[] = [], cursorRow = pieces.length - 1,
  above = codexWelcome) {
  const rule = '\x1b[38;2;128;128;128m' + '─'.repeat(cols) + '\x1b[0m';
  // Continuing immediately after the full rule reproduces ConPTY's wrap flag on the marker.
  const text = pieces.map((piece, i) => (i ? '  ' : '\x1b[1m›\x1b[0m ') +
    (piece.startsWith('[Pasted Content') ? '\x1b[36m' + piece + '\x1b[0m' : piece));
  const menu = choices.map(row => row.startsWith('› ') ? '\x1b[7m' + row + '\x1b[0m' : row);
  const input = above.length + choices.length + 1;
  return clear + [...above, ...menu].join('\r\n') + at(input - 1) + rule + text.join('\r\n') + '\r\n' + rule +
    at(input + pieces.length + 1) + '  GPT-6.2-Sol default · D:\\scratch' +
    at(input + cursorRow, 2 + (pieces[cursorRow]?.length ?? 0));
}

function unframedCodex(value: string, suggestion?: string) {
  const text = value.startsWith('[Pasted Content') ? '\x1b[36m' + value + '\x1b[0m' : value;
  return clear + (suggestion ? at(18) + '\x1b[7m› ' + suggestion + '  command suggestion\x1b[0m' : '') +
    at(20) + '\x1b[1m›\x1b[0m ' + text + at(22) + '  GPT-X high fast · Context 99% left · weekly 76% left · active' +
    at(20, value.length + 2);
}

function opencode(cols: number, pieces: string[], choices: string[] = [], above?: string[]) {
  // The welcome bar stays 75 cells wide and is centred in both captures.
  const pad = ' '.repeat((cols - 80) / 2 + 3);
  const gutter = pad + '┃';
  const logo = pad + ' '.repeat(18) + '\x1b[38;2;128;128;128m▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀▀▀▀ \x1b[0;1;38;2;255;255;255m▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀\x1b[0m';
  const header = above ?? [logo, ''];
  const menu = choices.map(row => {
    if (!row.trim() || row.startsWith('\x1b')) return row;
    const selected = row.startsWith('› ');
    const border = selected ? '\x1b[38;2;118;153;254m' : '\x1b[38;2;72;72;72m';
    const fill = selected ? '\x1b[48;2;35;52;75m' : '\x1b[48;2;32;32;32m';
    return pad + border + '┃\x1b[0m' + fill + (' ' + row.slice(2)).padEnd(73) + '\x1b[0m┃';
  });
  return clear + [...header, ...menu, gutter, ...pieces.map(piece => gutter + '  ' + piece), gutter,
    gutter + '  Build · Example', pad + '╹' + '▀'.repeat(74),
    pad + 'D:\\scratch  shift+tab agents  ctrl+p commands', pad + '2.4.5'].join('\r\n') +
    at(header.length + menu.length + pieces.length, gutter.length + 2 + pieces.at(-1)!.length);
}

const sessions: Session[] = [];
let commandDir: string;
beforeAll(() => {
  // Automatic submit checks the command's basename. The injected PTY handles the actual spawn.
  commandDir = mkdtempSync(join(tmpdir(), 'shellpuppet-input-box-'));
  for (const agent of ['codex', 'opencode']) {
    writeFileSync(join(commandDir, agent), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }
});
afterAll(() => rmSync(commandDir, { recursive: true, force: true }));

afterEach(async () => {
  vi.restoreAllMocks();
  for (const session of sessions.splice(0)) await session['renderer'].dispose();
});

async function terminal(agent: string, cols: number, initial: string, rows = 24, afterWrite?: (data: string) => string) {
  const writes: string[] = [];
  let paint!: (frame: string) => void;
  const pty = {
    pid: 0, cols, rows, process: agent, handleFlowControl: false,
    onData(listener) { paint = listener; return { dispose() {} }; },
    onExit() { return { dispose() {} }; },
    write(data) {
      writes.push(data.toString());
      if (afterWrite) paint(afterWrite(data.toString()));
    },
    resize() {}, clear() {}, kill() {}, pause() {}, resume() {},
  } satisfies IPty;
  const session = new Session('compose', { agent, command: join(commandDir, agent), shell: false, cols, rows },
    { platform: 'linux', spawn: () => pty });
  sessions.push(session);
  paint(initial);
  await session['renderer'].flush();
  session['lastChange'] = Date.now() - 5_000;
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const clock = (tick: (ms: number) => void) => vi.spyOn(session, 'pauseSubmit').mockImplementation(ms => {
    now += ms;
    tick(now);
    return Promise.resolve();
  });
  return { session, writes, paint, clock };
}

it('extends a queued Codex draft before a deliberate Tab', async () => {
  const queued = (body: string) => codex(80, [body], [], 0, ['› Previous task', '• Working (5s • esc to interrupt)']) +
    at(23) + '  tab to queue message' + at(3, 2 + body.length);
  const f = await terminal('codex', 80, queued(''));
  await f.session.writeWithResult('Review', { submitMode: 'off' });
  f.paint(queued('Review'));
  await f.session.snapshot();
  await f.session.writeWithResult(' tests', { submitMode: 'off' });
  await f.session.write('\t');
  expect(f.writes).toEqual(['Review', ' tests', '\t']);
});

it.each(['new', 'old', 'edited', 'short', 'moved', 'plain'])('checks a %s Codex paste label before appending', async state => {
  const label = '[Pasted Content 1400 chars]';
  const initial = codex(80, [''], [], 0, state === 'old' ? ['› ' + label, '• Done.'] : codexWelcome);
  const f = await terminal('codex', 80, '\x1b[?2004h' + initial);
  const body = 'a'.repeat(state === 'short' ? 1399 : 1400);
  await f.session.writeWithResult(body, { submitMode: 'off' });
  if (state === 'edited') await f.session.write('x', { humanInput: true });
  const painted = codex(80, [label]) + (state === 'moved' ? '\x1b[D' : '');
  f.paint(state === 'plain' ? painted.replace('\x1b[36m', '') : painted);
  await f.session.snapshot();
  const result = await f.session.writeWithResult(' again', { submitMode: 'off' });
  expect(result.inputBytes).toBe(state === 'new' ? 6 : 0);
  expect(f.writes.includes(' again')).toBe(state === 'new');
});

it.each([80, 120])('sends one Enter in the ruled Codex box at %i columns', async cols => {
  const f = await terminal('codex', cols, codex(cols, ['']));
  f.clock(() => f.paint(codex(cols, wrapped[cols]!)));
  const result = await f.session.writeWithResult(line, { submitMode: 'on' });
  expect(f.writes).toEqual([line, '\r']);
  expect(result.submitRetried).toBe(false);
  // The same ruled input now proves the complete draft for mailbox delivery.
  expect(f.session['typedDraftVisible'](line, new Set(), false)).toBe(true);
});

for (const [cols, rows] of [[170, 40], [80, 24]] as const) {
  it.each(['hint', 'working', 'idle'] as const)('checks the %s screen for automatic Codex Enter at ' + cols, async signal => {
    const body = 'Review the examples';
    const work = ['› Previous task', '• Working (5s • esc to interrupt)'];
    const answer = ['  A final paragraph.'];
    const f = await terminal('codex', cols, codex(cols, [''], [], 0, work), rows);
    expect(f.session.nudgeState(Date.now(), 'skip').reason).toBe('busy');
    f.paint(codex(cols, [''], [], 0, answer));
    await f.session.snapshot();
    const draft = codex(cols, [body], [], 0, signal === 'working' ? work : answer);
    f.clock(() => f.paint(draft + (signal === 'hint' ? at(rows - 1) + '  tab to queue message' + at(2, 2 + body.length) : '')));
    const result = await f.session.writeWithResult(body, { submitMode: 'auto' });
    expect(result.submitApplied).toBe(true);
    expect(f.writes).toEqual(signal === 'idle' ? [body, '\r'] : [body]);
    if (signal !== 'idle') expect(result.submitted).toBe(false);
  });
}

it('withholds explicit Codex submit when the queue hint replaces the shortcuts', async () => {
  const f = await terminal('codex', 80, codex(80, ['']));
  f.clock(() => f.paint(codex(80, ['My notes']) + at(23) + '  tab to queue message' + at(4, 10)));
  await f.session.writeWithResult('My notes', { submitMode: 'on' });
  expect(f.writes).toEqual(['My notes']);
});

it('allows five seconds for a short Codex draft to appear and settle after the paste delay', async () => {
  const f = await terminal('codex', 80, codex(80, ['']));
  f.clock(ms => {
    if (ms >= 5_600) f.paint(codex(80, ['My notes']));
  });
  await f.session.writeWithResult('My notes', { submitMode: 'on' });
  expect(f.writes).toEqual(['My notes', '\r']);
});

it.each([true, false])('withholds Enter in the ruled Codex slash frame (input focused %s)', async focused => {
  const f = await terminal('codex', 80, codex(80, ['']));
  f.clock(() => f.paint(codex(80, ['/quit'], ['› /quit  exit Codex'], focused ? 0 : -2)));
  await f.session.writeWithResult('/quit', { submitMode: 'on' });
  expect(f.writes).toEqual(['/quit']);
});

it.each([80, 120])('submits a path split inside a word in the OpenCode box at %i columns', async cols => {
  const f = await terminal('opencode', cols, opencode(cols, ['']));
  const pieces = ['A sample entry. '.repeat(3) + 'D:\\work\\archives\\', 'colour-notes\\summer-index.md beside the autumn-index.md sample.'];
  f.clock(() => f.paint(opencode(cols, pieces)));
  await f.session.writeWithResult(pathLine, { submitMode: 'on' });
  expect(f.writes).toEqual([pathLine, '\r']);
});

it('submits plain text wrapped after a hyphen in the OpenCode box', async () => {
  const pieces = ['Colours '.repeat(5) + 'jade-amber-silver-violet-', 'marigold-cyan-ivory-amber-silver-violet-cinnabar-amber-red.'];
  const body = pieces.join('');
  const f = await terminal('opencode', 80, opencode(80, ['']));
  f.clock(() => f.paint(opencode(80, pieces)));
  await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual([body, '\r']);
});

it.each(['/quit', '/qu'])('withholds Enter with a single OpenCode suggestion without a painted box background for %s', async body => {
  const f = await terminal('opencode', 80, opencode(80, ['']));
  f.clock(() => f.paint(opencode(80, [body], ['› /quit         Exit the app'])));
  await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual([body]);
});

for (const [agent, frame] of [['codex', codex], ['opencode', opencode]] as const) {
  it.each([
    { name: 'exact first choice', body: '/model', menu: ['› /model  choose model', '  /mcp  list servers'] },
    { name: 'exact last choice', body: '/mcp', menu: ['  /model  choose model', '› /mcp  list servers'] },
    { name: 'prefix of highlighted command', body: '/m', menu: ['› /model  choose model', '  /mcp  list servers'] },
    { name: 'different highlight next to box', body: '/model', menu: ['  /model  choose model', '› /mcp  list servers'] },
    { name: 'different highlight two rows away', body: '/mcp', menu: ['› /model  choose model', '  /mcp  list servers'] },
    { name: 'two highlights', body: '/mcp', menu: ['› /model  choose model', '› /mcp  list servers'] },
    { name: 'no highlight', body: '/mcp', menu: ['  /model  choose model', '  /mcp  list servers'] },
    { name: 'two highlights separated by a blank row', body: '/mcp', menu: ['› /model  choose model', '', '› /mcp  list servers'] },
    { name: 'one exact highlight separated from another choice by a blank', body: '/model', menu: ['› /model  choose model', '', '  /mcp  list servers'] },
    { name: 'inverse description above a blank', body: '/mcp', menu: ['\x1b[7m         list tools\x1b[0m', '', '› /mcp  list servers'] },
    { name: 'inverse spaces above the selected row', body: '/mcp', menu: ['\x1b[7m    \x1b[0m', '› /mcp  list servers'] },
  ])(agent + ' slash menu with $name', async ({ body, menu }) => {
    const f = await terminal(agent, 80, frame(80, ['']));
    f.clock(() => f.paint(frame(80, [body], menu)));
    const result = await f.session.writeWithResult(body, { submitMode: 'on' });
    const match = agent === 'codex' ? codexBox : openCodeBox;
    expect(match(f.session['nudgeView'](), body, new Set())).toBeUndefined();
    expect(f.writes).toEqual([body]);
    expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  });
}

for (const above of [[], [''], ['arbitrary transcript', '']]) {
  it.each(['codex', 'opencode'])('withholds %s Enter when the menu boundary is missing above ' + JSON.stringify(above), async agent => {
    const isCodex = agent === 'codex';
    const body = isCodex ? '/memories' : '/automation';
    const menu = isCodex ? ['› /memories  configure memory use', '  /mcp  list servers'] : ['› /automation   Create an automation'];
    const frame = (text: string, choices: string[]) => isCodex
      ? codex(80, [text], choices, 0, above) : opencode(80, [text], choices, above);
    const f = await terminal(agent, 80, frame('', []), 8 + above.length);
    f.clock(() => f.paint(frame(body, menu)));
    const result = await f.session.writeWithResult(body, { submitMode: 'on' });
    expect(f.writes).toEqual([body]);
    expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  });
}

it('withholds OpenCode Enter when a selected background only paints blank cells above the menu', async () => {
  const body = '/models';
  const f = await terminal('opencode', 80, opencode(80, ['']));
  f.clock(() => f.paint(opencode(80, [body], ['\x1b[48;2;35;52;75m    \x1b[0m', '› /models       Switch model'])));
  const result = await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual([body]);
  expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
});

it.each(['codex', 'opencode'])('keeps the %s menu unproven after cropping its first highlight', async agent => {
  const isCodex = agent === 'codex';
  const body = isCodex ? '/memories' : '/automation';
  const menu = ['› /model  choose model', '› ' + body + '  second choice'];
  const frame = isCodex ? codex : opencode;
  const match = isCodex ? codexBox : openCodeBox;
  const f = await terminal(agent, 80, frame(80, [body], menu));
  const view = f.session['nudgeView']();
  expect(match(view, body, new Set())).toBeUndefined();
  const start = view.rows.findIndex(row => row.includes('second choice'));
  expect(start).toBeGreaterThan(0);
  const cropped = { ...view, rows: view.rows.slice(start), styled: view.styled?.slice(start),
    viewportRows: view.rows.length - start, cursor: { x: view.cursor.x, y: view.cursor.y - start },
    untrimmedRow: (y: number) => view.untrimmedRow?.(y + start) };
  expect(match(cropped, body, new Set())).toBeUndefined();
});

it('holds a bare OpenCode command when the entire menu is cropped away', async () => {
  const f = await terminal('opencode', 80, opencode(80, [''], [], []), 8);
  f.clock(() => f.paint(opencode(80, ['/models'], [], [])));
  const result = await f.session.writeWithResult('/models', { submitMode: 'on' });
  expect(f.writes).toEqual(['/models']);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
});

it('checks the Codex highlight above a wrapped command description', async () => {
  const f = await terminal('codex', 80, codex(80, ['']));
  const menu = ['› /model     choose what model and reasoning effort to use', '  /memories  configure memory use',
    '  /mention   mention a file', '  /mcp       list MCP tools; /mcp verbose or /mcp login <name> [--environment',
    '             <id>]'];
  f.clock(() => f.paint(codex(80, ['/m'], menu)));
  await f.session.writeWithResult('/m', { submitMode: 'on' });
  expect(f.writes).toEqual(['/m']);
});

it('withholds a bare Codex command while the menu is absent', async () => {
  const f = await terminal('codex', 80, codex(80, ['']));
  f.clock(() => f.paint(codex(80, ['/m'])));
  await f.session.writeWithResult('/m', { submitMode: 'on' });
  expect(f.writes).toEqual(['/m']);
});

it('withholds an OpenCode command while the highlight only covers part of the choice', async () => {
  const f = await terminal('opencode', 80, opencode(80, ['']));
  const partial = opencode(80, ['/models'], ['› /models       Switch model'])
    .replace('Switch model', '\x1b[48;2;32;32;32mSwitch model');
  f.clock(() => f.paint(partial));
  await f.session.writeWithResult('/models', { submitMode: 'on' });
  expect(f.writes).toEqual(['/models']);
});

it('withholds an OpenCode command when the selected border and background disagree', async () => {
  const f = await terminal('opencode', 80, opencode(80, ['']));
  const partial = opencode(80, ['/models'], ['› /models       Switch model', '  /automation   Create an automation'])
    .replace('\x1b[38;2;72;72;72m', '\x1b[38;2;118;153;254m');
  f.clock(() => f.paint(partial));
  await f.session.writeWithResult('/models', { submitMode: 'on' });
  expect(f.writes).toEqual(['/models']);
});

for (const popup of [true, false]) {
  it.each(['/quit', '/compact'])('sends one Enter in unframed Codex for %s (popup ' + String(popup) + ')', async body => {
    const frame = (value: string) => unframedCodex(value, popup ? body : undefined);
    const f = await terminal('codex', 80, frame(''), 24, data => frame(data === '\r' ? '' : data));
    f.clock(() => {});
    await f.session.writeWithResult(body, { submitMode: 'on' });
    expect(f.writes).toEqual([body, '\r']);
  });
}

it.each(['/quit', '/compact'])('withholds %s on a bare OpenCode session bar without a list', async body => {
  const frame = (value: string) => opencode(80, [value], [], []).replace('   2.4.5', '');
  const f = await terminal('opencode', 80, frame(''));
  f.clock(() => f.paint(frame(body)));
  const result = await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual([body]);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
});

it.each(['codex', 'opencode'])('defers every slash prefix in the %s box, including paths and arguments', async agent => {
  const frame = agent === 'codex' ? codex : opencode;
  const match = agent === 'codex' ? codexBox : openCodeBox;
  const f = await terminal(agent, 80, frame(80, ['']));
  for (const body of ['/', '/model example', '/home/example/file', ' /quit', '  /quit', '  /quit\nsecond']) {
    f.paint(frame(80, [body]));
    await f.session['renderer'].flush();
    expect(match(f.session['nudgeView'](), body, new Set())).toBeUndefined();
  }
});

it.each(['on', 'auto'] as const)('withholds Enter for an indented slash command in ruled Codex with %s submit', async submitMode => {
  const body = ' /quit';
  const f = await terminal('codex', 80, codex(80, ['']));
  f.clock(() => f.paint(codex(80, [body])));
  const result = await f.session.writeWithResult(body, { submitMode });
  expect(f.writes).toEqual([body]);
  expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
});

it('uses the ordinary retry for an indented slash path wrapped across two OpenCode rows', async () => {
  const body = '  /' + 'a'.repeat(90);
  const pieces = [body.slice(0, 70), body.slice(70)];
  const f = await terminal('opencode', 80, opencode(80, ['']));
  f.clock(() => f.paint(opencode(80, pieces)));
  const result = await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual([body, '\r', '\r']);
  expect(result.submitRetried).toBe(true);
  expect(submitOutcome(result)).toEqual({ outcome: 'unconfirmed' });
  expect(openCodeBox(f.session['nudgeView'](), body)).toBeUndefined();
});

it('checks the first non-whitespace character before using a counted Codex paste label', async () => {
  const f = await terminal('codex', 80, codex(80, ['[Pasted Content 1,002 chars]']));
  const view = f.session['nudgeView']();
  for (const prefix of [' /', '\t/', '\n/', '\r/', ' \t\r\n  /']) {
    expect(codexBox(view, prefix.padEnd(1002, 'a'), new Set())).toBeUndefined();
  }
  expect(codexBox(view, ' see /path'.padEnd(1002, 'a'), new Set())).toBe(true);
});

it('keeps the ordinary Codex paste check for an indented slash while the paste window is open', async () => {
  const body = ' /' + 'a'.repeat(1000);
  const f = await terminal('codex', 80, unframedCodex(''), 24,
    data => unframedCodex(data === body ? '[Pasted Content 1,002 chars]' : ''));
  f.clock(() => {});
  f.session['pasteWindowEnd'] = 1_000;
  await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual([body, '\r']);
});

it.each(['codex', 'opencode'])('ignores a copied %s welcome boundary between two selected rows', async agent => {
  const isCodex = agent === 'codex';
  const frame = isCodex ? codex : opencode;
  const body = isCodex ? '/model' : '/models';
  const f = await terminal(agent, 80, frame(80, ['']));
  const menu = ['› ' + body + '  choose model'];
  const earlier = '› /mcp  list servers';
  // Borrow the heading or logo from the same renderer and place it below a choice in the transcript.
  const [logo, , earlierChoice] = opencode(80, [''], ['› /other  earlier selection']).slice(clear.length).split('\r\n');
  const painted = isCodex
    ? codex(80, [body], menu, 0, ['\x1b[7m' + earlier + '\x1b[0m', ...codexWelcome])
    : opencode(80, [body], menu, [earlierChoice!, logo!, '']);
  f.clock(() => f.paint(painted));
  const result = await f.session.writeWithResult(body, { submitMode: 'on' });
  const match = isCodex ? codexBox : openCodeBox;
  expect(match(f.session['nudgeView'](), body, new Set())).toBeUndefined();
  expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  expect(f.writes).toEqual([body]);
});

for (const body of ['/model\nexample', ' \t\r\n  /model\nexample']) {
  it.each(['on', 'auto'] as const)('writes ' + JSON.stringify(body) + ' with ordinary %s framing', async submitMode => {
    const f = await terminal('codex', 80, codex(80, ['']));
    f.clock(() => {});
    await f.session.writeWithResult(body, { submitMode });
    expect(f.writes).toEqual([submitMode === 'auto' ? body + '\r' : body]);
  });
}

const paste = 'a'.repeat(1300) + '\r\n' + 'b'.repeat(1305);

it('keeps a final CRLF inside the paste before automatic submission', async () => {
  const body = paste + '\r\n';
  const f = await terminal('codex', 80, '\x1b[?2004h' + codex(80, ['']));
  f.clock(() => f.paint(codex(80, ['[Pasted Content 2609 chars]'])));
  await f.session.writeWithResult(body, { submitMode: 'auto' });
  expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~', '\r']);
});

it.each([
  ['[Pasted Content 2607 chars]', true],
  ['[Pasted Content 2606 chars]', true],
  ['[Pasted Content 2608 chars]', false],
  ['[Pasted Content 2605 chars]', false],
  ['[Pasted Content 2607 chars] [Pasted Content 2607 chars]', false],
  ['[Pasted Content 2607 chars] extra', false],
] as const)('checks the complete delayed Codex placeholder %s', async (label, matches) => {
  const f = await terminal('codex', 80, '\x1b[?2004h' + codex(80, ['']));
  let painted = false;
  f.clock(ms => {
    if (!painted && ms >= 8_000) {
      expect(f.writes).not.toContain('\r');
      painted = true;
      f.paint(codex(80, [label]));
    }
  });
  const result = await f.session.writeWithResult(paste, { submitMode: 'on' });
  expect(painted).toBe(true);
  expect(f.writes.filter(write => write === '\r')).toHaveLength(matches ? 1 : 0);
  expect(result.submitRetried).toBe(false);
  if (!matches) expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
});

it('keeps a pre-existing placeholder and an edited continuation unsubmitted', async () => {
  const mark = '[Pasted Content 2607 chars]';
  const f = await terminal('codex', 80, codex(80, [mark]));
  expect(f.session['typedDraftVisible'](paste, new Set([mark]))).toBe(false);
  f.paint(codex(80, [...wrapped[80]!, 'more']));
  await f.session['renderer'].flush();
  expect(f.session['typedDraftVisible'](line, new Set())).toBe(false);
});

it('leaves an identical draft in the original box untouched', async () => {
  const f = await terminal('codex', 80, codex(80, wrapped[80]!));
  f.clock(() => {});
  const result = await f.session.writeWithResult(line, { submitMode: 'on' });
  expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'draft' });
  expect(f.writes).toEqual([]);
});

it('withholds a multiline body when the Codex box has disabled bracketed paste', async () => {
  const f = await terminal('codex', 80, codex(80, ['']));
  const result = await f.session.writeWithResult(paste, { submitMode: 'on' });
  expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  expect(f.writes).toEqual([]);
});

it('passes Escape and Ctrl+C in order while Codex is painting a paste', async () => {
  const f = await terminal('codex', 80, '\x1b[?2004h' + codex(80, ['']));
  const submit = f.session.writeWithResult(paste, { submitMode: 'on' });
  await vi.waitFor(() => expect(f.writes.length).toBeGreaterThan(0));
  const escape = f.session.write('\x1b', { humanInput: true });
  const interrupt = f.session.writeBinary(Buffer.from([3]));
  await Promise.all([escape, interrupt]);
  expect(submitOutcome(await submit)).toEqual({ outcome: 'withheld', reason: 'other-input-arrived' });
  expect(f.writes.slice(1)).toEqual(['\x1b', '\x03']);
});
