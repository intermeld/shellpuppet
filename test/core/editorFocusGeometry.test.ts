import { describe, expect, it } from 'vitest';
import { claude } from '../../src/agents/claude/index.js';
import { muse } from '../../src/agents/muse/index.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { nudgeVerdict, NUDGE_QUIET_MS } from '../../src/core/nudge.js';
import type { StyledLine } from '../../src/core/renderer.js';

const rule = '─'.repeat(80);
const voice = '── Voice input (Alt+V to start) ' + '─'.repeat(80 - '── Voice input (Alt+V to start) '.length);
const museFooter = '  muse-wonder-full-1.0 · high · C:\\work\\project · Launch overrides';

function focused(agent: 'claude' | 'muse', below: string[], options: {
  highlight?: { row: number; from?: number; to?: number };
  cursor?: { x: number; y: number };
  painted?: boolean;
  cursorHidden?: boolean;
} = {}) {
  const rows = [agent === 'claude' ? rule : voice, '❯', rule, ...below];
  const ink = agent === 'claude' ? '#888888' : '#676c74';
  const styled: StyledLine[] = rows.map((text, row) => ({ text, spans: row === 0 || row === 2
    ? [{ from: 0, to: text.length, fg: ink, bg: null, bold: false,
      dim: agent === 'muse', italic: false, inverse: false }]
    : row === options.highlight?.row ? [{ from: options.highlight.from ?? 0,
      to: options.highlight.to ?? text.length, fg: null, bg: '#525252', bold: false,
      dim: false, italic: false, inverse: false }] : [] }));
  const caret: StyledLine = { text: '❯  ', spans: options.painted ? [{ from: 2, to: 3, fg: null,
    bg: null, bold: false, dim: false, italic: false, inverse: true }] : [] };
  const view = { rows, styled, cursor: options.cursor ?? { x: 2, y: 1 },
    cursorHidden: options.cursorHidden ?? false, viewportCols: 80, viewportRows: 24,
    unchangedMs: NUDGE_QUIET_MS + 1,
    untrimmedRow: (row: number) => row === 1 ? caret : styled[row] };
  return { view, module: agent === 'claude' ? claude : muse };
}

describe('editor focus and chooser geometry', () => {
  it.each(['gauge', 'marker'] as const)('Muse keeps %s status plus its ordinary footer neutral', kind => {
    const status = kind === 'gauge' ? '  Context ███░ 50%' : '❯ status output';
    const { view, module } = focused('muse', [status, museFooter],
      kind === 'gauge' ? { highlight: { row: 3 } } : {});
    expect(module.nudge!.inputProof!(view).span).toBeDefined();
    expect(nudgeVerdict(module, view)).toEqual({ ready: true });
  });

  it('does not call a partly coloured gauge a highlighted choice', () => {
    const gauge = '  Context ███░ 50%';
    const { view, module } = focused('muse', [gauge, '  More status'],
      { highlight: { row: 3, from: gauge.indexOf('█'), to: gauge.indexOf('░') } });
    expect(module.nudge!.inputProof!(view).span).toBeDefined();
  });

  for (const agent of ['claude', 'muse'] as const) {
    for (const [place, choices] of [
      ['first', ['> Yes', '  No']],
      ['middle', ['  Back', '> Yes', '  No']],
      ['last', ['  Yes', '> No']],
    ] as const) {
      it(`${agent} treats a synthetic selected-${place} list below a focused editor as neutral`, () => {
        const { view, module } = focused(agent, [...choices]);
        expect(module.nudge!.inputProof!(view).span).toBeDefined();
        expect(nudgeVerdict(module, view)).toEqual({ ready: true });
      });
    }

    it(`${agent} refuses a button bar when the visible cursor left a stale painted caret`, () => {
      const { view, module } = focused(agent, ['Confirm change?', '[ Yes ]  [ No ]'],
        { cursor: { x: 3, y: 4 }, painted: true });
      expect(module.nudge!.inputProof!(view).reason).toBe('cursor');
      expect(nudgeVerdict(module, view).ready).toBe(false);
    });

    it(`${agent} refuses a one-button confirmation when its cursor is on the heading`, () => {
      const { view, module } = focused(agent, ['Confirm change?', '[ Yes ]'],
        { cursor: { x: 3, y: 3 }, painted: true });
      expect(module.nudge!.inputProof!(view).reason).toBe('cursor');
    });
  }

  it('keeps an earlier Muse approval under a synthetic later list with no live basis', () => {
    const rows = [voice, 'Would you like to allow this tool action?',
      '  Tool action: run a sample command', '⟩ 1. Yes, proceed (y)',
      '  2. No, and tell Muse Code what to do differently (esc)',
      'Change approval defaults in /permissions', rule, '  Yes', '> No'];
    expect(detectPrompt(rows.join('\n'), 'muse')?.selectedOption).toBe(0);
  });
});
