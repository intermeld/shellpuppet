import { expect, it } from 'vitest';
import { claudePanel, withoutClaudePanel } from '../../src/agents/claude/panel.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { latestResult, compileSignatures } from '../../src/core/reasoning.js';
import { BUILT_IN_SIGNATURES } from '../../src/agents/index.js';
import { claudeLivePanel, claudeShortPlan } from '../fixtures/claudePlanPanel.js';
import { claudeDraft } from '../fixtures/claudeDraft.js';
import { dimSuggestion } from '../../src/agents/claude/nudge.js';
import type { StyledLine } from '../../src/core/renderer.js';

const signature = compileSignatures(BUILT_IN_SIGNATURES, 'built-in').signatures.find(s => s.name === 'claude')!;
const styled = (rows: string[]): StyledLine[] => rows.map(text => ({ text, spans: [{ from: 0, to: text.length,
  fg: /^─{10,}$/u.test(text) ? '#888888' : null, bg: null, bold: false, dim: false,
  italic: false, inverse: false }] }));

/** Invented content in the 2.1.354 side panel geometry. */
function currentPlan(cols: 120 | 220) {
  const source = claudeLivePanel(cols);
  const rows = [...source.rows];
  const left = cols === 120 ? 66 : 153;
  for (const row of [3, 4, 5]) rows[row] = rows[row]!.slice(0, left + 1);
  for (const [row, label] of [[3, 'Goal'], [10, 'Step 1: Check the garden'],
    [17, 'Step 2: Write the note'], [24, 'Step 3: Verify']] as const)
    rows[row] = rows[row]!.slice(0, left + 1) + '   ' + label;
  rows[source.markerRow - 2] = '';
  return rows;
}

it.each([120, 220] as const)('recognises and masks the current Step panel at %i columns', cols => {
  const rows = currentPlan(cols);
  expect(claudePanel(rows)?.plan).toBe(true);
  expect(latestResult(styled(rows), signature)).toMatchObject({ found: true,
    answer: ['● The garden note plan is ready for review.', '  It has three simple steps.'] });
});

it('keeps a decision when one divider row is blank', () => {
  const rows = currentPlan(120);
  rows[23] = rows[23]!.slice(0, 66);
  expect(claudePanel(rows)?.plan).toBe(true);
});

it.each(['Diff viewer', 'File viewer', 'Preview', '/diff'])('keeps an interrupted %s as a viewer', name => {
  const rows = currentPlan(120);
  rows[1] = rows[1]!.replace('Plan: garden note', name);
  rows[10] = rows[10]!.slice(0, 66);
  expect(claudePanel(rows)).toMatchObject({ plan: false });
});

it('does not mask an ordinary answer table with a cancelled status cell', () => {
  const rows = [...claudeLivePanel(120, 'closed').rows];
  for (let y = 21; y < 28; y++) rows[y] = `  ${y} garden entry`.padEnd(66) + '│' +
    (y === 21 ? ' Plan: morning' : y === 27 ? ' ✕ cancelled' : ` ${y - 21}. Water a pot`);
  expect(claudePanel(rows)).toBeNull();
  expect(withoutClaudePanel(styled(rows))[27]!.text).toContain('cancelled');
});

it('leaves aligned historical answer columns outside the current viewport', () => {
  const rows = Array.from({ length: 40 }, (_, y) => `● Garden entry ${y}`.padEnd(66) + `│ value ${y}`);
  const current = currentPlan(120);
  const tail = [...rows, ...current];
  const masked = withoutClaudePanel(styled(tail));
  expect(masked[0]!.text).toContain('value 0');
  expect(masked[39]!.text).toContain('value 39');
  expect(masked.at(-current.length + 1)!.text).not.toContain('Plan: garden note');
});

it.each(['editor', 'panel'] as const)('recognises a short plan at 90x27 with %s focus', focus => {
  const { rows } = claudeShortPlan(90, focus, 27);
  expect(claudePanel(rows)).toMatchObject({ plan: true, left: 0 });
  expect(detectPrompt(rows.join('\n'), 'claude')?.signature).toBe('claude-plan-panel');
});

it('recognises a side panel from its controls when the steps are out of view', () => {
  const { rows } = claudeLivePanel(120, 'focused');
  rows[1] = rows[1]!.replace('Plan: garden note', 'Spring garden checklist');
  for (const row of [3, 4, 5]) rows[row] = rows[row]!.slice(0, 67);
  expect(claudePanel(rows)).toMatchObject({ plan: true, left: 66 });
});

it.each(['[ Start ]', '[ Start ]  review the changes'])(
  'recognises the side action "%s" by its control and close button', action => {
    const rows = currentPlan(120).map(row => row.replace(/\[ Start \].*$/u, action));
    expect(claudePanel(rows)).toMatchObject({ plan: true, left: 66 });
    expect(claudePanel(rows.map(row => row.replace('✕', '')))).toBeNull();
    rows[1] = rows[1]!.replace('Plan: garden note', 'File viewer');
    expect(claudePanel(rows)).toMatchObject({ plan: false });
  });

