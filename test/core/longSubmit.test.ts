import { afterEach, expect, it, vi } from 'vitest';
import { submitOutcome } from '../../src/core/session.js';
import { barFrame, colours, completed, ink } from '../fixtures/opencodeMimoFrames.js';
import { recordedSession } from '../integration/recorded-nudge.js';

afterEach(() => { vi.restoreAllMocks(); });

async function terminal(agent: 'mimo', cols: number, initial: string, rows = 24,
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
