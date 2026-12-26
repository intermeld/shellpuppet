import { afterEach, expect, it, vi } from 'vitest';
import { submitOutcome } from '../../src/core/session.js';
import { barFrame, colours, completed, ink, mimoWelcome } from '../fixtures/opencodeMimoFrames.js';
import { recordedSession } from '../integration/recorded-nudge.js';

afterEach(() => { vi.restoreAllMocks(); });

async function terminal(agent: 'mimo' | 'muse' | 'claude', cols: number, initial: string, rows = 24,
  afterWrite?: (data: string) => string) {
  const f = recordedSession(agent, { cols, rows });
  Reflect.set(f.session, 'command', agent);
  if (afterWrite) f.observed.write = data => f.bytes(afterWrite(data));
  f.bytes(initial);
  await f.session['renderer'].flush();
  f.session['lastChange'] = Date.now() - 5_000;
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const clock = (tick: (ms: number) => void) => vi.spyOn(f.session, 'pauseSubmit').mockImplementation(ms => {
    now += ms;
    tick(now);
    return Promise.resolve();
  });
  return { session: f.session, writes: f.writes, paint: f.bytes, clock };
}

const clear = '\x1b[2J\x1b[H';
const at = (y: number, x = 0) => '\x1b[' + (y + 1) + ';' + (x + 1) + 'H';

const sample = 'amber '.repeat(10) + 'violet';
const narrow = [sample.slice(0, 47), sample.slice(48)];

it.each([
  { end: 78, fullAt: 350, enterAt: 500 },
  { end: 55, fullAt: 350, enterAt: 500 },
  { end: 55, fullAt: 2050, enterAt: 0 },
  { end: 55, fullAt: 2150, enterAt: 0 },
])('checks every MiMo redraw up to a complete line at $fullAt ms (edge $end)', async ({ end, fullAt, enterAt }) => {
  const editor = (body: string | string[], tick: number) => barFrame('mimo', {
    cols: 80, end, body, footer: '   ' + tick + '  tab select mode  ctrl+p settings',
  }).bytes;
  const empty = editor('', 0);
  const f = await terminal('mimo', 80, empty, 24, data => data === '\r' ? empty : editor('', 1));
  const checks = vi.spyOn(f.session, 'nudgeReadyWithLine');
  let now = 0;
  f.clock(ms => {
    if (f.writes.includes('\r')) return;
    now = ms;
    const full = end === 55 ? narrow : sample;
    f.paint(editor(ms >= fullAt ? full : ms >= 150 ? sample.slice(0, 33) : '', ms));
  });
  const result = await f.session.writeWithResult(sample, { submitMode: 'on' });
  expect(sample).toHaveLength(66);
  // Empty, half drawn, then complete. The status changes on every poll.
  // The last successful check is repeated immediately
  // before Enter. The final check sees the cleared editor.
  const observed = checks.mock.results.map(check => check.type === 'return' && check.value === true);
  expect(observed.slice(0, fullAt / 50)).toEqual(Array(fullAt / 50).fill(false));
  // A late echo has only the polls remaining before the normal deadline.
  expect(observed.slice(fullAt / 50)).toEqual(enterAt ? [true, true, true, true, true, false] :
    Array((2150 - fullAt) / 50).fill(true));
  expect(now).toBe(enterAt || 2150);
  expect(f.writes).toEqual(enterAt ? [sample, '\r'] : [sample]);
  if (!enterAt) expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
});

