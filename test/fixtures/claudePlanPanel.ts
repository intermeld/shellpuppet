import type { StyledLine } from '../../src/core/renderer.js';
import type { NudgeView } from '../../src/agents/types.js';

/** Synthetic only: Claude Code 2.1.346 plan panel has no captured ANSI yet. */
export function claudePanel(cols: 90 | 120 | 220,
  kind: 'plan' | 'hint-plan' | 'choice-plan' | 'diff' | 'file' | 'unknown' | 'preview' = 'plan',
  state: 'idle' | 'draft' | 'busy' = 'idle', draft = 'Person draft', hint = true, panelActivity = false,
  panelRows = 6, choices = true, titledEditor = false) {
  const rule = '─'.repeat(cols);
  const titleRule = ' review-title ';
  const editorTop = titledEditor ? '─'.repeat(cols - titleRule.length - 11) + titleRule + '─'.repeat(11) : rule;
  const title = kind === 'plan' ? 'Plan awaiting approval' : kind === 'diff' ? 'Diff viewer' :
    kind === 'file' ? 'File viewer' : kind === 'unknown' || kind === 'preview' ? 'Preview' : 'Review';
  const isPlan = kind === 'plan' || kind === 'hint-plan' || kind === 'choice-plan';
  const panelWidth = cols >= 110 ? (cols === 120 ? 44 : 70) : cols;
  const leftWidth = cols - panelWidth;
  const top = '┌' + '─'.repeat(panelWidth - 2) + '┐';
  const bottom = '└' + '─'.repeat(panelWidth - 2) + '┘';
  const inside = (text: string) => '│ ' + text.padEnd(panelWidth - 4) + ' │';
  const body = isPlan
    ? [title, ...Array<string>(panelRows - 6).fill(''),
      panelActivity ? '✻ Thinking… (3s)' : 'Do you want to proceed?',
      kind === 'hint-plan' || !choices ? '' : '❯ 1. Allow    2. Deny',
      kind === 'choice-plan' ? 'Esc to close' : kind === 'hint-plan' ? '→ to comment on plan · esc to close' :
        hint ? '→ to comment · esc to close' : 'Enter to approve']
    : [title, ...Array<string>(panelRows - 6).fill(''), 'plan.md', 'const plan = true',
      kind === 'unknown' ? 'Esc to close' : hint ? '→ to comment · esc to close' : 'Esc to close'];
  const panel = [top, ...body.map(inside), bottom];
  const turn = ['❯ make a plan', '● The answer is ready.', '  Answer continues.', '✻ Worked for 2s', '', ''];
  const transcript = cols >= 110
    ? panel.map((row, i) => (turn[i] ?? '').padEnd(leftWidth) + row)
    : [...(panelRows > 6 ? [] : turn.slice(0, 4)), ...panel];
  if (state === 'busy') transcript.unshift('✻ Thinking… (3s · ↓ 20 tokens)');
  const marker = state === 'draft' ? '❯\u00a0' + draft : titledEditor ? '❯' : '❯\u00a0';
  const rows = [...transcript, editorTop, marker, rule, '  ⏵⏵ auto mode on'];
  const styled: StyledLine[] = rows.map(text => ({ text, spans: [{ from: 0, to: text.length,
    fg: text === rule || text === editorTop ? '#888888' : null, bg: null, bold: false, dim: false,
    italic: false, inverse: false }] }));
  const cursor = { x: state === 'draft' ? marker.length : 2, y: rows.length - 3 };
  const view: NudgeView = { rows, styled, cursor, viewportRows: Math.max(24, rows.length), viewportCols: cols,
    ...(titledEditor && { untrimmedRow: (y: number) => y === cursor.y && state === 'idle'
      ? { ...styled[y]!, text: '❯\u00a0' } : styled[y] }) };
  const ansi = '\x1b[2J\x1b[H' + rows.map((row, i) =>
    `\x1b[${i + 1};1H\x1b[2K` + (row === rule || row === editorTop ?
      `\x1b[38;2;136;136;136m${row}\x1b[0m` : row)).join('') +
    `\x1b[${cursor.y + 1};${cursor.x + 1}H`;
  return { rows, styled, view, screen: rows.join('\n'), markerRow: cursor.y, ansi };
}

/** Synthetic focused Claude editor with the side space empty. */
export function claudePlain() {
  const cols = 120;
  const fixture = claudePanel(cols, 'diff');
  const rows = fixture.rows.map((row, index) => index < 6 ? row.slice(0, cols - 44).trimEnd() : row);
  const rule = '─'.repeat(cols);
  const ansi = '\x1b[2J\x1b[H' + rows.map((row, index) =>
    `\x1b[${index + 1};1H\x1b[2K` + (row === rule ? `\x1b[38;2;136;136;136m${row}\x1b[0m` : row)).join('') +
    `\x1b[${fixture.markerRow + 1};3H`;
  return { ansi };
}
