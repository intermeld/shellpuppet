import { expect, it } from 'vitest';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { decisionAtNewWidth, visibleDecision } from '../../src/core/promptText.js';
import { musePermission } from '../fixtures/musePermission.js';

function decision(rows: string[], cols: number) {
  const prompt = detectPrompt(rows.join('\n'), 'muse', undefined, undefined, true, undefined, cols)!;
  expect(prompt.notice?.kind).toBe('permission');
  return visibleDecision(prompt.options)!;
}

it('compares the complete Muse command and argument list across changes of width', () => {
  const before = decision(musePermission(80), 80);
  for (const cols of [63, 83, 120]) {
    const next = decision(musePermission(cols), cols);
    expect(next.exact).not.toBe(before.exact);
    expect(decisionAtNewWidth(before, next)).toBeDefined();
    expect(decisionAtNewWidth(next, before)).toBeDefined();
  }
});

it('uses the width of the Muse input rule when only the painted text is available', () => {
  const read = (cols: number) => {
    const border = '── Voice input (Alt+V to start) '.padEnd(cols, '─');
    const prompt = detectPrompt([border, ...musePermission(cols)].join('\n'), 'muse')!;
    return visibleDecision(prompt.options)!;
  };
  expect(decisionAtNewWidth(read(80), read(83))).toBeDefined();
});

it('restores a space at a word break, preserving written spaces inside the command', () => {
  const rows = musePermission(120, 'inspect "a  b" --mode quick');
  const split = [...rows];
  split.splice(2, 1, '  $ inspect "a  b"', '    --mode quick');
  const before = decision(split, 80);
  expect(decisionAtNewWidth(before, decision(rows, 120))).toBeDefined();
  for (const changed of ['inspect "a b" --mode quick', 'inspect "a  b"--mode quick', 'inspect "a  b"  --mode quick']) {
    expect(decisionAtNewWidth(before, decision(musePermission(120, changed), 120))).toBeUndefined();
  }
});

it('keeps command, arguments, stage and choices separate on a Muse resize', () => {
  const before = decision(musePermission(80), 80);
  for (const [from, to] of [['quick', 'slow'], ['quick', ' quick'], ['file', 'files'], ['file', ' file'],
    ['1/2', '2/2'], ['Always allow', 'Allow for now'], ['    mode', '    code']] as const) {
    const rows = musePermission(83).map(row => row.replace(from, to));
    expect(rows).not.toEqual(musePermission(83));
    expect(decisionAtNewWidth(before, decision(rows, 83))).toBeUndefined();
  }
});

it('keeps spaces written after a terminal wrap inside a Muse command', () => {
  const command = 'inspect ' + 'x'.repeat(68);
  const rows = musePermission(80, command, 'path');
  rows.splice(3, 0, '    --check');
  const cells = rows.map((text, i) => ({ text, wrapped: i === 3, confirmedWrap: i === 3 }));
  const prompt = detectPrompt(rows.join('\n'), 'muse', 24, undefined, true, () => cells, 80)!;
  const before = visibleDecision(prompt.options)!;
  expect(decisionAtNewWidth(before, decision(musePermission(120, command + '    --check', 'path'), 120))).toBeDefined();
  expect(decisionAtNewWidth(before, decision(musePermission(120, command + '--check', 'path'), 120))).toBeUndefined();
});

it('compares both ends of a shortened Muse command after joining each side separately', () => {
  const partial = (cols: number, count: number) => {
    const rows = musePermission(cols);
    rows.splice(3, 0, '    … ' + count + ' command rows omitted');
    return decision(rows, cols);
  };
  for (const count of [2, 3]) {
    expect(decisionAtNewWidth(partial(80, 3), partial(83, count))).toBeDefined();
  }
  expect(decisionAtNewWidth(partial(120, 3), partial(130, 3))).toBeDefined();
  const short = musePermission(80, 'inspect first');
  short.splice(3, 0, '    part', '    … 3 command rows omitted', '    final', '    part');
  const before = decision(short, 80);
  for (const text of ['inspect first part and final part', 'inspect first part then final part']) {
    expect(decisionAtNewWidth(before, decision(musePermission(120, text), 120))).toBeDefined();
  }
  for (const text of ['inspect first other final part', 'inspect first part final item', 'inspect first part']) {
    expect(decisionAtNewWidth(before, decision(musePermission(120, text), 120))).toBeUndefined();
  }
});