it.each(['changed', 'caret', 'hint', 'key'] as const)('withholds during a MiMo repaint with a %s', async state => {
  const box = (body: string, x?: number, bodyInk?: string) =>
    barFrame('mimo', { cols: 80, body, x, bodyInk }).bytes;
  const f = await terminal('mimo', 80, box(''));
  let key: Promise<string> | undefined;
  f.clock(ms => {
    if (ms === 350) f.paint(box(sample));
    if (ms !== 450) return;
    if (state === 'changed') f.paint(box(sample + '!'));
    if (state === 'caret') f.paint(box(sample, 5));
    if (state === 'hint') f.paint(box(sample, undefined, colours.grey));
    if (state === 'key') key = f.session.write('x', { humanInput: true });
  });
  const result = await f.session.writeWithResult(sample, { submitMode: 'on' });
  await key;
  expect(f.writes).toEqual(state === 'key' ? [sample, '\x15', 'x'] : [sample]);
  expect(submitOutcome(result)).toEqual({ outcome: 'withheld',
    reason: state === 'key' ? 'other-input-arrived' : 'line-not-seen' });
});

const narrowHint = ['Type your message... (type /', 'for commands)'];
it.each([
  { cols: 50, body: 'Indigo' }, { cols: 48, body: 'Indigo   ' },
  { cols: 50, body: ['Indigo   ', '   '] }, { cols: 54, body: ['Indigo', ''] },
  { cols: 50, body: ['Indigo', ' x'], withheld: true },
  { cols: 50, body: ['Indigo', '\u00a0'], withheld: true },
  { cols: 50, body: ['Indigo', '', ''], withheld: true },
  { cols: 50, body: ['Indigo ', '   '], x: 18, withheld: true },
  { cols: 50, body: ['Indigo', '   '], blankBefore: true, withheld: true },
  { cols: 50, body: ['Indigo', '   '], typedBefore: true, withheld: true },
])('checks a direct write over the narrow MiMo welcome screen (%#)', async ({ cols, body, x, withheld, blankBefore, typedBefore }) => {
  const parts = cols === 54 ? ['Type your message... (type / for', 'commands)'] : narrowHint;
  const start = barFrame('mimo', { ...mimoWelcome(cols, blankBefore ? '' : parts),
    bodyInk: typedBefore ? colours.typed : colours.grey }).bytes;
  const f = await terminal('mimo', cols, start, 24, data => barFrame('mimo',
    data === '\r' ? mimoWelcome(cols, '') : mimoWelcome(cols, body, x ?? 17)).bytes);
  f.clock(() => {});
  await f.session.writeWithResult('Indigo', { submitMode: 'on' });
  expect(f.writes).toEqual(typedBefore ? [] : withheld ? ['Indigo'] : ['Indigo', '\r']);
});

const followUp = 'Could you help me count the marigolds in tray six?  (Tab to accept)';
function mimoFollowUp(body: string, x: number, bodyInk = colours.typed) {
  return barFrame('mimo', { cols: 80, end: 78, body, x, bodyInk,
    prior: [...Array<string>(23).fill(''), completed('mimo'), ''] }).bytes;
}

it.each([
  { tail: ' ', send: true },
  { tail: '   ', before: mimoFollowUp(ink(colours.grey, 'ok  (Tab to accept)') +
    ink(colours.typed, ' '.repeat(47)), 5), send: true },
  { tail: '   ', before: mimoFollowUp('marigold '.repeat(7) + 'roses', 5, colours.grey), send: true },
  { tail: ' '.repeat(7), before: mimoFollowUp('Another idea  (Tab to accept)', 5, colours.grey), send: true },
  { tail: ' ', x: 72 },
  { tail: ' ', after: 'A' + sample.slice(1) },
  { tail: ' x' },
  { tail: ' ', x: 70 },
  { tail: ' ', before: mimoFollowUp(followUp, 5), held: true },
  { tail: ' ', before: mimoFollowUp('', 5) },
  { tail: '   ', before: mimoFollowUp(' '.repeat(70), 5) },
])('checks painted cells after the MiMo caret against the earlier suggestion (%#)', async ({ tail, x, before, after, send, held }) => {
  const f = await terminal('mimo', 80, before ?? mimoFollowUp(followUp, 5, colours.grey), 34,
    data => data === '\r' ? mimoFollowUp('', 5) : mimoFollowUp((after ?? sample) + tail, x ?? 71));
  f.clock(() => {});
  await f.session.writeWithResult(sample, { submitMode: 'on' });
  expect(f.writes).toEqual(held ? [] : send ? [sample, '\r'] : [sample]);
});

