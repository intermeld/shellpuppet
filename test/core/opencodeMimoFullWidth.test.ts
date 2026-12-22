import { describe, expect, it } from 'vitest';
import { compileSignatures, hideReasoning, latestResult, signatureFor } from '../../src/core/reasoning.js';
import { ScreenRenderer } from '../../src/core/renderer.js';
import { colours, completed, ink, type BarAgent } from '../fixtures/opencodeMimoFrames.js';

const gutter = '  ┃';
const status = '   ctrl+p commands';
const question = (turn: number) => `  ┃  Count the blue tiles in tray ${turn}`;
const answer = (turn: number) => `     Tray ${turn} has six blue tiles.`;
const thought = (agent: BarAgent) => agent === 'mimo' ? '     + Thought: 2s' : '     + Thought · 2s';

async function paint(agent: BarAgent, content: string[], cols = 80, panel = false, full = true) {
  const edge = cols - (panel ? 22 : 2);
  const box = [gutter, gutter, gutter, '  ┃  Build · Local', '  ╹' + '▀'.repeat(edge - 3), status];
  const rows = [...content, ...box];
  const screen = new ScreenRenderer({ agent, cols, rows: 34 });
  try {
    const bytes = rows.map(text => {
      const beside = agent === 'mimo' ? '█  Inventory' : '     Inventory';
      const row = panel ? text.padEnd(edge) + beside : text;
      const padded = full ? row.padEnd(Math.max(1, Math.ceil(row.length / cols)) * cols) : row;
      return text === completed(agent) ? ink(colours.grey, padded) : padded;
    });
    await screen.write(bytes.join(full ? '' : '\r\n'));
    const { lines } = screen.styledLines();
    if (full) expect(lines.slice(1).every(line => line.wrapped)).toBe(true);
    return { lines, box };
  } finally {
    await screen.dispose();
  }
}

