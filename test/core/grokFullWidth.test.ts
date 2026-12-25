import { describe, expect, it } from 'vitest';
import { grok } from '../../src/agents/grok/index.js';
import { NUDGE_QUIET_MS, nudgeVerdict } from '../../src/core/nudge.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { filteredView, hideReasoning, latestResult, signatureFor } from '../../src/core/reasoning.js';
import { ScreenRenderer } from '../../src/core/renderer.js';
import { stringWidth } from '../../src/core/stringWidth.js';
import { besidePanel } from '../fixtures/grokPanel.js';

const signature = signatureFor('grok')!;
const request = '     > Check the sample';
const worked = '     Worked for 3s';
const thinking = ['  │  ♦ Thinking…', '  │  Checking the sample', '  │  Comparing the totals'];
const footer = '  Shift+Tab:mode  │  Ctrl+x:shortcuts';

const block = [...thinking, '  │', '  │  Checking another sample'];
const spinner = '   / Counting samples… 3.1s';
const approval = ['  │', '  │  >  Check the samples?', '  │  │ echo sample', '  │  plain command row', '  │',
  '  │  1 (○) Always allow', '  │  2 (•) Yes, proceed', '  │  3 (○) No, reject', '  │',
  '  1/3:select  │  Tab:next option  │  Ctrl+f:expand'];

async function paint(cols: number, page: string[], fill: (i: number) => boolean, rows = 25) {
  const screen = new ScreenRenderer({ agent: 'grok', cols, rows });
  try {
    // Writing the last cell without a line break marks the *following* row.
    await screen.write(page.map((text, i) => fill(i) ? text + ' '.repeat(cols - stringWidth(text)) :
      (text || ' ') + (i === page.length - 1 ? '' : '\r\n')).join(''));
    const view = screen.styledLines({ above: 400 });
    expect(view.lines.map(line => line.text)).toEqual(page);
    return view;
  } finally {
    await screen.dispose();
  }
}

describe.each([60, 83, 120, 200])('Grok with mixed row widths at %i columns', cols => {
  const rule = '─'.repeat(cols - 6);
  const composer = ['  ┌' + rule + '┐', '  │ > '.padEnd(cols - 3) + '│', '  └' + rule + '┘', '', footer];
  const above = [request, '', '     ♦ Ran 1 command', ''];
  const page = [...above, ...block, '', spinner, ...composer];
  const head = above.length;
  const spin = page.indexOf(spinner);

  it('hides the entire block and spinner independently of the input box', async () => {
    const cases: Record<string, (i: number) => boolean> = {
      none: () => false, all: () => true,
      transcript: i => i < spin,
      'above heading': i => i === head - 1,
      'above and through block': i => i >= head - 1 && i < head + block.length - 1,
      'block only': i => i >= head && i < head + block.length - 1,
      'one body row': i => i === head + 1,
      'except bottom': i => i !== spin + 3,
      'except footer gap': i => i !== spin + 4,
      'above spinner': i => i === spin - 1,
      'separate from a fully painted box': i => i !== head + 1,
    };
    for (const [name, fill] of Object.entries(cases)) {
      const { lines } = await paint(cols, page, fill);
      const hidden = hideReasoning(lines, signature)!;
      expect.soft(hidden.lines.filter((_, i) => !hidden.markers[i]), name).toEqual([...above, '', ...composer]);
      expect.soft(latestResult(lines, signature), name).toMatchObject({ found: false, reason: 'busy' });
    }
  });

  it('keeps every permission row below the hidden block', async () => {
    const page = [...above, ...block, ...approval];
    for (const fill of [(i: number) => i % 2 === 1, (i: number) => i % 2 === 0, (i: number) => i < head + block.length]) {
      const { lines } = await paint(cols, page, fill);
      const hidden = hideReasoning(lines, signature)!;
      expect(hidden.lines.slice(-approval.length)).toEqual(approval);
      expect(hidden.hiddenLines).toBe(block.length);
      expect(detectPrompt(hidden.lines.join('\n'), 'grok')?.options).toHaveLength(3);
    }
  });

  it('hides a clipped block without a box, with and without its history', async () => {
    const { lines, firstVisible } = await paint(cols, [...above, ...block, '', spinner], i => i >= head - 1, 6);
    expect(firstVisible).toBe(head + 1);
    for (const from of [0, head, firstVisible]) {
      const hidden = hideReasoning(lines.slice(from), signature, firstVisible - from)!;
      expect(hidden.lines.join('')).not.toMatch(/Checking|Comparing|Counting/u);
      expect(hidden.rows[0]).toBe(0);
      expect(hidden.markers[0]).toBe(true);
    }
  });

  it('keeps a real answer wrap but hides a bar at the same boundary', async () => {
    const lead = '     The sample contains '.padEnd(cols, 'x');
    const tail = 'and one last item';
    const { lines } = await paint(cols, [request, lead, tail, worked, ...composer], i => i === 1);
    expect(lines[2]!.wrapped).toBe(true);
    expect(latestResult(lines, signature)).toMatchObject({ found: true, answer: [lead, tail] });
    expect(hideReasoning(lines, signature)!.hiddenLines).toBe(0);
    const mixed = await paint(cols, [request, lead, ...block, ...composer], i => i === 1);
    expect(hideReasoning(mixed.lines, signature)!.hiddenLines).toBe(block.length);
  });

  it('follows genuine wraps in both reasoning and answers on a fully painted screen', async () => {
    const lead = '     A long reply '.padEnd(cols, 'x');
    const tail = 'continued here';
    const long = ['  │  An example '.padEnd(cols, 'x'), 'continued detail'];
    const { lines } = await paint(cols, [...long, request, lead, tail, worked, ...composer], () => true);
    expect(hideReasoning(lines, signature)!.lines).not.toContain(long[1]);
    expect(latestResult(lines, signature)).toMatchObject({ found: true, answer: [lead, tail] });
  });

  it('hides a genuine continuation above a fully painted approval', async () => {
    const long = ['  │  An example '.padEnd(cols, 'x'), 'continued detail'];
    const { lines } = await paint(cols, [request, ...long, ...block, ...approval], () => true);
    const hidden = hideReasoning(lines, signature)!;
    expect(hidden.lines).not.toContain(long[1]);
    expect(hidden.lines.slice(-approval.length)).toEqual(approval);
  });

  it('keeps a completed reply under its own request after a painted spinner', async () => {
    const answer = '     All clear.';
    const page = ['     > Earlier request', ...block, '', spinner, request, answer, worked, ...composer];
    const { lines } = await paint(cols, page, i => i < page.indexOf(request));
    expect(latestResult(lines, signature)).toMatchObject({ found: true, prompt: request, answer: [answer] });
    expect(hideReasoning(lines, signature)!.lines).toContain(request);
  });
});