it('confirms a MiMo submission and accepts the next line after a blank repaint', async () => {
  const cleared = mimoFollowUp(' '.repeat(70), 5);
  const f = await terminal('mimo', 80, mimoFollowUp('', 5), 34,
    data => data === '\r' ? cleared : mimoFollowUp(data, 5 + data.length));
  f.clock(() => {});
  const first = await f.session.writeWithResult(sample, { submitMode: 'on' });
  const second = await f.session.writeWithResult('Indigo', { submitMode: 'on' });
  expect(f.writes).toEqual([sample, '\r', 'Indigo', '\r']);
  for (const result of [first, second]) expect(result).toMatchObject({ submitted: true, submitRetried: false });
});

it.each([
  { body: 'Blue', padding: '    ', x: 9 },
  { body: '水', padding: '  ', x: 7 },
  { body: 'Blue ', padding: '  ', x: 10 },
])('keeps the MiMo draft up to the insertion column (%#)', async ({ body, padding, x }) => {
  const f = await terminal('mimo', 80, mimoFollowUp(followUp, 5, colours.grey), 34,
    () => mimoFollowUp(body + padding, x));
  f.clock(() => {});
  await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual([body, '\r']);
});

it.each(['space', 'click', 'suffix'] as const)('holds a padded MiMo echo after a %s', async state => {
  const f = await terminal('mimo', 80, mimoFollowUp(followUp, 5, colours.grey), 34,
    () => mimoFollowUp(sample + ' ', 71));
  let input: Promise<string> | undefined;
  f.clock(ms => {
    if (ms !== 100) return;
    if (state === 'space') input = f.session.write(' ', { humanInput: true });
    if (state === 'click') input = f.session.write('\x1b[<0;72;27M', { terminalReport: true });
    if (state === 'suffix') f.paint(mimoFollowUp(sample + 'z', 71));
  });
  await f.session.writeWithResult(sample, { submitMode: 'on' });
  await input;
  expect(f.writes).not.toContain('\r');
});

const museBody = 'blue'.repeat(475);
const museLabel = '[Pasted Content 1900 chars]';
function voiceBox(value: string, x = value.length + 2, cols = 80) {
  const title = '── Voice input (Alt+V to start) ';
  const rule = (text = '') => '\x1b[2;38;2;103;108;116m' + text.padEnd(cols - 1, '─') + '\x1b[0m';
  return clear + [rule(title), '❯ ' + value, rule()].join('\r\n') + at(1, x);
}

it('takes one Enter for a new counted Muse paste even when its label remains', async () => {
  const f = await terminal('muse', 80, '\x1b[?2004h' + voiceBox(''), 24, () => voiceBox(museLabel));
  f.clock(() => {});
  await f.session.writeWithResult(museBody, { submitMode: 'on' });
  expect(f.writes).toEqual(['\x1b[200~' + museBody + '\x1b[201~', '\r']);
});

it.each([
  { count: '1,904', accept: true }, { count: '1903', accept: false },
  { count: '1905', accept: false }, { count: '1902', accept: false },
])('counts a Muse paste with CRLF and an astral character ($count)', async ({ count, accept }) => {
  const body = museBody + '🪻a\r\n';
  const f = await terminal('muse', 80, '\x1b[?2004h' + voiceBox(''), 24,
    data => voiceBox(data === '\r' ? '' : '[Pasted Content ' + count + ' chars]'));
  f.clock(() => {});
  await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~', ...(accept ? ['\r'] : [])]);
});

