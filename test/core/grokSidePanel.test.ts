import { expect, it } from 'vitest';
import { grok } from '../../src/agents/grok/index.js';
import { nudgeVerdict } from '../../src/core/nudge.js';
import { detectPrompt, SELECTED_OPTION_MARKER } from '../../src/core/promptDetector.js';
import { decisionAtNewWidth, decisionForReport, visibleDecision } from '../../src/core/promptText.js';
import { hideReasoning, latestResult, signatureFor } from '../../src/core/reasoning.js';
import { ScreenRenderer } from '../../src/core/renderer.js';
import { stringWidth } from '../../src/core/stringWidth.js';
import { besidePanel, paintedApproval, sideApproval, sideTurn } from '../fixtures/grokPanel.js';

const signature = signatureFor('grok')!;
const sizes = [[112, 0], [130, 36], [140, 40], [160, 44]] as const;

it('compares independent painted rows only when crossing the panel boundary', async () => {
  async function read(cols: number, left: number, command?: string) {
    const renderer = new ScreenRenderer({ cols, rows: 24, agent: 'grok' });
    try {
      await renderer.write(paintedApproval(cols, left, command));
      const frame = renderer.snapshot();
      const prompt = detectPrompt(frame.screen, 'grok', 24, renderer.promptStyles(frame.lines), true, () => frame.promptRows, cols)!;
      return visibleDecision(prompt.options)!;
    } finally { await renderer.dispose(); }
  }
  const plain = await read(112, 0);
  const split = await read(140, 40);
  expect(decisionAtNewWidth(plain, split)).toBeDefined();
  expect(decisionAtNewWidth(split, plain)).toBeDefined();
  expect(decisionAtNewWidth(plain, await read(140, 40, 'inspect  sample'))).toBeUndefined();
  expect(decisionAtNewWidth(plain, await read(120, 0))).toBeUndefined();
});

it.each(sizes)('reads the same approval and decision at %i columns', (cols, left) => {
  const body = sideApproval('inspect $sample');
  const plain = detectPrompt(body.join('\n'), 'grok')!;
  const rows = besidePanel(body, left);
  const prompt = detectPrompt(rows.join('\n'), 'grok', 24, undefined, true, undefined, cols);
  expect(prompt?.notice?.kind).toBe('permission');
  expect(prompt).toEqual(plain);
  expect(decisionForReport(prompt!.options)).toBe(decisionForReport(plain.options));
  expect(visibleDecision(prompt!.options)?.command?.head).toContain('inspect $sample--details');
  expect(nudgeVerdict(grok, { rows, viewportRows: 24, viewportCols: cols, unchangedMs: 2000 }))
    .toEqual({ ready: false, reason: 'prompt' });
});

it.each(sizes)('locates the input and proves the exact draft at %i columns', async (cols, left) => {
  const renderer = new ScreenRenderer({ cols, rows: 24, agent: 'grok' });
  try {
    for (const draft of ['', 'inspect sample']) {
      const page = besidePanel(sideTurn(cols - left, draft), left);
      const y = page.findIndex(text => text.includes('│ > '));
      const x = left + 6 + draft.length;
      await renderer.write('\x1b[2J\x1b[H' + page.join('\r\n') + '\x1b[' + (y + 1) + ';' + (x + 1) + 'H');
      const styled = renderer.styledLines().lines;
      const view = { rows: styled.map(line => line.text), styled, cursor: renderer.cursor, viewportCols: cols,
        viewportRows: 24, unchangedMs: 2000, untrimmedRow: (row: number) => renderer.untrimmedRow(row) };
      expect(grok.input!.composerVisible!(view)).toBe(true);
      expect(nudgeVerdict(grok, view)).toEqual(draft ? { ready: false, reason: 'draft' } : { ready: true });
      if (draft) {
        expect(nudgeVerdict(grok, { ...view, expectedDraft: draft })).toEqual({ ready: true });
        expect(nudgeVerdict(grok, { ...view, expectedDraft: 'inspect other' }).ready).toBe(false);
      }
      const elsewhere = { x: left ? 6 + draft.length : 1, y };
      expect(nudgeVerdict(grok, { ...view, cursor: elsewhere, expectedDraft: draft || undefined }).ready).toBe(false);
    }
  } finally { await renderer.dispose(); }
});

