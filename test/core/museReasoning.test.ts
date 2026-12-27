import { expect, it } from 'vitest';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { hiddenMarker, hideReasoning, signatureFor } from '../../src/core/reasoning.js';
import { ScreenRenderer } from '../../src/core/renderer.js';
import { musePermission } from '../fixtures/musePermission.js';

const muse = signatureFor('muse')!;
const voice = (cols: number) => '── Voice input (Alt+V to start) '.padEnd(cols, '─');
const question = 'Would you like to run the following command?';

it.each([80, 112, 129])('reads the whole Muse approval when the command resembles the menu at %i columns', async cols => {
  const renderer = new ScreenRenderer({ cols, rows: 24, agent: 'muse' });
  try {
    const menus = [
      musePermission(cols, 'inspect', 'sample'),
      [question, '', '  $ inspect', '  1. Run (y)', '⟩ 2. Stop (esc)'],
      ['Would you like to allow this tool action?', '', '  tool action: inspect',
        '  1. Once', '  2. This session', '  3. Always', '⟩ 4. Decline (esc)'],
    ];
    for (const menu of menus) {
      const frame = [voice(cols), ...menu, 'Other shortcuts', '─'.repeat(cols)];
      const expected = detectPrompt(frame.join('\n'), 'muse')!;
      for (const text of ['❯ 1. sample', '⟩ 1. sample', '◆ sample', '◇ sample', '◈ sample',
        '> 1. sample', '1. sample', '─'.repeat(14), menu[0]!]) {
        for (const command of [['  ' + text], [menu[2]!, '    ' + text]]) {
          const rows = [...frame];
          rows.splice(3, 1, ...command);
          for (const wrapped of [false, true]) {
            const paint = (row: string) => wrapped ? row.padEnd(cols) : row;
            const thought = '\x1b[38;2;103;108;116m' + paint('◆ Private') + '\x1b[0m';
            await renderer.write('\x1bc' + [thought, ...rows.map(paint)].join(wrapped ? '' : '\r\n'));
            const lines = renderer.styledLines().lines;
            const kept = hideReasoning(lines, muse)!.lines;
            expect(kept, text).toEqual([hiddenMarker(1), ...rows]);
            expect(detectPrompt(kept.join('\n'), 'muse'), text).toMatchObject({
              question: menu[0], options: expected.options, selectedOption: expected.selectedOption,
              notice: { kind: 'permission' }, rows: [2, rows.length - 2],
            });
          }
        }
      }
    }
  } finally { await renderer.dispose(); }
});

it.each([80, 112, 129])('keeps a live Muse approval inside a run of wraps at %i columns', async cols => {
  const long = '  $ inspect ' + 'x'.repeat(2 * cols) + '/end';
  const menus = [
    musePermission(cols),
    [question, long, '  1. Run (y)', '⟩ 2. Stop (esc)'],
    ['Would you like to allow this tool action?', '  tool action: inspect',
      '  1. Once', '  2. This session', '  3. Always', '⟩ 4. Decline (esc)'],
  ];
  for (const menu of menus) {
    const renderer = new ScreenRenderer({ cols, rows: 24, agent: 'muse' });
    try {
      // Let the terminal wrap the long command itself. The first row is
      // either a recognised thought or a continuation whose parent is gone.
      const rows = [voice(cols), ...menu, '─'.repeat(cols)];
      const fill = (text: string) => text.padEnd(Math.max(1, Math.ceil(text.length / cols)) * cols);
      const thought = '\x1b[38;2;103;108;116m' + fill('◆ Private') + '\x1b[0m' + fill('  continuation');
      await renderer.write(thought + rows.map(fill).join(''));
      const all = renderer.styledLines().lines;
      expect(all.slice(1).every(row => row.wrapped)).toBe(true);
      if (menu.includes(long)) expect(all.slice(4, 7).map(line => line.text).join('')).toBe(long);
      for (const start of [0, 1]) {
        const frame = all.slice(start);
        const expected = detectPrompt(rows.join('\n'), 'muse')!;
        for (const lines of [frame, frame.map((row, i) => i === frame.length - 2 ? { ...row, wrapped: false } : row)]) {
          const kept = hideReasoning(lines, muse)!;
          expect(kept.lines).toEqual([hiddenMarker(2 - start), ...all.slice(2).map(line => line.text)]);
          expect(detectPrompt(kept.lines.join('\n'), 'muse')).toMatchObject({
            question: expected.question, options: expected.options, selectedOption: expected.selectedOption,
          });
        }
      }
    } finally { await renderer.dispose(); }
  }
});

function read(rows: string[]) {
  return hideReasoning(rows.map(text => ({ text, wrapped: true, spans: [] })), muse)!.lines;
}