it.each([
  'notes ' + museLabel, museLabel + ' notes', museLabel + museLabel,
  museLabel + '\r\n  extra', museLabel + '\r\n', ' ' + museLabel,
  '[Pasted Content 19 notes 00 chars]', '[Pasted Content 1899 chars]',
  '\x1b[2m' + museLabel + '\x1b[0m',
])('rejects an ambiguous Muse label (%#)', async value => {
  const f = await terminal('muse', 80, '\x1b[?2004h' + voiceBox(''), 24,
    () => voiceBox(value, value.startsWith('\x1b') ? museLabel.length + 2 : value.length + 2));
  f.clock(() => {});
  await f.session.writeWithResult(museBody, { submitMode: 'on' });
  expect(f.writes).toEqual(['\x1b[200~' + museBody + '\x1b[201~']);
});

it.each(['earlier', 'unsettled', 'caret', 'frame', 'edited', 'approval', 'key', 'click'] as const)(
  'holds a counted Muse label when interrupted or unproved (%s)', async state => {
    const prior = state === 'earlier' ? at(12) + '❯ ' + museLabel + at(1, 2) : '';
    const label = voiceBox(museLabel);
    const f = await terminal('muse', 80, '\x1b[?2004h' + voiceBox('') + prior, 24, () => label);
    if (state === 'unsettled') {
      vi.spyOn(Date, 'now').mockReturnValue(Date.now());
      f.session['lastChange'] = Date.now();
    }
    let key: Promise<string> | undefined;
    f.clock(ms => {
      if (ms !== 100) return;
      if (state === 'click') key = f.session.write('\x1b[<0;3;2M', { terminalReport: true });
      if (state === 'caret') f.paint(at(1, 2));
      if (state === 'frame') f.paint(label.replace('Voice', 'Notes'));
      if (state === 'edited') f.paint(voiceBox(museLabel + '!'));
      if (state === 'approval') f.paint(at(5) + 'Would you like to run the following command?\r\n  Stage 1/2\r\n' +
        '  inspect sample\r\n⟩ 1. Approve\r\n  2. Abort the entire command (esc)' + at(1, museLabel.length + 2));
      if (state === 'key') key = f.session.write('x', { humanInput: true });
    });
    await f.session.writeWithResult(museBody, { submitMode: 'on' });
    await key;
    expect(f.writes).not.toContain('\r');
  });

it('accepts an automatic Muse paste with a line feed and one code point outside the basic plane', async () => {
  const body = museBody + '\n🪻';
  const f = await terminal('muse', 80, '\x1b[?2004h' + voiceBox(''), 24,
    data => voiceBox(data === '\r' ? '' : '[Pasted Content 1902 chars]'));
  f.clock(() => {});
  await f.session.writeWithResult(body, { submitMode: 'auto' });
  expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~', '\r']);
});

it.each([museLabel, 'notes'])('leaves an existing Muse draft alone (%#)', async draft => {
  const f = await terminal('muse', 80, '\x1b[?2004h' + voiceBox(draft));
  f.clock(() => {});
  await f.session.writeWithResult(museBody, { submitMode: 'on' });
  expect(f.writes).toEqual([]);
});

function museCount(n: number) {
  const label = '[Pasted Content ' + n + ' chars]';
  const row = '\x1b[1;38;2;202;211;217m' + label + '\x1b[0m';
  return voiceBox(row, label.length + 2) + at(3, 44) + 'Paste again to expand for editing' + at(1, label.length + 2);
}

it.each(['on', 'auto'] as const)('follows a growing Muse count past the old cutoff with %s submission', async submitMode => {
  const body = 'p'.repeat(900) + '\r\n' + 's'.repeat(900);
  const f = await terminal('muse', 80, '\x1b[?2004h' + voiceBox(''), 24, data => data === '\r' ? voiceBox('') : '');
  let now = 0;
  f.clock(ms => {
    if (f.writes.includes('\r')) return;
    now = ms;
    if (ms < 1600) return;
    // Muse reads 40 characters per poll. Pausing at 1801 cannot prove CRLF.
    f.paint(museCount(ms >= 2850 ? 1802 : Math.min(1801, 1014 + (ms - 1600) / 50 * 40)));
  });
  await f.session.writeWithResult(body, { submitMode });
  expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~', '\r']);
  expect(now).toBe(3000);
});

