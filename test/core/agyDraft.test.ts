import { describe, expect, it } from 'vitest';
import { agy } from '../../src/agents/agy/index.js';
import type { NudgeView } from '../../src/agents/types.js';
import { NUDGE_QUIET_MS, nudgeVerdict } from '../../src/core/nudge.js';
import { ScreenRenderer } from '../../src/core/renderer.js';

const rule = '─'.repeat(80);
const first = 'Map ' + 'a'.repeat(72);
const expected = first + ' 東京港';
const rows = [rule, '> ' + first, '  東京港', rule, '? for shortcuts'];
const cursor = { x: 8, y: 2 }; // two spaces and three double-width characters
const view = { rows, cursor, expectedDraft: expected, viewportCols: 80 };
const readiness = (screen: NudgeView) => agy.nudge!.readiness(screen);

describe('scheduled task rows', () => {
  const daily = '  ● [06:48:12] cron (daily at 09:30) running';
  const minute = '  ● [12:03:57] cron (every minute) running';
  const footer = (count: number) => `auto · Example · high · ${count} task(s) · /tasks`;
  const idle = (count: number) => '? for shortcuts       ' + footer(count);
  const draftFooter = (count: number) => '                      ' + footer(count);
  const busyFooter = (count: number) => 'esc to cancel         ' + footer(count);
  const frame = [rule, '>', rule];
  const empty = { x: 2, y: 1 };

  it('reads an idle composer over a running task', () => {
    expect(readiness({ cursor: empty, rows: [...frame, minute, rule, idle(1)] })).toBe('ready');
  });

  it('accepts unfamiliar schedule wording inside a recognised cron row', () => {
    const task = minute.replace('every minute', 'weekdays at noon');
    expect(readiness({ cursor: empty, rows: [...frame, task, rule, idle(1)] })).toBe('ready');
  });

  it('holds mail when the live draft wraps after its rule and an older prompt is empty', async () => {
    const renderer = new ScreenRenderer({ cols: 80, rows: 12 });
    try {
      await renderer.write([rule, '>', rule + '> occupied', rule, minute, rule, draftFooter(1)].join('\r\n') +
        '\x1b[4;11H');
      const styled = renderer.styledLines().lines;
      expect(styled[3]).toMatchObject({ text: '> occupied', wrapped: true });
      expect(renderer.cursor).toEqual({ x: 10, y: 3 });
      expect(nudgeVerdict(agy, { rows: styled.map(line => line.text), styled, cursor: renderer.cursor,
        viewportRows: 12, unchangedMs: NUDGE_QUIET_MS })).toEqual({ ready: false, reason: 'input-box-not-found' });
    } finally {
      await renderer.dispose();
    }
  });

  it.each([{ count: 1, tasks: [minute] }, { count: 2, tasks: [daily, minute] }])(
    'preserves a draft and checks its exact text with $count task(s)', ({ tasks, count }) => {
      const screen = { cursor: { x: 6, y: 1 }, rows: [rule, '> pear', rule, ...tasks, rule, draftFooter(count)] };
      expect(readiness(screen)).toBe('draft');
      expect(readiness({ ...screen, expectedDraft: 'pear' })).toBe('ready');
      expect(readiness({ ...screen, expectedDraft: 'pears' })).toBe('draft');
    });

  it('reads consecutive task rows above a shared rule after a scheduled turn', () => {
    expect(readiness({ cursor: { x: 2, y: 3 }, rows: ['  bell', '', ...frame, daily, minute, rule, idle(2)] })).toBe('ready');
  });

  it.each([['>', 'busy'], ['> pear', 'draft']] as const)(
    'reads composer %s as %s during a scheduled turn', (composer, state) => {
      const rows = [rule, composer, rule, daily, minute, rule, busyFooter(2)];
      expect(readiness({ rows })).toBe(state);
      expect(readiness({ rows, expectedDraft: 'pear' })).toBe(state);
    });

  it('reads separately ruled task blocks under a wrapped draft', () => {
    const screen = { ...view, rows: [...rows.slice(0, -1), daily, rule, minute, rule, draftFooter(2)] };
    expect(readiness(screen)).toBe('ready');
    expect(readiness({ ...screen, cursor: { ...cursor, x: cursor.x - 1 } })).not.toBe('ready');
  });

  // Cron and status rows are independent of the framed input. Only the
  // interrupt cue supplies a busy reading.
  it.each([
    ['an unfamiliar row', [daily, rule, '  Checking status', rule, idle(2)], 'ready'],
    ['an unfamiliar row between tasks', [daily, '  Checking status', minute, rule, idle(2)], 'ready'],
    ['an invalid timestamp', [daily.replace('06:48:12', '06:88:12'), rule, idle(1)], 'ready'],
    ['an unfamiliar task state', [daily.replace('running', 'needs input'), rule, idle(1)], 'ready'],
    ['an empty schedule', [daily.replace('daily at 09:30', ''), rule, idle(1)], 'ready'],
    ['a missing rule', [daily, idle(1)], 'ready'],
    ['text on a rule', [daily, rule + ' More', idle(1)], 'ready'],
    ['a truncated task rule', [daily, rule.slice(0, 10), idle(1)], 'ready'],
    ['a missing footer', [daily, rule], 'ready'],
    ['a bare shortcuts footer', [daily, rule, '? for shortcuts'], 'ready'],
    ['a bare busy footer', [daily, rule, 'esc to cancel'], 'busy'],
    ['a missing tasks shortcut', [daily, rule, idle(1).replace(' · /tasks', '')], 'ready'],
    ['an incorrect shortcuts count', [daily, rule, idle(2)], 'ready'],
    ['an incorrect draft footer count', [daily, rule, draftFooter(11)], 'ready'],
    ['an incorrect busy count', [daily, rule, busyFooter(2)], 'busy'],
    ['output after the footer', [daily, rule, idle(1), 'More'], 'ready'],
  ] as const)('reads %s as %s from the live input', (_name, below, state) => {
    expect(readiness({ cursor: state === 'ready' ? empty : undefined, rows: [...frame, ...below] })).toBe(state);
  });

  it.each([
    ['shared upper rule', [rule, daily]],
    ['separate closing rule', [rule, daily, rule]],
    ['earlier group with a shared closing rule', [rule, daily, minute, rule, '']],
  ] as const)('reads the newer composer after a task block (%s)', (_layout, above) => {
    expect(readiness({ cursor: { x: 2, y: above.length + 1 }, rows: [...above, ...frame, minute, rule, idle(1)] })).toBe('ready');
  });
});

