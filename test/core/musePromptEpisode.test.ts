import { expect, it } from 'vitest';
import { detectPrompt, MusePromptSettler, MUSE_MENU_SETTLE_MS } from '../../src/core/promptDetector.js';
import { decisionAtNewWidth, visibleDecision } from '../../src/core/promptText.js';
import { hiddenMarker, hideReasoning, signatureFor } from '../../src/core/reasoning.js';
import { ScreenRenderer } from '../../src/core/renderer.js';
import { musePermission, omittedMusePermission } from '../fixtures/musePermission.js';

function decision(rows: string[], cols: number) {
  const prompt = detectPrompt(rows.join('\n'), 'muse', undefined, undefined, true, undefined, cols)!;
  expect(prompt.notice?.kind).toBe('permission');
  return visibleDecision(prompt.options)!;
}

it('compares all the arguments when Muse hides the entire command at both widths', () => {
  const narrow = decision(omittedMusePermission(80), 80);
  const wide = decision(omittedMusePermission(83), 83);
  expect(decisionAtNewWidth(narrow, wide)).toBeDefined();
  expect(decisionAtNewWidth(wide, narrow)).toBeDefined();
  const argv = omittedMusePermission(80).slice(4, 17).map(row => row.slice(16)).join('');
  expect(wide.fields).toContainEqual({ kind: 'data', text: '  Current argv: ' + argv });
  for (const [from, to] of [['1/2', '2/2'], ['13.txt', '99.txt'], ['workspace', 'directory']] as const) {
    const changed = omittedMusePermission(83).map(row => row.replace(from, to));
    expect(changed).not.toEqual(omittedMusePermission(83));
    expect(decisionAtNewWidth(narrow, decision(changed, 83))).toBeUndefined();
  }
});

it('joins Current argv without inventing a space when a row ends early', () => {
  const rows = musePermission(80, 'inspect', 'directory');
  rows.splice(4, 1, '  Current argv: ["inspect","direc', '                tory"]');
  const before = decision(rows, 80);
  expect(decisionAtNewWidth(before, decision(musePermission(120, 'inspect', 'directory'), 120))).toBeDefined();
  expect(decisionAtNewWidth(before, decision(musePermission(120, 'inspect', 'direc tory'), 120))).toBeUndefined();
});

it('preserves the exact spaces at an argument slice and drops padding after the last slice', () => {
  for (const count of [1, 2, 4]) {
    const word = 'x'.repeat(52 - count);
    const argument = word + ' '.repeat(count) + 'tail';
    const rows = musePermission(80, 'inspect', argument);
    expect(rows[4]).toBe('  Current argv: ["inspect","' + word + ' '.repeat(count));
    rows[5] += '     ';
    const before = decision(rows, 80);
    const after = (text: string) => decision(musePermission(120, 'inspect', text), 120);
    expect(decisionAtNewWidth(before, after(argument))).toBeDefined();
    expect(decisionAtNewWidth(before, after(word + ' '.repeat(count - 1) + 'tail'))).toBeUndefined();
  }
});

it('requires the full argument list when the gap is the whole command', () => {
  for (const rows of [omittedMusePermission(80), omittedMusePermission(83)]) {
    const incomplete = [...rows.slice(0, 16), ...rows.slice(17)];
    const absent = [...rows.slice(0, 4), ...rows.slice(17)];
    for (const drawing of [incomplete, absent]) {
      const cols = drawing[0]!.length;
      const before = decision(drawing, cols);
      expect(decisionAtNewWidth(before, decision(drawing, cols + 1))).toBeUndefined();
    }
  }
});

it.each([
  ['  … 2 command rows omitted'],
  ['  … 3 command rows omitted       alt+k view full command', '    result.txt'],
  ['  $ inspect', '  … 1 command row omitted   F2 view full command'],
  ['  $ inspect', '    … 3 command rows omitted  ctrl+o view full command', '    result.txt'],
])('compares a Muse gap with the complete command and checks each visible end (%s)', (...parts) => {
  const rows = musePermission(80, 'inspect');
  rows.splice(2, 1, ...parts);
  const partial = decision(rows, 80);
  const full = (text: string) => decision(musePermission(120, text), 120);
  expect(decisionAtNewWidth(partial, full('inspect src > result.txt'))).toBeDefined();
  expect(decisionAtNewWidth(full('inspect src > result.txt'), partial)).toBeDefined();
  if (parts[0] === '  $ inspect') expect(decisionAtNewWidth(partial, full('rewrite src > result.txt'))).toBeUndefined();
  if (parts.at(-1) === '    result.txt') expect(decisionAtNewWidth(partial, full('inspect src > other.txt'))).toBeUndefined();
});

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