it.each(['lower', 'over', 'another label', 'other text', 'lost focus', 'cleared', 'approval', 'key'] as const)(
  'ends a growing Muse paste immediately on %s even if the right label returns', async state => {
    const f = await terminal('muse', 80, '\x1b[?2004h' + voiceBox(''));
    let now = 0;
    let key: Promise<string> | undefined;
    f.clock(ms => {
      now = ms;
      if (ms < 150) f.paint(museCount(1000 + ms));
      else if (ms > 150) f.paint(museCount(1900));
      else if (state === 'lower') f.paint(museCount(1099));
      else if (state === 'over') f.paint(museCount(1901));
      else if (state === 'another label') f.paint(voiceBox(museLabel + museLabel));
      else if (state === 'other text') f.paint(voiceBox('notes'));
      else if (state === 'lost focus') f.paint(at(3));
      else if (state === 'cleared') f.paint(voiceBox(''));
      else if (state === 'approval') f.paint(museCount(1150) + at(5) +
        'Would you like to run the following command?\r\n  Stage 1/2\r\n  inspect sample\r\n⟩ 1. Approve\r\n  2. Abort the entire command (esc)' +
        at(1, museLabel.length + 2));
      else key = f.session.write('x', { humanInput: true });
    });
    await f.session.writeWithResult(museBody, { submitMode: 'on' });
    await key;
    expect(f.writes).not.toContain('\r');
    expect(now).toBe(150);
  });

it.each(['stopped', 'creeping'] as const)('bounds a %s Muse paste', async state => {
  const f = await terminal('muse', 80, '\x1b[?2004h' + voiceBox(''));
  let now = 0;
  f.clock(ms => {
    now = ms;
    f.paint(museCount(state === 'stopped' ? 1011 : 1011 + ms / 50));
  });
  await f.session.writeWithResult(museBody, { submitMode: 'on' });
  expect(f.writes).toEqual(['\x1b[200~' + museBody + '\x1b[201~']);
  expect(now).toBe(state === 'stopped' ? 450 : 2400 + 3 * 1900);
});

function shortMuse(lines: string[]) {
  return voiceBox(lines.join('\r\n  '), 2, 120) + at(lines.length, 2 + lines.at(-1)!.length);
}

for (const submitMode of ['auto', 'on'] as const) {
  it.each([2, 3, 4, 5])('submits a visible %i-line Muse draft once (' + submitMode + ')', async count => {
    const lines = count === 2 ? ['Sketch', 'Rose'] : ['Sketch', '', 'Rose', '    Iris', 'Water'].slice(0, count);
    const body = lines.join(count === 4 ? '\r\n' : '\n');
    const f = await terminal('muse', 120, '\x1b[?2004h' + shortMuse(['']), 34, () => shortMuse(lines));
    f.clock(() => {});
    await f.session.writeWithResult(body, { submitMode });
    expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~', '\r']);
  });
}

it('starts a fresh quiet period when Muse folds a visible draft directly to its final count', async () => {
  const lines = Array<string>(12).fill('v'.repeat(100));
  const body = lines.join('\n');
  const f = await terminal('muse', 120, '\x1b[?2004h' + shortMuse(['']), 34,
    data => shortMuse(data === '\r' ? [''] : lines));
  let now = 0;
  f.clock(ms => {
    if (f.writes.includes('\r')) return;
    now = ms;
    if (ms === 350) f.paint(shortMuse(['[Pasted Content 1211 chars]']));
  });
  await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~', '\r']);
  expect(now).toBe(500);
});

it('submits a two-line Muse draft with a soft wrap before the hard break', async () => {
  const first = 'r'.repeat(117);
  const body = first + 'bud\nSecond';
  const f = await terminal('muse', 120, '\x1b[?2004h' + shortMuse(['']), 34,
    data => shortMuse(data === '\r' ? [''] : [first, 'bud', 'Second']));
  f.clock(() => {});
  await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~', '\r']);
});