it('does not turn a pointer in an answered or quoted Muse command into a live choice', () => {
  const menu = musePermission(80, 'inspect', 'sample');
  menu.splice(3, 0, '    ❯ 1. example');
  const frame = [voice(80), ...menu, '─'.repeat(80)];
  const input = [voice(80), '❯', '─'.repeat(80)];
  const busy = '◇ Calling tools (1s · esc to interrupt)';
  for (const rows of [
    [...frame, ...input], [...frame, '❯'], [...frame, busy], [...frame, '  ' + busy],
    ['◆ Example', ...menu], ['◆ Example', ...menu.map(row => '  ' + row)],
    ['◆ Example', ...frame.map(row => '  ' + row)],
    ['◆ Private', ...frame, ...input],
  ]) {
    expect(detectPrompt(rows.join('\n'), 'muse'), rows.join('\n')).toBeNull();
    expect(read(rows).join('\n')).not.toContain(question);
  }
  const newer = [voice(80), ...musePermission(80, 'inspect next', 'next'), '─'.repeat(80)];
  expect(read([...frame, ...newer])).toEqual([hiddenMarker(frame.length), ...newer]);
  const next = ['Choose a file?', '❯ 1. First', '  2. Second'];
  expect(detectPrompt([...frame, ...next].join('\n'), 'muse')?.options).toEqual(['1. First', '2. Second']);
});

it('keeps wrapped quotations hidden and only uncovers the live Muse frame', () => {
  const menu = musePermission(80);
  const frame = [voice(80), ...menu, '─'.repeat(80)];
  for (const quote of [
    menu, ['◆ Example', ...menu], ['◆ Private', question, '  1. First', '  2. Second'],
    [voice(80), question, '  1. First', '  2. Second', '─'.repeat(80)],
    [...frame, '◆ Another turn'], [...frame, '❯'],
  ]) {
    expect(read(quote)).toEqual([hiddenMarker(quote.length)]);
    expect(read([...quote, ...frame])).toEqual([hiddenMarker(quote.length), ...frame]);
  }
  expect(read([...frame, voice(80), '❯', '─'.repeat(80)])).not.toContain(question);
  expect(read([...frame, '  private continuation'])).toEqual([...frame, hiddenMarker(1)]);
});

it('hides a complete Muse frame quoted inside a wrapped thought that continues below it', () => {
  const rule = '─'.repeat(112);
  const quoted = ['◆ Private', '  For example', voice(112), ...musePermission(112), rule];
  const input = [voice(112), '❯', rule, '  status'];
  expect(read([...quoted, ...input])).toEqual([hiddenMarker(quoted.length + 1), ...input.slice(1)]);

  const continued = [...quoted, '  more private text', '  another line', '  still thinking'];
  const live = [voice(112), ...musePermission(112, 'inspect sample.txt', 'sample.txt'), rule];
  expect(read([...continued, ...live])).toEqual([hiddenMarker(continued.length), ...live]);
  expect(read(continued)).toEqual([hiddenMarker(continued.length)]);
});

it('requires the bottom rule within two rows of the last wrapped Muse choice', () => {
  const rows = ['◆ Private', voice(80), ...musePermission(80)];
  for (const tail of [[], ['  one line'], ['  one line', '  another line', '─'.repeat(80)]]) {
    expect.soft(read([...rows, ...tail])).toEqual([hiddenMarker(rows.length + tail.length)]);
  }
});

it('keeps the hint and bottom rule of a wrapped Muse approval at 129 columns', () => {
  const menu = [voice(129), ...musePermission(129, 'inspect sample.txt', 'sample.txt')];
  for (const hint of ['Change approval defaults in /permissions', 'Other shortcuts']) {
    const frame = [...menu, hint, '─'.repeat(129)];
    const rows = ['◆ Private', ...frame, '  status', '', '   '];
    expect.soft(read(rows)).toEqual([hiddenMarker(1), ...frame, hiddenMarker(3)]);
  }
});

it.each([60, 80])('keeps the Muse approval when its status wraps at %i columns', async cols => {
  const renderer = new ScreenRenderer({ cols, rows: 24, agent: 'muse' });
  try {
    const frame = [voice(cols), ...musePermission(cols, 'inspect sample.txt', 'sample.txt'),
      'Other shortcuts', '─'.repeat(cols)];
    const status = '  ~/projects/' + 'example/'.repeat(9) + 'sample';
    const rows = ['◆ Private', '  continuation', ...frame];
    await renderer.write(rows.map(row => row.padEnd(cols)).join('') + status);
    // Start on the continuation, as if the first row had scrolled away.
    const lines = renderer.styledLines().lines.slice(1);
    expect(lines.every(row => row.wrapped)).toBe(true);
    expect(lines.slice(-2).map(row => row.text)).toEqual([status.slice(0, cols), status.slice(cols)]);
    expect(hideReasoning(lines, muse)!.lines).toEqual([hiddenMarker(1), ...frame, hiddenMarker(2)]);
  } finally { await renderer.dispose(); }
});