it('reads the insertion point in cells and keeps the wrapped draft occupied until its text is known', () => {
  expect(readiness(view)).toBe('ready');
  expect(readiness({ ...view, expectedDraft: undefined })).toBe('unknown');
  expect(readiness({ ...view, cursor: undefined })).not.toBe('ready');
  expect(readiness({ ...view, cursor: { x: 78, y: 1 } })).not.toBe('ready');
  expect(readiness({ ...view, expectedDraft: expected + '!' })).not.toBe('ready');
});

it('requires a width-driven wrap and a focused input', () => {
  expect(readiness({ ...view, expectedDraft: 'Map 東京港', rows: [rule, '> Map', ...rows.slice(2)] })).not.toBe('ready');
  expect(readiness({ ...view, rows: rows.slice(0, -1) })).toBe('ready');
  expect(readiness({ ...view, rows: [...rows, 'Another panel'] })).toBe('ready');
  const interrupted = { ...view, rows: ['esc to cancel', ...rows], cursor: { ...cursor, y: 3 } };
  expect(readiness(interrupted)).not.toBe('ready');
  expect(readiness({ ...interrupted, whenBusy: 'skip' })).not.toBe('ready');
});

it('reads a word split at the edge, including a continuation shaped like a rule', () => {
  const word = 'x'.repeat(78);
  const rest = '─'.repeat(12);
  const split = { ...view, rows: [rule, '> ' + word, '  ' + rest, rule, '? for shortcuts'],
    cursor: { x: 14, y: 2 }, expectedDraft: word + rest };
  expect(readiness(split)).toBe('ready');
  expect(readiness({ ...split, expectedDraft: word.slice(1) + rest })).not.toBe('ready');
});

it('counts literal spaces up to the cursor after a wrapped wide word', () => {
  const last = rows[2]!;
  const physicalRows = (tail: string) => (y: number) => ({
    text: y === cursor.y ? tail : rows[y]!.padEnd(view.viewportCols), spans: [],
  });
  const draft = { ...view, expectedDraft: expected + '  ', cursor: { ...cursor, x: cursor.x + 2 },
    untrimmedRow: physicalRows(last + ' '.repeat(72)) };
  expect(readiness(draft)).toBe('ready');
  expect(readiness({ ...draft, untrimmedRow: undefined })).toBe('ready');
  expect(readiness({ ...draft, cursor })).not.toBe('ready');
  expect(readiness({ ...draft, untrimmedRow: physicalRows(last + ' x') })).not.toBe('ready');
});

it('requires a full preceding row and an indented cursor for a final wrapped separator', () => {
  const body = 'b'.repeat(78);
  const frame = { ...view, rows: [rule, '> ' + body, '', rule, '? for shortcuts'],
    cursor: { x: 2, y: 2 }, expectedDraft: body + ' ' };
  expect(readiness(frame)).toBe('ready');
  expect(readiness({ ...frame, expectedDraft: body })).not.toBe('ready');
  expect(readiness({ ...frame, expectedDraft: body + '  ' })).not.toBe('ready');
  expect(readiness({ ...frame, cursor: { x: 1, y: 2 } })).not.toBe('ready');
  expect(readiness({ ...frame, rows: [rule, '> b', '', rule, '? for shortcuts'], expectedDraft: 'b ' })).not.toBe('ready');
});
