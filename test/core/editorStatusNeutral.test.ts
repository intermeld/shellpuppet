import { describe, expect, it } from 'vitest';
import { claude } from '../../src/agents/claude/index.js';
import { muse } from '../../src/agents/muse/index.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { NUDGE_QUIET_MS, nudgeVerdict } from '../../src/core/nudge.js';
import type { StyledLine } from '../../src/core/renderer.js';

const rule = '─'.repeat(80);
const voice = '── Voice input (Alt+V to start) ' + '─'.repeat(80 - '── Voice input (Alt+V to start) '.length);
const partialBox = ['╭── Confirm operation ──╮', '│ Proceed               │'];

function focused(agent: 'claude' | 'muse', below: string[], painted = false,
  colour = false) {
  const rows = [agent === 'claude' ? rule : voice, '❯', rule, ...below];
  const ink = agent === 'claude' ? '#888888' : '#676c74';
  const styled: StyledLine[] = rows.map((text, row) => ({ text, spans: row === 0 || row === 2
    ? [{ from: 0, to: text.length, fg: ink, bg: null, bold: false,
      dim: agent === 'muse', italic: false, inverse: false }]
    : row === 3 && colour ? [{ from: 0, to: text.length, fg: null,
      bg: '#525252', bold: false, dim: false, italic: false, inverse: false }] : [] }));
  const caret: StyledLine = { text: '❯  ', spans: [{ from: 2,
    to: 3, fg: null, bg: null, bold: false,
    dim: false, italic: false, inverse: true }] };
  const view = { rows, styled, cursor: painted ? { x: 3, y: 4 } :
    { x: 2, y: 1 }, cursorHidden: false,
    viewportCols: 80, viewportRows: 24, unchangedMs: NUDGE_QUIET_MS + 1,
    untrimmedRow: (row: number) => row === 1 ? painted ? caret : { ...caret, spans: [] } : styled[row] };
  return { view, module: agent === 'claude' ? claude : muse };
}

describe('neutral status rows and partly drawn boxes', () => {
  for (const agent of ['claude', 'muse'] as const) {
    it(`${agent} keeps a lone custom-status marker neutral under a focused editor`, () => {
      const { view, module } = focused(agent, ['  Project example', '❯ status output']);
      expect(module.nudge!.inputProof!(view).span).toBeDefined();
      expect(nudgeVerdict(module, view)).toEqual({ ready: true });
    });
    it(`${agent} keeps a coloured gauge neutral under a focused editor`, () => {
      const { view, module } = focused(agent, ['  Context ███░ 50%'], false, true);
      expect(module.nudge!.inputProof!(view).span).toBeDefined();
    });
    it(`${agent} keeps a synthetic below-editor list with no live basis neutral`, () => {
      const { view, module } = focused(agent, ['> Proceed', '  Go back']);
      expect(module.nudge!.inputProof!(view).span).toBeDefined();
    });
    it(`${agent} vetoes a partly drawn box before its bottom border arrives`, () => {
      const { view, module } = focused(agent, partialBox, true);
      expect(module.nudge!.inputProof!(view).reason).toBe('competing-widget');
      expect(nudgeVerdict(module, view).ready).toBe(false);
    });
  }

  it('supersedes a Muse approval when a new box is only partly painted', () => {
    const rows = [voice, 'Would you like to allow this tool action?', '  Tool action: run a sample command',
      '⟩ 1. Yes, proceed (y)', '  2. No, and tell Muse Code what to do differently (esc)',
      'Change approval defaults in /permissions', rule, ...partialBox];
    expect(detectPrompt(rows.join('\n'), 'muse')).toBeNull();
  });

  it('holds a synthetic below-editor slash list with no live basis as a draft', () => {
    const { view } = focused('claude', ['> /model  choose model', '  /mcp    list servers']);
    view.rows[1] = '❯\u00a0/';
    view.styled[1] = { text: view.rows[1], spans: [] };
    view.cursor = { x: 3, y: 1 };
    view.untrimmedRow = row => row === 1 ? { text: view.rows[1]!, spans: [] } : view.styled[row];
    expect(claude.nudge!.inputProof!(view).span).toBeDefined();
    expect(nudgeVerdict(claude, view).ready).toBe(false);
  });
});