describe.each([60, 83, 120, 200])('Grok permission lookalikes at %i columns', cols => {
  const quote = ['  │  > invented quote', '  │  │ invented code', '  │  invented alpha',
    '  │    invented beta', '  │  invented gamma'];
  const fakeChoices = ['  │  1 (○) invented option', '  │  2 (•) invented option', '  │'];
  const partial = [...approval.slice(0, 3), '  │    more command'];
  const complete = [...approval.slice(0, -1), '  1/3:select  │  Tab:next option'];

  for (const panel of [0, 16]) {
    const rule = '─'.repeat(cols - panel - 6);
    const editor = ['  ┌' + rule + '┐', '  │ > '.padEnd(cols - panel - 3) + '│', '  └' + rule + '┘', '', footer];
    const transcript = [request, ...thinking, '  │', ...quote];
    it.each(['plain', 'filled', 'mixed'])('keeps only marked box rows above the input on %s rows with panel width ' + panel, async mode => {
      const fill = (i: number) => mode === 'filled' || (mode === 'mixed' && i % 2 === 0);
      const page = besidePanel([...transcript, ...complete, ...editor], panel);
      const { lines } = await paint(cols, page, fill);
      const hidden = hideReasoning(lines, signature)!;
      const marked = complete.filter(row => row !== '  │  plain command row');
      expect(hidden.lines.filter((_, i) => !hidden.markers[i])).toEqual([request, ...marked, ...editor]);
      expect(detectPrompt(hidden.lines.join('\n'), 'grok')).toBeNull();
      expect(detectPrompt(page.join('\n'), 'grok', 25, lines)).toBeNull();
    });

    it('hides all three choices without their key strip above the input with panel width ' + panel, async () => {
      for (const redraw of [complete.slice(0, -1), partial]) {
        const page = besidePanel([...transcript, ...redraw, ...editor], panel);
        const { lines } = await paint(cols, page, () => true);
        const hidden = hideReasoning(lines, signature)!;
        expect(hidden.lines.filter((_, i) => !hidden.markers[i])).toEqual([request, ...editor]);
        expect(detectPrompt(hidden.lines.join('\n'), 'grok')).toBeNull();
      }
    });

    it.each(['plain', 'filled', 'mixed'])('hides quotes and keeps real controls on %s rows with panel width ' + panel, async mode => {
      const fill = (i: number) => mode === 'filled' || (mode === 'mixed' && i % 2 === 0);
      const examples = [
        [request, ...thinking, '  │', ...quote, '', spinner, ...editor],
        [...quote, '', spinner, ...editor],
        [request, ...quote, '     The answer', worked, ...editor],
        [request, ...quote, ...fakeChoices, ...editor],
        [request, ...quote, ...fakeChoices, '  ┌──────────', '  │ >', '  └────────────'],
        [request, ...thinking, ...quote],
        [request, ...thinking, ...quote, ...complete],
        [request, ...thinking, ...partial],
      ];
      for (const page of examples) {
        const drawing = besidePanel(page, panel);
        const { lines } = await paint(cols, drawing, fill);
        const filtered = hideReasoning(lines, signature)!;
        const kept = filtered.lines.join('\n');
        expect.soft(kept).not.toMatch(/invented|♦ Thinking|Checking|Comparing|Counting/u);
        if (page.includes(worked)) expect.soft(kept).toContain('The answer');
        if (page.includes(complete[5]!)) expect.soft(filtered.lines.slice(-complete.length)).toEqual(complete);
        if (page.includes(partial[3]!)) {
          expect.soft(filtered.lines.slice(-partial.length)).toEqual(drawing.slice(-partial.length));
        }
      }
    });
  }
});