it('keeps a rule inside a Muse command when a resize moves it off the start of a row', () => {
  const head = 'inspect ' + 'x'.repeat(68);
  const read = (cols: number, suffix: string) => decision([
    '── Voice input (Alt+V to start) '.padEnd(cols, '─'), ...musePermission(cols, head + suffix),
  ], cols);
  const narrow = read(80, '──────');
  expect(decisionAtNewWidth(narrow, read(112, '──────'))).toBeDefined();
  expect(decisionAtNewWidth(narrow, read(112, '─────'))).toBeUndefined();
});

const voice = (cols: number) => '── Voice input (Alt+V to start) '.padEnd(cols, '─');
const command = '  $ inspect ' + 'x'.repeat(68);
const question = 'Would you like to run the following command?';
const menus = [
  { name: 'staged', rows: musePermission(112, command.slice(4), 'sample') },
  { name: 'two-choice', rows: [question, '', command, '', '⟩ 1. Run (y)', '  2. Stop (esc)'] },
  { name: 'four-choice', rows: ['Would you like to allow this tool action?', '', command, '',
    '⟩ 1. Once', '  2. This session', '  3. Always', '  4. Decline (esc)'] },
];

it.each(menus)('keeps the $name Muse permission when the terminal wraps the command before Muse redraws', async ({ rows }) => {
  const renderer = new ScreenRenderer({ cols: 112, rows: 24, agent: 'muse' });
  try {
    for (const suffix of ['⟩ 1. sample --flag', '❯ 1. sample', '◆ sample', '────────────', '2. sample']) {
      renderer.resize(112, 24);
      const frame = [voice(112), ...rows.map(row => row === command ? command + suffix : row), '─'.repeat(112)];
      await renderer.write('\x1b[2J\x1b[H' + frame.join('\r\n'));
      const wide = renderer.snapshot();
      const before = detectPrompt(wide.screen, 'muse', 24, undefined, true, () => wide.promptRows, 112)!;
      expect(before.notice?.kind).toBe('permission');
      renderer.resize(80, 24);
      const narrow = renderer.snapshot();
      const styled = renderer.styledLines().lines;
      expect(styled[1]).toMatchObject({ wrapped: true, text: '─'.repeat(32) });
      expect(styled[5]).toMatchObject({ wrapped: true, text: suffix });
      const changed = decision(wide.lines.map(row => row.startsWith(command) ? row + 'x' : row), 112);
      const settler = new MusePromptSettler();
      settler.detect(narrow.screen, 0, styled);
      for (const after of [
        settler.detect(narrow.screen, MUSE_MENU_SETTLE_MS, styled),
        detectPrompt(narrow.screen, 'muse', 24, undefined, true, () => narrow.promptRows, 80),
      ]) {
        expect(after, suffix).toMatchObject({ question: before.question, options: before.options,
          selectedOption: before.selectedOption, signature: before.signature, notice: before.notice });
        expect(decisionAtNewWidth(visibleDecision(before.options)!, visibleDecision(after!.options)!), suffix).toBeDefined();
        expect(decisionAtNewWidth(changed, visibleDecision(after!.options)!), suffix).toBeUndefined();
      }
    }
  } finally { await renderer.dispose(); }
});

it.each(menus)('distinguishes a $name Muse command wrap from a hard break', async ({ rows }) => {
  const renderer = new ScreenRenderer({ cols: 112, rows: 24, agent: 'muse' });
  try {
    const frame = [voice(80), ...rows, '─'.repeat(80)];
    const expected = detectPrompt(frame.join('\n'), 'muse')!;
    const draw = async (suffix: string) => {
      renderer.resize(112, 24);
      await renderer.write('\x1b[2J\x1b[H' + frame.map(row => row === command ? command + suffix : row).join('\r\n'));
      renderer.resize(80, 24);
      return renderer.snapshot().screen;
    };
    // Without a wrap mark the general numbered chooser can still see the
    // pointer and the unmarked options. A later input or activity rules it out.
    const pointer = '❯ 1. sample';
    const plain = await draw(pointer);
    const fallback = ['1. sample', ...expected.options.slice(1)];
    expect(detectPrompt(plain, 'muse')?.options).toEqual(fallback);
    const hard = await draw('\r\n' + pointer);
    expect(hard).toBe(plain);
    expect(detectPrompt(hard, 'muse', 24, renderer.styledLines().lines)?.options).toEqual(fallback);
    for (const later of [[voice(80), '❯', '─'.repeat(80)], ['◇ Calling tools (1s · esc to interrupt)'], ['╭──────╮']]) {
      expect(detectPrompt([plain, ...later].join('\n'), 'muse')).toBeNull();
    }
    for (const suffix of ['◆ sample', '────────────']) {
      const result = detectPrompt(await draw(suffix), 'muse');
      expect(result?.options).toEqual(expected.options.length > 2 ? expected.options.slice(1) : undefined);
    }
    for (const suffix of ['⟩ 1. sample --flag', '2. sample']) {
      expect(detectPrompt(await draw(suffix), 'muse')).toMatchObject({
        question: expected.question, options: expected.options, selectedOption: 0, notice: expected.notice,
      });
    }
  } finally { await renderer.dispose(); }
});