it.each(['prefix', 'inside', 'suffix', 'lost line', 'wrong caret', 'dim', 'extra row'] as const)(
  'withholds a changed visible Muse paste (%s)', async state => {
    const lines = ['Rose', 'Iris', 'Lily'];
    const body = lines.join('\n');
    if (state === 'prefix') lines[0] = 'My Rose';
    if (state === 'inside') lines[1] = 'Iris!';
    if (state === 'suffix') lines[2] = 'Lily.';
    if (state === 'lost line') lines.splice(1, 1);
    if (state === 'extra row') lines.push('');
    const draft = shortMuse(lines);
    const f = await terminal('muse', 120, '\x1b[?2004h' + shortMuse(['']), 34, () =>
      state === 'wrong caret' ? draft + at(2, 2) :
      state === 'dim' ? draft.replace('Iris', '\x1b[2mIris\x1b[0m') : draft);
    f.clock(() => {});
    await f.session.writeWithResult(body, { submitMode: 'auto' });
    expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~']);
  });

function claudeBox(rows: string[], separator = ' ', status = [
  '  Haiku' + 'ctrl+g to edit in Notepad'.padStart(112), '  ? for shortcuts',
]) {
  const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(120) + '\x1b[0m';
  const text = rows.map((piece, i) => (i ? '  ' : '❯' + separator) + piece);
  return clear + [rule, ...text, rule, ...status].join('\r\n') + at(rows.length, 2 + rows.at(-1)!.length);
}

const flowers = 'Roses\nLilies\nAnemones';
const twenty = Array.from({ length: 20 }, (_, i) => 'Tray ' + i);
const wide = 'v'.repeat(118);
const bouquet = 'tulip '.repeat(19).trimEnd();

it.each([
  { body: flowers },
  { body: 'Oak\nElm', separator: '\u00a0' },
  { body: 'Top\r\n\r\n    Underneath\r\n' },
  { body: '\nTwo\n\n\nFive\n' },
  { body: twenty.join('\n') },
  { body: 'Roses\n' + wide + 'ase\n  Last', pieces: ['Roses', wide, 'ase', '  Last'] },
  { body: bouquet + ' marigold\nIris', pieces: [bouquet, 'marigold', 'Iris'] },
])('proves every hard break and wrap in the Claude box (%#)', async ({ body, pieces, separator }) => {
  const empty = claudeBox(['']);
  const f = await terminal('claude', 120, '\x1b[?2004h' + empty, 34,
    () => claudeBox(pieces ?? body.split(/\r?\n/u), separator));
  f.clock(() => {});
  await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~', '\r']);
});

it.each([
  { body: flowers, pieces: ['Roses', 'Anemones'] },
  { body: flowers, pieces: ['Roses', 'Lilies', 'Anemones', ''] },
  { body: flowers, pieces: ['Roses', '  Lilies', 'Anemones'] },
  { body: flowers, pieces: ['Roses', 'Lilies', 'more', 'Anemones'] },
  { body: 'A\n\nB', pieces: ['A', 'B'] },
  { body: 'A\nB\n', pieces: ['A', 'B'] },
  { body: 'A\n\tB', pieces: ['A', '    B'] },
  { body: 'A\n  B', pieces: ['A', 'B'] },
  { body: 'A\nwide', pieces: ['A', 'wi', 'de'] },
  { body: twenty.concat(twenty).join('\n'), pieces: twenty },
])('withholds a partially visible or edited Claude draft (%#)', async ({ body, pieces }) => {
  const f = await terminal('claude', 120, '\x1b[?2004h' + claudeBox(['']), 34, () => claudeBox(pieces));
  f.clock(() => {});
  const result = await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~']);
  expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
});