describe('Grok turn boundaries at the right margin', () => {
  const cols = 83;
  const rule = '─'.repeat(cols - 6);
  const composer = ['  ┌' + rule + '┐', '  │ > '.padEnd(cols - 3) + '│', '  └' + rule + '┘', '', footer];
  const first = ['     > First request', '     First answer'];
  const time = (row: string, gap: number) => row.padEnd(cols - gap - 8) + '10:32 AM';

  it('never returns the previous answer after a full-width closing row', async () => {
    const page = [...first, worked.padEnd(cols, 'x'), request, ...composer];
    const { lines } = await paint(cols, page, i => i >= 2 && i <= 5);
    expect(latestResult(lines, signature)).toMatchObject({ found: false, reason: 'no-answer' });
  });

  it.each([1, 2, 3, 4])('starts a request after a time ending %i columns short', async gap => {
    for (const prior of [[...first, time(worked, gap)], [first[0]!, time(first[1]!, gap)]]) {
      const { lines } = await paint(cols, [...prior, request, ...composer], () => true);
      expect(latestResult(lines, signature)).toMatchObject({ found: false, reason: 'no-answer' });
    }
  });

  it.each([1, 2])('reads only the second turn with a %i column scroll bar', async width => {
    const edge = (row: string) => row.padEnd(cols - width) + '█'.repeat(width);
    const transcript = [...first, worked, request];
    for (const next of [[], [...thinking, spinner], ['     New reply', worked]]) {
      const { lines } = await paint(cols, [...[...transcript, ...next].map(edge), ...composer], () => true);
      const result = latestResult(lines, signature);
      expect(hideReasoning(lines, signature)!.lines.join('')).not.toMatch(/Thinking|Checking|Comparing|Counting/u);
      if (next.at(-1) === worked) {
        expect(result).toMatchObject({ found: true, prompt: edge(request), answer: [edge('     New reply')] });
      } else expect(result.found).toBe(false);
    }
  });
});

it.each(['3.1s', 'words'])('keeps a spinner-shaped middle wrap ending in %s in a closed result only', async suffix => {
  const cols = 80;
  const lead = '     The sample contains '.padEnd(cols, 'x');
  const middle = '   / middle sample ' + suffix;
  const tail = 'final part of the reply';
  const rule = '─'.repeat(cols - 6);
  const composer = ['  ┌' + rule + '┐', '  │ > '.padEnd(cols - 3) + '│', '  └' + rule + '┘', '', footer];
  const { lines } = await paint(cols, [request, lead, middle, tail, worked, ...composer], i => i === 1 || i === 2);
  expect(latestResult(lines, signature)).toMatchObject({ found: true, answer: [lead, middle, tail] });
  expect(hideReasoning(lines, signature)!.lines).not.toContain(middle);
});

it('keeps command rows while the box is being drawn and stops at the next thought', async () => {
  const partial = [...approval.slice(0, 3), '  │    indented code row', '  │  another command row'];
  for (const after of [[], [...thinking, spinner]]) {
    for (const full of [false, true]) {
      const { lines } = await paint(83, [...thinking, ...partial, ...after], () => full);
      const visible = hideReasoning(lines, signature)!.lines;
      expect(visible.slice(1, 1 + partial.length)).toEqual(partial);
      expect(visible.join('')).not.toMatch(/Thinking|Checking|Comparing|Counting/u);
    }
  }
});

