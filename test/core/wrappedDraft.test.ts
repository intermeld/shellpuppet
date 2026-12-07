import { expect, it } from 'vitest';
import { matchesWrappedDraft } from '../../src/agents/nudgeReading.js';

it('requires every row and separator to follow a measured wrap', () => {
  expect(matchesWrappedDraft(['one', 'two'], 'one two', 6)).toBe(true);
  expect(matchesWrappedDraft(['one', 'two'], 'one two', 7)).toBe(false);
  expect(matchesWrappedDraft(['abc', ' 界'], 'abc  界', 4)).toBe(true);
  expect(matchesWrappedDraft(['abc', '  界'], 'abc  界', 4)).toBe(false);
  expect(matchesWrappedDraft(['x', 'e\u0301界', '尾'], 'xe\u0301界尾', 3, 1)).toBe(true);
  expect(matchesWrappedDraft(['ab', '', 'c'], 'ab      c', 4)).toBe(true);
  for (const other of ['a\tb', 'ab!', 'ab ', '\nab', '  ab']) {
    expect(matchesWrappedDraft(['a', 'b'], other, 1)).toBe(false);
  }
});
