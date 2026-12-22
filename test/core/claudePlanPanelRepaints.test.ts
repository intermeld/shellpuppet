import { expect, it } from 'vitest';
import { claudePanel as readPanel, withoutClaudePanel } from '../../src/agents/claude/panel.js';
import { dimSuggestion, readiness } from '../../src/agents/claude/nudge.js';
import { latestResult, compileSignatures, hideReasoning } from '../../src/core/reasoning.js';
import { ScreenRenderer } from '../../src/core/renderer.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { visibleDecision } from '../../src/core/promptText.js';
import { BUILT_IN_SIGNATURES } from '../../src/agents/index.js';
import { claudeLivePanel, claudeShortPlan } from '../fixtures/claudePlanPanel.js';

const signature = compileSignatures(BUILT_IN_SIGNATURES, 'built-in').signatures.find(s => s.name === 'claude')!;

async function paintedReply(panel: boolean, wraps: number[], answer: [string, string] = ['● blue jay', '']) {
  const { rows } = claudeShortPlan(78, 'editor');
  rows.splice(0, 10, '● Earlier answer, first row', '  second row', '', '✻ Sautéed for 7s · done 3:27',
    '', '❯ Name a bird', '', ...answer, '✻ Sautéed for 0s · done 3:27');
  if (!panel) rows.fill('', 10, 18);
  // Printing through column 80 makes xterm mark the next row as a continuation.
  const output = rows.map((text, row) => {
    if (wraps.includes(row + 1) || (panel && wraps.length && row >= 10 && row < 17)) return text.padEnd(80);
    return row === rows.length - 1 ? text : text + '\r\n';
  }).join('');
  const renderer = new ScreenRenderer({ agent: 'claude', cols: 80, rows: 24 });
  try {
    await renderer.write(output);
    const { lines } = renderer.styledLines();
    for (const row of wraps) expect(lines[row]).toMatchObject({ wrapped: true, confirmedWrap: true });
    const prompt = detectPrompt(renderer.snapshot().screen, 'claude', 24, lines);
    expect(prompt?.signature ?? null).toBe(panel ? 'claude-plan-panel' : null);
    return lines;
  } finally { await renderer.dispose(); }
}

it.each([
  { panel: true, wraps: [3, 7] },
  { panel: true, wraps: [3, 5, 7] },
  { panel: false, wraps: [3, 7] },
  { panel: false, wraps: [3, 5, 7] },
])('reads the latest answer at 80x24 with panel $panel and wrapped rows $wraps', async ({ panel, wraps }) => {
  const lines = await paintedReply(panel, wraps);
  const plain = await paintedReply(panel, []);
  expect(hideReasoning(lines, signature)).toEqual(hideReasoning(plain, signature));
  expect(latestResult(lines, signature, 24)).toMatchObject({
    found: true, prompt: '❯ Name a bird', answer: ['● blue jay'], trailer: ['✻ Sautéed for 0s · done 3:27'],
  });
  const prepared = withoutClaudePanel(lines, 24);
  for (const row of wraps) expect(prepared[row]).toMatchObject({ wrapped: false, confirmedWrap: false });
});

it('refuses the earlier answer when only the new prompt has appeared after a blank row', async () => {
  const lines = await paintedReply(true, [3, 5], ['', '']);
  expect(latestResult(lines, signature, 24)).toMatchObject({ found: false, reason: 'no-answer' });
});

it('keeps a real answer continuation even when it looks like a prompt', async () => {
  const first = '● ' + 'a'.repeat(78);
  const continuation = '❯ still part of the answer';
  const lines = await paintedReply(true, [8], [first, continuation]);
  expect(lines[8]).toMatchObject({ text: continuation, wrapped: true, confirmedWrap: true });
  expect(withoutClaudePanel(lines, 24)[8]).toEqual(lines[8]);
  expect(latestResult(lines, signature, 24)).toMatchObject({
    found: true, prompt: '❯ Name a bird', answer: [first, continuation],
  });
});

it.each(['styles', 'cells'])('keeps the question separate from a full blank row when reading %s', async source => {
  const renderer = new ScreenRenderer({ agent: 'claude', cols: 80, rows: 24 });
  try {
    const question = 'Do you want to proceed?';
    await renderer.write('Bash command\r\n  print example\r\n' + ' '.repeat(80) + question + '\r\n❯ 1. Yes\r\n  2. No');
    const promptRows = renderer.promptRows();
    const { lines } = renderer.styledLines();
    const screen = promptRows.slice(0, lines.length).map(row => row.text).join('\n');
    expect(lines[3]).toMatchObject({ wrapped: true, confirmedWrap: true });
    const prompt = detectPrompt(screen, 'claude', 24, lines, true, source === 'cells' ? () => promptRows : undefined, 80);
    expect(visibleDecision(prompt!.options)?.fields.map(field => field.text).slice(2, 4))
      .toEqual([' '.repeat(80), question]);
  } finally { await renderer.dispose(); }
});