it.each(['|', '/', '\\', '-'])('hides every mix of marked body rows and the %s spinner without a heading or controls', glyph => {
  const body = ['  │    Indented sample', ...block.slice(1), '', '   ' + glyph + ' Counting'];
  for (let mask = 0; mask < 2 ** body.length; mask++) {
    const lines = [request, ...body].map((text, i) => ({ text, spans: [], wrapped: i > 0 && !!(mask & (1 << (i - 1))) }));
    const hidden = hideReasoning(lines, signature)!;
    expect(hidden.lines.join(''), String(mask)).not.toMatch(/Indented|Checking|Comparing|Counting/u);
  }
});

it('keeps a wrapped command below a block when the question is missing', async () => {
  const page = [request, ...block, approval[0]!, ...approval.slice(2)];
  const { lines } = await paint(83, page, i => i === 0 || page[i] === approval[2]);
  const hidden = hideReasoning(lines, signature)!;
  expect(hidden.lines).toContain(approval[3]);
  expect(hidden.lines.join('')).not.toMatch(/Thinking|Checking|Comparing/u);
});

it('hides reasoning in scrollback and beside the current side panel', async () => {
  const panel = besidePanel([request, ...block, '', spinner, ...approval], 40);
  const history = [request, ...block, '', spinner];
  const { lines, firstVisible } = await paint(120, [...history, ...panel], i => i % 2 === 0, panel.length);
  const visible = hideReasoning(lines, signature, firstVisible)!;
  expect(visible.hiddenLines).toBe(block.length + 1);
  expect(visible.lines.slice(-approval.length)).toEqual(approval);
  const tail = filteredView({ lines, firstVisible: 0 }, signature, panel.length).filtered!;
  expect(tail.lines.join('')).not.toMatch(/Thinking|Checking|Comparing|Counting/u);
  expect(tail.lines.slice(-approval.length)).toEqual(approval);
});

it('hides the right-hand block even when its controls are missing or the panel is in scrollback', async () => {
  const panel = besidePanel([request, ...block, '', spinner], 40);
  const view = await paint(120, [...panel, '     Current reply'], i => i % 2 === 0, 1);
  for (const lines of [view.lines, view.lines.slice(0, -1), view.lines.slice(2, -1)]) {
    const hidden = hideReasoning(lines, signature)!;
    expect(hidden.lines.join('')).not.toMatch(/Thinking|Checking|Comparing|Counting/u);
    expect(hidden.lines).not.toContain(panel[4]);
  }
});