it.each(['rows', 'full width', 'scrollback'])('keeps the answer and hides thinking beside a panel with %s', async mode => {
  const renderer = new ScreenRenderer({ cols: 140, rows: 14, agent: 'grok' });
  try {
    const rows = besidePanel(sideTurn(100), 40);
    const page = mode === 'full width' ? rows.map(row => row + ' '.repeat(140 - stringWidth(row))).join('') : rows.join('\r\n');
    if (mode === 'scrollback') await renderer.write('     > Earlier request\r\n     An earlier reply\r\n');
    await renderer.write(page);
    const { lines, firstVisible } = renderer.styledLines({ above: 10 });
    const hidden = hideReasoning(lines, signature, firstVisible)!;
    expect.soft(hidden.hiddenLines).toBe(2);
    expect.soft(hidden.lines.join('\n')).not.toContain('Private intermediate text');
    expect.soft(hidden.lines).toContain('     The sample passed.');
    expect.soft(hidden.rows[hidden.lines.indexOf('     The sample passed.')]).toBe(5);
    expect(latestResult(lines, signature, 14)).toMatchObject({ found: true, prompt: '     > Review the sample',
      answer: ['     The sample passed.'], trailer: ['     Worked for 2s'], status: ['  Shift+Tab:mode  │  Ctrl+x:shortcuts'] });
  } finally { await renderer.dispose(); }
});

it('keeps a live turn busy, including when a tail starts inside the thinking block', () => {
  const body = sideTurn(100);
  body.splice(4, 3, '  │  Checking again', '', '   / Still working… 3.1s');
  const rows = besidePanel(body, 40);
  const lines = rows.map(text => ({ text, spans: [] }));
  expect(latestResult(lines, signature)).toMatchObject({ found: false, reason: 'busy' });
  expect(nudgeVerdict(grok, { rows, viewportCols: 140, viewportRows: 14, unchangedMs: 2000,
    cursor: { x: 46, y: 9 }, whenBusy: 'skip' })).toEqual({ ready: false, reason: 'busy' });
  expect(hideReasoning(lines, signature, 2)!.lines.join('\n')).not.toContain('Private intermediate text');
});

it('reads option ink on the right and keeps the original screen and row numbers', async () => {
  const renderer = new ScreenRenderer({ cols: 140, rows: 24, agent: 'grok' });
  try {
    const rows = besidePanel(sideApproval(), 40);
    rows[11] = ' '.repeat(39) + '│\x1b[7m  │  2 (•) Yes, proceed\x1b[0m';
    rows[12] = '\x1b[7m' + 'Activity'.repeat(4).padEnd(39) + '\x1b[0m│  │  3 (○) No, reject';
    await renderer.write(rows.join('\r\n'));
    const frame = renderer.snapshot();
    expect(frame.lines[12]).toMatch(/^Activity/u);
    expect(frame.lines[11]).toBe(SELECTED_OPTION_MARKER + ' '.repeat(39) + '│  │  2 (•) Yes, proceed');
    const styles = renderer.promptStyles(frame.lines);
    expect(styles).toBeDefined();
    const prompt = detectPrompt(frame.screen, 'grok', 24, styles, true, () => frame.promptRows, 140);
    expect(prompt).toMatchObject({ selectedOption: 0, optionRows: [11, 12], notice: { kind: 'permission' } });
    const plain = sideApproval();
    const cells = plain.map(text => ({ text, wrapped: false }));
    plain[11] = SELECTED_OPTION_MARKER + plain[11]!;
    const other = detectPrompt(plain.join('\n'), 'grok', 24, undefined, true, () => cells, 100);
    expect(decisionForReport(prompt!.options)).toBe(decisionForReport(other!.options));
  } finally { await renderer.dispose(); }
});

it('reads a clipped approval even when all rows have extra bars', () => {
  const rows = sideApproval().slice(5, -1).filter(row => row.includes('│'));
  expect(detectPrompt(besidePanel(rows, 40).join('\n'), 'grok')?.notice?.kind).toBe('permission');
});

it('keeps bars in a quoted command literal through the final row', () => {
  const rows = sideApproval().map(row => '  │  │ example'.padEnd(39) + '│' + row);
  expect(hideReasoning(rows.map(text => ({ text, spans: [] })), signature)!.lines).toEqual(rows);
  expect(detectPrompt(rows.join('\n'), 'grok')).toBeNull();
});

it.each(['  1/3:select  │  Tab:next option', '  └────────────┘'])('keeps a table quoting %s intact', quote => {
  const rows = ['  A', '  B', quote, '  D'].map(row => '  table cell'.padEnd(39) + '│' + row);
  expect(hideReasoning(rows.map(text => ({ text, spans: [] })), signature)!.lines).toEqual(rows);
});

it.each(['command', 'table', 'diff', 'gap', 'moving border'])('keeps a vertical bar inside a %s literal', kind => {
  const prefix = kind === 'command' ? '  │  │ echo part' : kind === 'diff' ? '+   example' : '  table cell';
  const rows = sideApproval().map(row => prefix.padEnd(39) + '│' + row);
  if (kind === 'gap') rows[8] = '';
  else if (kind === 'moving border') rows[3] = ' ' + rows[3]!;
  else rows[rows.length - 2] = '  End of sample';
  const lines = rows.map(text => ({ text, spans: [] }));
  expect(hideReasoning(lines, signature)!.lines).toEqual(rows);
  expect(detectPrompt(rows.join('\n'), 'grok')).toBeNull();
});
