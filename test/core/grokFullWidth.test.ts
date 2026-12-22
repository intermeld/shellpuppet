import { describe, expect, it } from 'vitest';
import { grok } from '../../src/agents/grok/index.js';
import { NUDGE_QUIET_MS, nudgeVerdict } from '../../src/core/nudge.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { hideReasoning, latestResult, signatureFor } from '../../src/core/reasoning.js';
import { ScreenRenderer } from '../../src/core/renderer.js';

const signature = signatureFor('grok')!;
const request = '     > Check the sample';
const worked = '     Worked for 3s';
const thinking = ['  │  ♦ Thinking…', '  │  Checking the sample', '  │  Comparing the totals'];
const footer = '  Shift+Tab:mode  │  Ctrl+x:shortcuts';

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