it.each(['key', 'changed', 'caret', 'question', 'dim', 'frame'] as const)(
  'rechecks the entire Claude editor before Enter (%s)', async state => {
    const ready = claudeBox(flowers.split('\n'));
    const f = await terminal('claude', 120, '\x1b[?2004h' + claudeBox(['']), 34, () => ready);
    let key: Promise<string> | undefined;
    f.clock(ms => {
      if (ms !== 100) return;
      if (state === 'changed') f.paint(ready.replace('Lilies', 'Lilies!'));
      if (state === 'caret') f.paint(at(2, 3));
      if (state === 'question') f.paint(at(7) + 'Do you want to proceed?\r\n❯ 1. Yes\r\n  2. No' + at(3, 10));
      if (state === 'dim') f.paint(ready.replace('Lilies', '\x1b[2mLilies\x1b[0m'));
      if (state === 'frame') f.paint(ready.replace('─', '-'));
      if (state === 'key') key = f.session.write('x', { humanInput: true });
    });
    await f.session.writeWithResult(flowers, { submitMode: 'on' });
    await key;
    expect(f.writes).not.toContain('\r');
  });

it.each(['already there', 'no paste framing'])('holds a multiline Claude write before typing (%s)', async state => {
  const initial = state === 'already there' ? '\x1b[?2004h' + claudeBox(flowers.split('\n')) : claudeBox(['']);
  const f = await terminal('claude', 120, initial, 34);
  f.clock(() => {});
  await f.session.writeWithResult(flowers, { submitMode: 'on' });
  expect(f.writes).toEqual([]);
});

const longPair = 'a'.repeat(900) + '\r\n' + 'b'.repeat(900);
const four = flowers + '\nPoppies';
const folded = '[Pasted text #12 +3 lines]';
const expand = 'paste again to expand';
function foldedBox(label = folded, extra: string[] = [], status: string[] = []) {
  return claudeBox([label, ...extra], '\u00a0', [...status, '  ' + expand]);
}

const firstPaste = '[Pasted text #1 +3 lines]';
const model = '  Haiku 5.5 xhigh ░░░░░░░░░░ 0%';
const suggestion = 'Try "edit the flower list"';

it.each([
  { status: [model] },
  { status: [model, '  Garden notebook'] },
  { before: claudeBox(['\x1b[2m' + suggestion + '\x1b[0m']) + at(1, 2) },
  { before: claudeBox(['\x1b[2m' + suggestion + '\x1b[0m']) + at(1, 2), status: [model] },
])('accepts a fresh Claude label with its own hint below the box (%#)', async ({ before, status }) => {
  const f = await terminal('claude', 120, '\x1b[?2004h' + (before ?? claudeBox([''])), 34,
    () => foldedBox(firstPaste, [], status));
  f.clock(() => {});
  await f.session.writeWithResult(four, { submitMode: 'on' });
  expect(f.writes).toEqual(['\x1b[200~' + four + '\x1b[201~', '\r']);
});

it.each([
  { after: foldedBox().replace(expand, 'Notes: ' + expand) },
  { after: foldedBox().replace(expand, expand + ' later') },
  { before: claudeBox([suggestion]) + at(1, 2) },
  { before: claudeBox(['T\x1b[2m' + suggestion.slice(1) + '\x1b[0m']) + at(1, 2) },
  { before: claudeBox(['\x1b[2m' + suggestion + '\x1b[0m']) + at(8) + folded + at(1, 2) },
  { before: claudeBox(['\x1b[2mPress up to edit queued messages\x1b[0m'], '\u00a0') + at(1, 2) },
  { before: claudeBox(['\x1b[2m' + suggestion + '\x1b[0m notes']) + at(1, 2) },
  { before: claudeBox(['\x1b[2m' + suggestion + '\x1b[0m']) + at(1, 3) },
])('withholds for personal Claude status text or a draft at the caret (%#)', async ({ before, after }) => {
  const f = await terminal('claude', 120, '\x1b[?2004h' + (before ?? claudeBox([''])), 34,
    () => after ?? foldedBox());
  f.clock(() => {});
  await f.session.writeWithResult(four, { submitMode: 'on' });
  expect(f.writes).not.toContain('\r');
});