it('ignores Start quoted beside a side panel action', () => {
  const rows = currentPlan(120).map(row => row.replace('[ Start ]', 'Example: [ Start ]'));
  expect(claudePanel(rows)).toBeNull();
});

it.each(['File viewer', 'Diff viewer', 'Preview', '/diff'])('ignores Start in a short %s', title => {
  const { rows } = claudeShortPlan(80, 'panel');
  const viewer = rows.map(row => row.replace('Spring garden checklist', text => title.padEnd(text.length)));
  expect(claudePanel(viewer)).toMatchObject({ plan: false });
  expect(detectPrompt(viewer.join('\n'), 'claude')).toBeNull();
});

it.each(['Example: [ Start ]  enter to start · → to comment · esc to close',
  '[ Start ]', '[ Start ]  review the changes', 'Esc to close'])(
  'does not infer approval from a heading and steps with the footer "%s"', footer => {
    const { rows } = claudeLivePanel(90);
    const panel = rows.map(row => row.includes('[ Start ]') ? '│  ' + footer.padEnd(84) + '  │' : row);
    expect(claudePanel(panel)).toMatchObject({ plan: false });
    expect(detectPrompt(panel.join('\n'), 'claude')).toBeNull();
  });

it('ignores an action row quoted in the body of a panel', () => {
  const { rows } = claudeLivePanel(90);
  const action = rows.findIndex(row => row.includes('[ Start ]'));
  rows[action - 4] = rows[action]!;
  rows[action] = rows[action - 1]!;
  expect(claudePanel(rows)).toMatchObject({ plan: false });
});

it('leaves a box quoted in an answer above an idle editor in the transcript', () => {
  const { rows } = claudeLivePanel(90);
  const quote = rows.filter(row => /^[╭│╰]/u.test(row)).map(row => '  ' + row);
  const screen = ['● The review looked like this.', ...quote, '', ...claudeDraft(92, [])];
  expect(claudePanel(screen)).toBeNull();
  expect(detectPrompt(screen.join('\n'), 'claude')).toBeNull();
  expect(withoutClaudePanel(styled(screen)).map(line => line.text)).toEqual(screen);
});

it.each([90, 120] as const)('ignores an old panel above newer output at %i columns', cols => {
  const { rows, markerRow } = claudeLivePanel(cols);
  rows[markerRow - 2] = '● The note has been saved.';
  expect(claudePanel(rows)).toBeNull();
  expect(detectPrompt(rows.join('\n'), 'claude')).toBeNull();
});

it('ignores an upper plan above a closed current viewport', () => {
  const old = claudeLivePanel(90).styled;
  const current = claudeLivePanel(90, 'closed').styled;
  expect(claudePanel([...old, ...current].map(line => line.text), current.length)).toBeNull();
});

it('reads a finished turn with the current done clock and holds a spinner', () => {
  const rows = [...claudeLivePanel(120, 'closed').rows];
  rows[4] = '✻ Brewed for 0s · done 19:43';
  const finished = styled(rows);
  expect(latestResult(finished, signature)).toMatchObject({ found: true });
  rows[4] = '✻ Brewing… (1s)';
  expect(latestResult(styled(rows), signature).found).toBe(false);
});

it('recognises a dim emoji under an inverse caret', () => {
  const f = claudeLivePanel(120, 'suggestion');
  const marker = f.markerRow;
  const text = '❯\u00a0🌱 plant herbs';
  const styled = f.styled.map(line => ({ ...line, spans: [...line.spans] }));
  styled[marker] = { text, spans: [
    { ...styled[marker]!.spans[0]!, from: 0, to: 2 },
    { ...styled[marker]!.spans[0]!, from: 2, to: 4, inverse: true },
    { ...styled[marker]!.spans[0]!, from: 4, to: text.length, dim: true },
  ] };
  expect(dimSuggestion({ ...f.view, rows: styled.map(line => line.text), styled })).toBe(true);
  expect(latestResult(styled, signature)).toMatchObject({ found: true });
});

it('holds a dim suggestion through an incomplete lower rule and status repaint', () => {
  const f = claudeLivePanel(120, 'suggestion');
  const styled = f.styled.map(line => ({ ...line }));
  styled[f.markerRow + 1] = { ...styled[f.markerRow + 1]!, text: '' };
  styled[f.markerRow + 2] = { ...styled[f.markerRow + 2]!, text: '' };
  expect(dimSuggestion({ ...f.view, rows: styled.map(line => line.text), styled })).toBe(true);
});

it('reads a ruled two-row suggestion after a wrapped input marker', () => {
  const f = claudeLivePanel(120, 'suggestion');
  const styled = f.styled.map(line => ({ ...line, spans: [...line.spans] }));
  styled[f.markerRow] = { ...styled[f.markerRow]!, wrapped: true };
  styled.splice(f.markerRow + 1, 0, { text: '  later today', spans: [
    { ...styled[f.markerRow]!.spans.at(-1)!, from: 0, to: 13, dim: true },
  ] });
  expect(latestResult(styled, signature)).toMatchObject({ found: true });
});