it.each(menus)('preserves the $name Muse reading with all, some or none of the wrap marks', async ({ rows }) => {
  const renderer = new ScreenRenderer({ cols: 80, rows: 24, agent: 'muse' });
  try {
    const frame = [voice(80), ...rows, '─'.repeat(80)];
    const expected = detectPrompt(frame.join('\n'), 'muse')!;
    for (const suffix of [' --flag value', '⟩ 1. sample --flag', '❯ 1. sample', '◆ sample', '────────────',
      '2. sample', '    ⟩ 1. sample', '    ◆ sample']) {
      const painted = [...frame];
      painted.splice(4, 0, suffix);
      await renderer.write('\x1bc' + ['◆ Private', '  secret thought', ...painted].map(row => row.padEnd(80)).join(''));
      const all = renderer.styledLines().lines.slice(1);
      expect(all.every(line => line.wrapped)).toBe(true);
      const screen = all.map(row => row.text).join('\n');
      for (const missing of ['none', 'all', rows.at(-1)!, rows[0]!, suffix]) {
        const lines = all.map(row => ({ ...row, wrapped: missing !== 'all' && row.text !== missing }));
        const result = detectPrompt(screen, 'muse', 24, lines);
        const label = `${suffix}, missing marks: ${missing}`;
        if ((missing === 'all' || missing === suffix) && /^(?:❯|◆|─)/u.test(suffix)) {
          // Without a mark on the continuation, keep the text-only chooser.
          expect.soft(result, label).toEqual(detectPrompt(screen, 'muse'));
          continue;
        }
        expect.soft(result, label).toMatchObject({ question: expected.question, options: expected.options,
          selectedOption: 0, notice: { kind: 'permission' }, signature: expected.signature });
        if (missing !== 'all') {
          expect.soft(hideReasoning(lines, signatureFor('muse')!)!.lines, label).toEqual([hiddenMarker(1), ...painted]);
        }
      }
    }
  } finally { await renderer.dispose(); }
});

it('does not borrow an answered Muse question when only the new choices have appeared', () => {
  const rule = '─'.repeat(80);
  const menu = musePermission(80, 'inspect', 'sample');
  const rows = [voice(80), ...menu, rule, '◆ Answer complete', '  Stage 2/2', ...menu.slice(-3), rule];
  for (const all of [true, false]) {
    const lines = rows.map((text, i) => ({ text, spans: [], wrapped: all || (text !== question && i !== rows.length - 2) }));
    expect(detectPrompt(rows.join('\n'), 'muse', 24, lines)).toBeNull();
  }
});

it('keeps the decision when a single paint joins every Muse row including the choices', () => {
  const rows = (cols: number) => ['── Voice input (Alt+V to start) '.padEnd(cols, '─'),
    ...musePermission(cols, 'inspect ' + 'x'.repeat(68) + '⟩ 1. sample'), '─'.repeat(cols)];
  const narrow = rows(80);
  const cells = narrow.map((text, i) => ({ text: text.padEnd(80), wrapped: i > 0, confirmedWrap: i > 0 }));
  const prompt = detectPrompt(narrow.join('\n'), 'muse', 24, undefined, true, () => cells, 80)!;
  const painted = visibleDecision(prompt.options)!;
  expect(painted.exact).toBe(decision(narrow, 80).exact);
  expect(decisionAtNewWidth(painted, decision(rows(112), 112))).toBeDefined();
});

it('restores a space at a word break, preserving written spaces inside the command', () => {
  const rows = musePermission(120, 'inspect "a  b" --mode quick');
  const split = [...rows];
  split.splice(2, 1, '  $ inspect "a  b"', '    --mode quick');
  const before = decision(split, 80);
  expect(decisionAtNewWidth(before, decision(rows, 120))).toBeDefined();
  split[2] += ' ';
  expect(decisionAtNewWidth(decision(split, 80), decision(rows, 120))).toBeDefined();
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