it.each([
  { body: longPair, label: '[Pasted text #2 +1 line]' },
  { body: flowers, label: '[Pasted text #12 +2 lines]' },
  { body: four, label: folded },
  { body: 'Lilies\r\n\r\nRoses\r\n', label: folded },
  { body: 'lily '.repeat(380), label: '[Pasted text #12]' },
  { body: twenty.join('\n'), label: '[Pasted text #12 +19 lines]' },
])('sends one Enter for an isolated new Claude paste number (%#)', async ({ body, label }) => {
  const before = claudeBox(['']) + at(11) + 'Earlier [Pasted text #11]' + at(1, 2);
  const f = await terminal('claude', 120, '\x1b[?2004h' + before, 34, () => foldedBox(label));
  f.clock(() => {});
  const result = await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~', '\r']);
  expect(result.submitRetried).toBe(false);
});

it.each([
  { after: foldedBox('[Pasted text #12]') },
  { after: foldedBox('[Pasted text #12 +4 lines]') },
  { after: foldedBox('[Pasted text #2 +1 lines]'), body: longPair },
  { after: foldedBox('[Pasted text #12 +2 line]'), body: flowers },
  { after: foldedBox('[Pasted text #2 +1 line]'), body: flowers },
  { after: foldedBox('[Pasted text #12 +2 lines]'), body: longPair },
  { after: foldedBox('[Pasted text #12 +0 lines]'), body: 'a'.repeat(1900) },
  { after: foldedBox('notes ' + folded) }, { after: foldedBox(folded + ' notes') },
  { after: foldedBox(folded + folded) }, { after: foldedBox(folded, ['']) },
  { after: foldedBox().replace(expand, 'other hint') },
  { after: foldedBox() + at(1, 2) },
  { after: foldedBox() + at(8) + 'Do you want to proceed?\r\n❯ 1. Yes\r\n  2. No' + at(1, folded.length + 2) },
  { before: claudeBox(['']) + at(8) + 'Old [Pasted text #8] and [Pasted text #12 +7 lines]' + at(1, 2) },
  { before: claudeBox(['']) + at(1, 4) },
  { before: claudeBox(['notes']) },
  { before: claudeBox(['', '']) },
  { before: clear + 'Loading' },
  { before: claudeBox(['']) + at(8) + '✻ Thinking…' + at(1, 2) },
])('refuses a Claude label without a clean baseline, count, frame and caret (%#)', async ({ before, after, body }) => {
  const f = await terminal('claude', 120, '\x1b[?2004h' + (before ?? claudeBox([''])), 34, () => after ?? foldedBox());
  f.clock(() => {});
  await f.session.writeWithResult(body ?? four, { submitMode: 'on' });
  expect(f.writes).not.toContain('\r');
});

it.each(['unsettled', 'key', 'paste', 'click', 'binary click', 'new label', 'extra text'] as const)(
  'invalidates the folded Claude paste on %s', async state => {
    const f = await terminal('claude', 120, '\x1b[?2004h' + claudeBox(['']), 34, () => foldedBox());
    if (state === 'unsettled') {
      vi.spyOn(Date, 'now').mockReturnValue(Date.now());
      f.session['lastChange'] = Date.now();
    }
    let input: Promise<unknown> | undefined;
    f.clock(ms => {
      if (ms !== 100) return;
      if (state === 'key') input = f.session.write('x', { humanInput: true });
      if (state === 'paste') input = f.session.write('\x1b[200~notes\x1b[201~', { humanInput: true });
      if (state === 'click') input = f.session.write('\x1b[<0;3;2M', { terminalReport: true });
      if (state === 'binary click') input = f.session.writeBinary(Buffer.from([27, 91, 77, 32, 35, 34]), { terminalReport: true });
      if (state === 'new label') f.paint(foldedBox(folded.replace('#12', '#13')));
      if (state === 'extra text') f.paint(foldedBox(folded + 'x'));
    });
    await f.session.writeWithResult(four, { submitMode: 'on' });
    await input;
    expect(f.writes).not.toContain('\r');
  });
