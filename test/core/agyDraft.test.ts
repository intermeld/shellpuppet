import { describe, expect, it } from 'vitest';
import { agy } from '../../src/agents/agy/index.js';
import type { NudgeView } from '../../src/agents/types.js';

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
  const frame = [rule, '>', rule];

  it('reads an idle composer over a running task', () => {
    expect(readiness({ rows: [...frame, minute, rule, idle(1)] })).toBe('ready');
  });

  it.each([{ count: 1, tasks: [minute] }, { count: 2, tasks: [daily, minute] }])(
    'preserves a draft and checks its exact text with $count task(s)', ({ tasks, count }) => {
      const screen = { rows: [rule, '> pear', rule, ...tasks, rule, draftFooter(count)] };
      expect(readiness(screen)).toBe('draft');
      expect(readiness({ ...screen, expectedDraft: 'pear' })).toBe('ready');
      expect(readiness({ ...screen, expectedDraft: 'pears' })).toBe('draft');
    });

  it('reads consecutive task rows above a shared rule after a scheduled turn', () => {
    expect(readiness({ rows: ['  bell', '', ...frame, daily, minute, rule, idle(2)] })).toBe('ready');
  });

  it.each(['>', '> pear'])('holds a nudge during a scheduled turn with composer %s', composer => {
    const rows = [rule, composer, rule, daily, minute, rule, 'esc to cancel       ' + footer(2)];
    expect(readiness({ rows })).toBe('unknown');
  });

  it('reads separately ruled task blocks under a wrapped draft', () => {
    const screen = { ...view, rows: [...rows.slice(0, -1), daily, rule, minute, rule, draftFooter(2)] };
    expect(readiness(screen)).toBe('ready');
    expect(readiness({ ...screen, cursor: { ...cursor, x: cursor.x - 1 } })).not.toBe('ready');
  });

  it.each([
    ['an unfamiliar row', [daily, rule, '  Checking status', rule, idle(2)]],
    ['an unfamiliar row between tasks', [daily, '  Checking status', minute, rule, idle(2)]],
    ['an invalid timestamp', [daily.replace('06:48:12', '06:88:12'), rule, idle(1)]],
    ['an unfamiliar task state', [daily.replace('running', 'needs input'), rule, idle(1)]],
    ['an empty schedule', [daily.replace('daily at 09:30', ''), rule, idle(1)]],
    ['a missing rule', [daily, idle(1)]],
    ['text on a rule', [daily, rule + ' More', idle(1)]],
    ['a missing footer', [daily, rule]],
    ['output after the footer', [daily, rule, idle(1), 'More']],
    ['a foreground turn', [minute, rule, 'esc to cancel       ' + footer(1)]],
  ] as const)('holds a nudge for %s', (_name, below) => {
    expect(readiness({ rows: [...frame, ...below] })).toBe('unknown');
  });

  it('rejects a task block above the composer', () => {
    expect(readiness({ rows: [rule, daily, rule, '>', rule, idle(1)] })).toBe('unknown');
  });
});

it('reads the insertion point in cells and keeps the wrapped draft occupied until its text is known', () => {
  expect(readiness(view)).toBe('ready');
  expect(readiness({ ...view, expectedDraft: undefined })).toBe('unknown');
  expect(readiness({ ...view, cursor: undefined })).not.toBe('ready');
  expect(readiness({ ...view, cursor: { x: 78, y: 1 } })).not.toBe('ready');
  expect(readiness({ ...view, expectedDraft: expected + '!' })).not.toBe('ready');
});

it('requires a width-driven wrap and the live composer footer', () => {
  expect(readiness({ ...view, expectedDraft: 'Map 東京港', rows: [rule, '> Map', ...rows.slice(2)] })).not.toBe('ready');
  expect(readiness({ ...view, rows: rows.slice(0, -1) })).not.toBe('ready');
  expect(readiness({ ...view, rows: [...rows, 'Another panel'] })).not.toBe('ready');
  expect(readiness({ ...view, rows: ['esc to cancel', ...rows], cursor: { ...cursor, y: 3 } })).not.toBe('ready');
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
  const draft = { ...view, expectedDraft: expected + '  ', cursor: { ...cursor, x: cursor.x + 2 },
    untrimmedRow: () => ({ text: last + ' '.repeat(72), spans: [] }) };
  expect(readiness(draft)).toBe('ready');
  expect(readiness({ ...draft, untrimmedRow: undefined })).toBe('ready');
  expect(readiness({ ...draft, cursor })).not.toBe('ready');
  expect(readiness({ ...draft, untrimmedRow: () => ({ text: last + ' x', spans: [] }) })).not.toBe('ready');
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
