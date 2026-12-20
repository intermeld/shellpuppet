import { describe, expect, it } from 'vitest';
import { claude } from '../../src/agents/claude/index.js';
import { muse } from '../../src/agents/muse/index.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { NUDGE_QUIET_MS, nudgeVerdict } from '../../src/core/nudge.js';
import type { StyledLine } from '../../src/core/renderer.js';

const rule = '─'.repeat(80);
const voice = '── Voice input (Alt+V to start) ' + '─'.repeat(80 - '── Voice input (Alt+V to start) '.length);
const modal = ['╭── Confirm operation ──╮', '│ > Proceed             │',
  '│   Go back             │', '╰───────────────────────╯'];

function frame(agent: 'claude' | 'muse', extras: string[] = [], partial?: 'top' | 'bottom', painted = false) {
  const rows = [agent === 'claude' ? rule : voice, '❯', rule, ...extras];
  const ink = agent === 'claude' ? '#888888' : '#676c74';
  const styled: StyledLine[] = rows.map((text, y) => ({ text, spans: y === 0 || y === 2
    ? [{ from: 0, to: partial === (y === 0 ? 'top' : 'bottom') ? 1 : text.length,
      fg: ink, bg: null, bold: false, dim: agent === 'muse', italic: false, inverse: false }] : [] }));
  const caret: StyledLine = { text: '❯  ', spans: painted ? [{ from: 2, to: 3,
    fg: null, bg: null, bold: false, dim: false, italic: false, inverse: true }] : [] };
  const view = { rows, styled, cursor: extras.length ? { x: 2, y: extras.length > 1 ? 4 : 3 } :
    painted ? { x: 0, y: 3 } : { x: 2, y: 1 },
    cursorHidden: false, viewportCols: 80, viewportRows: 24, unchangedMs: NUDGE_QUIET_MS + 1,
    untrimmedRow: (y: number) => y === 1 ? caret : styled[y] };
  return { view, module: agent === 'claude' ? claude : muse };
}

describe('editor frame proof regressions', () => {
  for (const agent of ['claude', 'muse'] as const) {
    it(`${agent} vetoes a later unfamiliar framed selection`, () => {
      const { view, module } = frame(agent, modal, undefined, true);
      expect(module.nudge!.inputProof!(view).reason).toBe('competing-widget');
      expect(nudgeVerdict(module, view).ready).toBe(false);
    });
    it(`${agent} treats a synthetic below-editor list with no live basis as neutral`, () => {
      const { view, module } = frame(agent, ['> Proceed', '  Go back']);
      view.cursor = { x: 2, y: 1 };
      expect(module.nudge!.inputProof!(view).span).toBeDefined();
    });
    for (const ink of ['inverse', 'background'] as const) {
      it(`${agent} treats a synthetic ${ink} below-editor row with no live basis as neutral`, () => {
        const { view, module } = frame(agent, ['  Proceed', '  Go back']);
        view.cursor = { x: 2, y: 1 };
        view.styled[3] = { text: '  Proceed', spans: [{ from: 0, to: 9,
          fg: null, bg: ink === 'background' ? '#424242' : null,
          bold: false, dim: false, italic: false, inverse: ink === 'inverse' }] };
        expect(module.nudge!.inputProof!(view).span).toBeDefined();
      });
    }
    for (const edge of ['top', 'bottom'] as const) {
      it(`${agent} refuses a partly painted ${edge} rule`, () => {
        const { view, module } = frame(agent, [], edge);
        expect(module.nudge!.inputProof!(view).reason).toBe('ink');
        expect(nudgeVerdict(module, view).ready).toBe(false);
      });
    }
    it(`${agent} holds a stale painted caret when the terminal cursor is on the footer`, () => {
      const { view, module } = frame(agent, [], undefined, true);
      expect(module.nudge!.inputProof!(view).reason).toBe('cursor');
    });
    it(`${agent} accepts a painted caret when the terminal cursor is hidden`, () => {
      const { view, module } = frame(agent, [], undefined, true);
      view.cursorHidden = true;
      expect(module.nudge!.inputProof!(view).span).toBeDefined();
    });
  }

  it('treats a later framed selection as superseding a Muse approval', () => {
    const rows = [voice, 'Would you like to allow this tool action?', '  Tool action: run a sample command',
      '⟩ 1. Yes, proceed (y)', '  2. No, and tell Muse Code what to do differently (esc)',
      'Change approval defaults in /permissions', rule, ...modal];
    expect(detectPrompt(rows.join('\n'), 'muse')).toBeNull();
  });

  it('holds a stale painted caret at the end of a synthetic owned Claude mail draft', () => {
    const { view } = frame('claude');
    const text = '❯\u00a0owned';
    view.rows[1] = text;
    view.styled[1] = { text, spans: [{ from: 0, to: text.length,
      fg: null, bg: null, bold: false, dim: false, italic: false, inverse: false }] };
    view.untrimmedRow = y => y === 1 ? { text: text + ' ', spans: [view.styled[1]!.spans[0]!,
      { from: text.length, to: text.length + 1, fg: null, bg: null,
        bold: false, dim: false, italic: false, inverse: true }] } : view.styled[y];
    view.cursor = { x: 0, y: 3 };
    expect(claude.nudge!.readiness({ ...view, expectedDraft: 'owned', mailbox: true,
      requireDraftEnd: true, mailBodyUncontested: true })).not.toBe('ready');
    expect(claude.nudge!.readiness({ ...view, cursorHidden: true, expectedDraft: 'owned',
      mailbox: true, requireDraftEnd: true, mailBodyUncontested: true })).toBe('ready');
  });
});
