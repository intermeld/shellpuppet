import type { StyledLine } from '../../src/core/renderer.js';
import type { NudgeView } from '../../src/agents/types.js';

/** Synthetic only: Claude Code 2.1.346 plan panel has no captured ANSI yet. */
export function claudePanel(cols: 90 | 120 | 220, kind: 'plan' | 'diff' | 'file' = 'plan',
  state: 'idle' | 'draft' | 'busy' = 'idle', draft = 'Person draft', hint = true, panelActivity = false,
  panelRows = 6) {
  const rule = '─'.repeat(cols);
  const title = kind === 'plan' ? 'Plan awaiting approval' : kind === 'diff' ? 'Diff viewer' : 'File viewer';
  const panelWidth = cols >= 110 ? (cols === 120 ? 44 : 70) : cols;
  const leftWidth = cols - panelWidth;
  const top = '┌' + '─'.repeat(panelWidth - 2) + '┐';
  const bottom = '└' + '─'.repeat(panelWidth - 2) + '┘';
  const inside = (text: string) => '│ ' + text.padEnd(panelWidth - 4) + ' │';
  const body = kind === 'plan'
    ? [title, ...Array<string>(panelRows - 6).fill(''),
      panelActivity ? '✻ Thinking… (3s)' : 'Do you want to proceed?',
      '❯ 1. Allow    2. Deny', hint ? '→ to comment · esc to close' : 'Enter to approve']
    : [title, ...Array<string>(panelRows - 6).fill(''), 'plan.md', 'const plan = true',
      hint ? '→ to comment · esc to close' : 'Esc to close'];
  const panel = [top, ...body.map(inside), bottom];
  const turn = ['❯ make a plan', '● The answer is ready.', '  Answer continues.', '✻ Worked for 2s', '', ''];
  const transcript = cols >= 110
    ? panel.map((row, i) => (turn[i] ?? '').padEnd(leftWidth) + row)
    : [...(panelRows > 6 ? [] : turn.slice(0, 4)), ...panel];
  if (state === 'busy') transcript.unshift('✻ Thinking… (3s · ↓ 20 tokens)');
  const marker = state === 'draft' ? '❯\u00a0' + draft : '❯\u00a0';
  const rows = [...transcript, rule, marker, rule, '  ⏵⏵ auto mode on'];
  const styled: StyledLine[] = rows.map(text => ({ text, spans: [{ from: 0, to: text.length,
    fg: text === rule ? '#888888' : null, bg: null, bold: false, dim: false,
    italic: false, inverse: false }] }));
  const cursor = { x: marker.length, y: rows.length - 3 };
  const view: NudgeView = { rows, styled, cursor, viewportRows: Math.max(24, rows.length), viewportCols: cols };
  const ansi = '\x1b[2J\x1b[H' + rows.map((row, i) =>
    `\x1b[${i + 1};1H\x1b[2K` + (row === rule ? `\x1b[38;2;136;136;136m${row}\x1b[0m` : row)).join('') +
    `\x1b[${cursor.y + 1};${cursor.x + 1}H`;
  return { rows, styled, view, screen: rows.join('\n'), markerRow: cursor.y, ansi };
}