describe.each(['opencode', 'mimo'] as const)('%s before the transcript scrolls', agent => {
  const signature = signatureFor(agent)!;
  const turn = (n: number) => [gutter, question(n), gutter, '', thought(agent), '', answer(n), '', completed(agent), ''];

  describe.each([80, 96, 120, 200])('at %i columns', cols => {
    describe.each([false, true])('with the side panel set to %s', panel => {
      it.each([1, 2, 3])('reads only the answer to prompt %i', async count => {
        const content = [1, 2, 3].slice(0, count).flatMap(n => turn(n).slice(0, -1));
        const { lines } = await paint(agent, content, cols, panel);
        expect(lines[0]!.wrapped).toBeFalsy();
        expect(latestResult(lines, signature)).toEqual({ found: true, prompt: question(count),
          answer: [answer(count)], trailer: [completed(agent)], status: [status] });
        expect(hideReasoning(lines, signature)?.hiddenLines).toBe(0);
      });
    });
  });

  it('reads a reply above a gap of separately painted blank rows', async () => {
    const { lines } = await paint(agent, [...turn(1), ...turn(2), '', '', '']);
    for (const row of [10, 20, 21]) lines[row]!.wrapped = false;
    expect(latestResult(lines, signature)).toMatchObject({ found: true, prompt: question(2), answer: [answer(2)] });
  });

  it('recognises the closing line when the third answer has lost its wrap flag', async () => {
    const { lines } = await paint(agent, [...turn(1), ...turn(2), ...turn(3)]);
    const reply = lines.findIndex(line => line.text === answer(3));
    lines[reply]!.wrapped = false;
    expect(lines[reply + 2]!.wrapped).toBe(true);
    expect(latestResult(lines, signature)).toMatchObject({ found: true, answer: [answer(3)], trailer: [completed(agent)] });
  });

  it('reads the latest turn even when the first visible row has scrolled', async () => {
    const { lines } = await paint(agent, [...turn(1), ...turn(2), ...turn(3)]);
    expect(lines[0]!.wrapped).toBe(true);
    expect(latestResult(lines, signature)).toMatchObject({ found: true, prompt: question(3), answer: [answer(3)] });
    expect(hideReasoning(lines, signature)?.hiddenLines).toBe(0);
  });

  it.each([false, true])('keeps a long prompt and reply intact with full-width painting set to %s', async full => {
    const prompt = question(1).padEnd(80, 'x') + '     This still belongs to the question.';
    const reply = answer(1).padEnd(79, 'y') + '   ┃  This still belongs to the answer.';
    const { lines } = await paint(agent, [gutter, prompt, gutter, '', reply, '', completed(agent), ''], 80, false, full);
    expect(latestResult(lines, signature)).toEqual({ found: true, prompt, answer: [reply],
      trailer: [completed(agent)], status: [status] });
  });

  it('keeps a reply as wide as the input box separate from its closing line', async () => {
    const reply = answer(1).padEnd(78, 'x');
    const { lines } = await paint(agent, [gutter, question(1), gutter, '', reply, completed(agent), '']);
    expect(latestResult(lines, signature)).toMatchObject({ found: true, answer: [reply], trailer: [completed(agent)] });
    // A closing edge on the last screen row has no following wrap.
    lines.pop();
    delete lines.at(-1)!.wrapPadding;
    expect(latestResult(lines, signature)).toMatchObject({ found: true, answer: [reply], trailer: [completed(agent)], status: [] });
  });

  it.each([false, true])('hides only the open thought with the side panel set to %s', async panel => {
    const before = [...turn(1), gutter, question(2), gutter, ''];
    const open = agent === 'opencode'
      ? ['     ┃ ⠋ Thinking', '', '     ┃   Checking the blue tiles.', '     ┃   Comparing trays.']
      : ['     - Thought: Counting the tiles · 2s', '', '       Checking the blue tiles.', '       Comparing trays.'];
    const { lines, box } = await paint(agent, [...before, ...open, ''], 96, panel);
    expect(hideReasoning(lines, signature)).toMatchObject({ hiddenBlocks: 1, hiddenLines: 4,
      lines: [...before, '[reasoning hidden: 4 lines]', '', ...box] });
    expect(hideReasoning(lines, signature, before.length + 2)).toMatchObject({
      lines: ['[reasoning hidden: 2 lines]', '', ...box], rows: [0, 2, 3, 4, 5, 6, 7, 8],
    });
    expect(latestResult(lines, signature).found).toBe(false);
  });

  it('keeps the answer following an expanded thought separate from its contents', async () => {
    const open = agent === 'opencode'
      ? ['     ┃ - Thought: 2s', '', '     ┃   Comparing trays.']
      : ['     - Thought: 2s', '', '       Comparing trays.'];
    const { lines } = await paint(agent, [gutter, question(1), gutter, '', ...open, '', answer(1), '', completed(agent), '']);
    expect(hideReasoning(lines, signature)?.hiddenLines).toBe(3);
    expect(latestResult(lines, signature)).toMatchObject({ found: true, answer: [answer(1)] });
  });

  it('refuses to reuse an earlier reply while the next turn is running', async () => {
    const { lines } = await paint(agent, [...turn(1), gutter, question(2), gutter, '', '     ⠇ Thinking']);
    lines.at(-1)!.text = '   esc interrupt';
    expect(latestResult(lines, signature)).toMatchObject({ found: false, reason: 'busy' });
  });

  it('requires a complete input box even when the closing edge is visible', async () => {
    const { lines } = await paint(agent, turn(1));
    for (const missing of [2, 3, 4, 5, 6]) {
      const partial = lines.map((line, i) => i === lines.length - missing ? { text: '', spans: [], wrapped: true } : line);
      expect(latestResult(partial, signature)).toMatchObject({ found: false, reason: 'no-composer' });
    }
  });

  it('keeps a question that replaces the input box visible when every row is flagged', async () => {
    const rows = ['  ┃  Which tray?', '  ┃  1. Upper', '  ┃  2. Lower', '  ┃  ↑↓ select  enter submit'];
    const { lines } = await paint(agent, rows);
    const questionOnly = lines.slice(0, rows.length).map(line => ({ ...line, wrapped: true }));
    expect(hideReasoning(questionOnly, signature)?.lines).toEqual(rows);
    expect(latestResult(questionOnly, signature).found).toBe(false);
  });

  it('keeps every continuation hidden under a replacement reading', async () => {
    const custom = compileSignatures([{ name: agent, composer: { text: '^Compose$' },
      reasoning: [{ start: { text: '^Considering' } }], answer: { start: { text: '^Reply' } } }]).signatures[0]!;
    const { lines } = await paint(agent, ['Considering the options', ...turn(1)]);
    expect(hideReasoning(lines, custom)?.hiddenLines).toBe(lines.length);
    expect(latestResult(lines, custom).found).toBe(false);
  });
});

it('keeps a muted MiMo thought out of a reply at the same indent', async () => {
  const heading = '     ⠋ Thinking: Counting the trays';
  const detail = '     Comparing trays.';
  const { lines } = await paint('mimo', [question(1), '', heading, '', detail, '', answer(1), '', completed('mimo'), '']);
  for (const span of lines[4]!.spans) span.fg = '#808080';
  const signature = signatureFor('mimo')!;
  expect(hideReasoning(lines, signature)?.hiddenLines).toBe(3);
  expect(latestResult(lines, signature)).toMatchObject({ found: true, answer: [answer(1)] });
});

it('keeps ordinary prose beginning with Thought in a MiMo answer', async () => {
  const prose = ['     Thought: try a different colour.', '     - Thought experiments can help.'];
  const { lines } = await paint('mimo', [question(1), '', ...prose, '', completed('mimo'), '']);
  const signature = signatureFor('mimo')!;
  expect(hideReasoning(lines, signature)?.hiddenLines).toBe(0);
  expect(latestResult(lines, signature)).toMatchObject({ found: true, answer: prose });
});
