import { expect, it } from 'vitest';
import { ScreenAge } from '../../src/daemon/screenAge.js';
import { unchangedLabel, unchangedMinutes } from '../../src/core/types.js';

it('times repeated visible text independently for each live session', () => {
  const ages = new ScreenAge();
  const a = {}, b = {};
  expect(ages.elapsed(a, 1_000)).toBe(0);
  ages.observe(a, 'Waiting for an unknown widget', 1_000);
  ages.observe(b, '', 30_000);
  ages.observe(a, 'Waiting for an unknown widget', 60_000);
  expect(ages.elapsed(a, 61_000.9)).toBe(60_000);
  expect(ages.elapsed(b, 61_000)).toBe(31_000);
  ages.observe(a, 'A new result', 70_000);
  expect(ages.elapsed(a, 69_999)).toBe(0);
  expect(ages.elapsed(a, 70_025)).toBe(25);
});

it.each([
  ['⠋ Working (59s)', '⠹ Working (1m 2s)'],
  ['   | Thinking… 3.1s', '   / Thinking… 4.7s'],
  ['✻ Reading… (12s · 14 tokens)', '✽ Reading… (22s · 14 tokens)'],
  ['waiting\nStatus 09:59:58', 'waiting\nStatus 10:00:03'],
  ['waiting\n12:03', 'waiting\n12:04'],
])('ignores ordinary animation in %s', (before, after) => {
  const ages = new ScreenAge(), session = {};
  ages.observe(session, before, 0);
  ages.observe(session, after, 5_000);
  expect(ages.elapsed(session, 10_000)).toBe(10_000);
});

it.each([
  ['step 4', 'step 5'],
  ['⠋ Reading (3s)', '⠹ Writing (4s)'],
  ['⠋ 4 files (3s)', '⠹ 5 files (4s)'],
  ['meeting at 12:30\nready', 'meeting at 12:31\nready'],
  ['first\nsecond', 'second\nfirst'],
])('counts visible changes in %s', (before, after) => {
  const ages = new ScreenAge(), session = {};
  ages.observe(session, before, 0);
  ages.observe(session, after, 5_000);
  expect(ages.elapsed(session, 10_000)).toBe(5_000);
});

it('shows whole minutes from one minute and validates a positive filter', () => {
  expect(unchangedLabel(undefined)).toBe('');
  expect(unchangedLabel(59_999)).toBe('');
  expect(unchangedLabel(60_000)).toBe('  unchanged 1m');
  expect(unchangedLabel(3_600_000)).toBe('  unchanged 1h');
  expect(unchangedLabel(8_040_999)).toBe('  unchanged 2h 14m');
  expect(unchangedMinutes('14')).toBe(14);
  for (const bad of ['', '0', '-1', '1.2', '1e2', 'many', '999999999999999']) {
    expect(unchangedMinutes(bad)).toBeUndefined();
  }
});
