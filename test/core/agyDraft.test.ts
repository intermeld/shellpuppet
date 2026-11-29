import { expect, it } from 'vitest';
import { agy } from '../../src/agents/agy/index.js';
import type { NudgeView } from '../../src/agents/types.js';

const rule = '─'.repeat(80);
const first = 'Map ' + 'a'.repeat(72);
const expected = first + ' 東京港';
const rows = [rule, '> ' + first, '  東京港', rule, '? for shortcuts'];
const cursor = { x: 8, y: 2 }; // two spaces and three double-width characters
const view = { rows, cursor, expectedDraft: expected, viewportCols: 80 };
const readiness = (screen: NudgeView) => agy.nudge!.readiness(screen);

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