describe.each([[80, 24], [120, 34]] as const)('Grok at %ix%i', (cols, rows) => {
  const rule = '─'.repeat(cols - 6);
  const composer = [`  ┌${rule}┐`, '  │ > '.padEnd(cols - 3) + '│', `  └${rule}┘`, '', footer];

  async function render(content: string[], paint: 'full' | 'scrolled' | 'history' | 'normal' = 'full') {
    const screen = new ScreenRenderer({ agent: 'grok', cols, rows });
    try {
      // Consecutive writes fill even the blank rows. One extra row moves
      // the start of the drawing into scrollback.
      const page = [...Array<string>(rows - content.length + Number(paint === 'scrolled')).fill(''), ...content];
      const bytes = paint === 'normal' ? content.join('\r\n') : page.map(text => text.padEnd(cols)).join('');
      if (paint === 'history') await screen.write('     > Older request\r\n     Earlier reply\r\n');
      await screen.write(`\x1b[48;2;24;24;24m${bytes}\x1b[0m\x1b[${rows - 3};7H`);
      const styled = screen.styledLines().lines;
      if (paint !== 'normal') {
        expect(styled).toHaveLength(rows);
        expect(styled.map(line => line.text)).toEqual(page.slice(-rows));
        expect(styled.every((line, i) => !!line.wrapped === (i > 0 || paint === 'scrolled'))).toBe(true);
      }
      const view = { styled, rows: styled.map(line => line.text), cursor: screen.snapshot().cursor,
        viewportCols: cols, viewportRows: rows, unchangedMs: NUDGE_QUIET_MS, whenBusy: 'skip' as const };
      const { lines, firstVisible } = screen.styledLines(paint === 'history' ? { above: 400 } : {});
      if (paint === 'history') expect(firstVisible).toBe(2);
      const result = latestResult(lines, signature);
      const filtered = hideReasoning(lines, signature, firstVisible)!;
      return { result, filtered, view };
    } finally {
      await screen.dispose();
    }
  }

  it('reads the completed answer and its closing row on a full-width screen', async () => {
    const answer = '     The totals agree.';
    const { result, view } = await render([request, '', answer, worked, ...composer]);
    expect(result).toEqual({ found: true, prompt: request, answer: [answer], trailer: [worked], status: [footer] });
    expect(nudgeVerdict(grok, view)).toEqual({ ready: true });
  });

  it('allows input after cancellation without returning the previous answer', async () => {
    const { result, view } = await render(['     > First request', '     Earlier reply', worked,
      request, '     Turn cancelled by user in 1m1s.', ...composer]);
    expect(nudgeVerdict(grok, view)).toEqual({ ready: true });
    expect(result).toEqual({ found: false, reason: 'unfinished', status: [footer] });
  });

  it.each(['full', 'scrolled'] as const)('hides thinking and the spinner while keeping a %s screen busy', async paint => {
    const spinner = '   / Comparing the totals… 3.1s';
    const { result, filtered, view } = await render([request, ...thinking, '', spinner, ...composer], paint);
    expect(filtered.hiddenLines).toBe(4);
    expect(filtered.lines.slice(-9)).toEqual([request, '[reasoning hidden: 3 lines]', '',
      '[reasoning hidden: 1 line]', ...composer]);
    expect(result).toEqual({ found: false, reason: 'busy', status: [footer] });
    expect(nudgeVerdict(grok, view)).toEqual({ ready: false, reason: 'busy' });
  });

  it.each(['full', 'scrolled', 'history'] as const)('keeps the whole permission box with %s rows', async paint => {
    const box = ['  │', '  │  >  Run the sample checks?', '  │  │ echo sample', '  │',
      '  │  1 (○) Always allow', '  │  2 (•) Yes, proceed', '  │  3 (○) No, reject', '  │',
      '  1/3:select  │  Tab:next option  │  Ctrl+f:expand'];
    const { result, filtered, view } = await render([request, ...thinking, ...box], paint);
    expect(filtered.lines.slice(-box.length)).toEqual(box);
    expect(filtered.hiddenLines).toBe(thinking.length);
    expect(result).toEqual({ found: false, reason: 'no-composer', status: [] });
    expect(nudgeVerdict(grok, view)).toEqual({ ready: false, reason: 'prompt' });
    expect(detectPrompt(filtered.lines.join('\n'), 'grok')?.options).toHaveLength(3);
  });

  it('keeps a genuine soft wrap in the answer on a normal screen', async () => {
    const lead = '     The sample contains '.padEnd(cols, 'x');
    const tail = '   / part of the reply 3.1s';
    const { result, filtered, view } = await render([request, lead + tail, worked, ...composer], 'normal');
    expect(view.styled.filter(line => line.wrapped).map(line => line.text)).toEqual([tail]);
    expect(result).toEqual({ found: true, prompt: request, answer: [lead, tail], trailer: [worked], status: [footer] });
    expect(filtered.hiddenLines).toBe(0);
  });

  it.each(['top', 'marker', 'bottom'])('respects a soft wrap if the %s row starts on a new line', async hard => {
    const lead = '     The sample contains '.padEnd(cols, 'x');
    const tail = '   / part of the reply 3.1s';
    const frame = composer.slice(0, 3).map((text, i) =>
      (['top', 'marker', 'bottom'][i] === hard ? '\r\n' : '') + text.padEnd(cols)).join('');
    const { result, view } = await render([request, lead + tail, worked.padEnd(cols) + frame, footer], 'normal');
    expect(view.styled.slice(-4, -1).filter(line => line.wrapped)).toHaveLength(2);
    expect(result).toMatchObject({ found: true, answer: [lead, tail] });
  });

  it('keeps an earlier soft wrap outside a later full-width drawing', async () => {
    const earlier = '     Earlier text '.padEnd(cols, 'x') + '   / still part of the same sentence 2s';
    const page = [request, '     All clear.', worked, ...composer].map(text => text.padEnd(cols)).join('');
    const { filtered, result } = await render([earlier, page], 'normal');
    expect(filtered.hiddenLines).toBe(0);
    expect(result).toMatchObject({ found: true, answer: ['     All clear.'] });
  });

  it('keeps choices in a multi-row draft out of the prompt detector', async () => {
    const draft = ['  │ > 1 (•) Allow', '  │   2 (○) Reject'].map(text => text.padEnd(cols - 3) + '│');
    const { view } = await render([worked, composer[0]!, ...draft, ...composer.slice(2)]);
    expect(detectPrompt(view.rows.join('\n'), 'grok', rows, view.styled)).toBeNull();
    expect(nudgeVerdict(grok, view)).toEqual({ ready: false, reason: 'draft' });
  });
});