it('keeps a plan recognised through one missing title or editor rule', () => {
  const f = claudeLivePanel(120, 'focused');
  for (const row of [1, f.markerRow - 1]) {
    const rows = [...f.rows];
    rows[row] = row === 1 ? rows[row]!.replace('Plan: garden note', '') : '';
    expect(readPanel(rows)?.plan, String(row)).toBe(true);
  }
});

it('locates a side divider by cells after wide and combining transcript glyphs', () => {
  const rows = [...claudeLivePanel(120, 'focused').rows];
  rows[1] = rows[1]!.replace('  ', '茶');
  rows[2] = rows[2]!.replace('  ', 'e\u0301 ');
  expect(readPanel(rows)?.plan).toBe(true);
  expect(withoutClaudePanel(rows.map(text => ({ text, spans: [] }))).map(line => line.text).join('\n'))
    .not.toContain('Plan: garden note');
});

it('leaves a four-row answer table intact', () => {
  const rows = [...claudeLivePanel(120, 'closed').rows];
  for (let i = 22; i < 26; i++) rows[i] = `  ${String(i)} item`.padEnd(70) + '│' +
    (i === 22 ? 'Plan: afternoon' : `${String(i - 22)}. Do a task`);
  expect(readPanel(rows)).toBeNull();
  expect(withoutClaudePanel(rows.map(text => ({ text, spans: [] })))[22]!.text).toContain('Plan: afternoon');
});

it.each(['Diff viewer', 'File viewer', 'Preview', '/diff'])('keeps %s classified as a viewer', title => {
  const rows = [...claudeLivePanel(120).rows];
  rows[1] = rows[1]!.replace('Plan: garden note', title);
  rows[3] = rows[3]!.replace('1. Check the note is absent.', '→ to comment on plan · esc to close');
  expect(readPanel(rows)).toMatchObject({ plan: false });
});

it('masks the current plan after historical editors and a long history line', () => {
  const f = claudeLivePanel(120);
  const history = claudeLivePanel(220, 'closed').styled;
  const long = { ...history[0]!, text: 'H'.repeat(220) };
  expect(latestResult([...history, long, ...f.styled], signature)).toMatchObject({
    found: true, answer: ['● The garden note plan is ready for review.', '  It has three simple steps.'],
  });
});

it.each([120, 220] as const)('reads the answer below a full-width rule at %i columns', cols => {
  const f = claudeLivePanel(cols);
  const styled = f.styled.map(line => ({ ...line }));
  styled[f.markerRow] = { ...styled[f.markerRow]!, wrapped: true };
  expect(latestResult(styled, signature)).toMatchObject({ found: true,
    answer: ['● The garden note plan is ready for review.', '  It has three simple steps.'] });
});

it('recognises a dim suggestion through an incomplete rule and an inverse caret', () => {
  const f = claudeLivePanel(120, 'suggestion');
  const styled = f.styled.map(line => ({ ...line, spans: [...line.spans] }));
  styled[f.markerRow - 1] = { ...styled[f.markerRow - 1]!, text: '' };
  styled[f.markerRow] = { ...styled[f.markerRow]!, spans: [
    { ...styled[f.markerRow]!.spans[0]!, from: 0, to: 3, inverse: true, dim: false },
    { ...styled[f.markerRow]!.spans[1]!, from: 3 },
  ] };
  const view = { ...f.view, rows: styled.map(line => line.text), styled };
  expect(dimSuggestion(view)).toBe(true);
  expect(readiness(view)).not.toBe('ready');
});

it('withholds a dim suggestion after the lower rule disappears', () => {
  const f = claudeLivePanel(120, 'suggestion');
  const styled = f.styled.map(line => ({ ...line }));
  styled[f.markerRow + 1] = { ...styled[f.markerRow + 1]!, text: '' };
  expect(dimSuggestion({ ...f.view, rows: styled.map(line => line.text), styled })).toBe(true);
});

it('does not mistake a mixed-ink personal continuation for a suggestion', () => {
  const f = claudeLivePanel(120, 'suggestion');
  const styled = [...f.styled];
  styled.splice(f.markerRow + 1, 0, { text: '  personal continuation',
    spans: [{ ...styled[f.markerRow]!.spans[0]!, from: 0, to: 23 }] });
  expect(dimSuggestion({ ...f.view, rows: styled.map(line => line.text), styled })).toBe(false);
  expect(latestResult(styled, signature)).toMatchObject({ found: false, reason: 'prompt-typed' });
});

it('reads the answer through a dim suggestion with an inverse first glyph', () => {
  const f = claudeLivePanel(120, 'suggestion');
  const styled = f.styled.map(line => ({ ...line, spans: [...line.spans] }));
  styled[f.markerRow] = { ...styled[f.markerRow]!, spans: [
    { ...styled[f.markerRow]!.spans[0]!, from: 0, to: 3, inverse: true, dim: false },
    { ...styled[f.markerRow]!.spans[1]!, from: 3 },
  ] };
  expect(latestResult(styled, signature)).toMatchObject({ found: true,
    answer: ['● The garden note plan is ready for review.', '  It has three simple steps.'] });
});
