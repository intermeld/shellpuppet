import { describe, expect, it } from 'vitest';
import { claude } from '../../src/agents/claude/index.js';
import { muse } from '../../src/agents/muse/index.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { nudgeVerdict, NUDGE_QUIET_MS, type NudgeObservation } from '../../src/core/nudge.js';

const rule = '─'.repeat(80);
const voice = '── Voice input (Alt+V to start) ' + '─'.repeat(80 - '── Voice input (Alt+V to start) '.length);

/** Synthetic copies of the geometry measured on live screens, not private captures. */
function view(rows: string[], cursor: { x: number; y: number }, hidden = false): NudgeObservation {
  const museScreen = rows.includes(voice);
  return { rows, cursor, cursorHidden: hidden, viewportRows: 24, viewportCols: 80,
    unchangedMs: NUDGE_QUIET_MS + 1,
    styled: rows.map(text => ({ text, spans: text === rule || text === voice
      ? [{ from: 0, to: text.length, fg: museScreen ? '#676c74' : '#888888', bg: null,
        bold: false, dim: museScreen, italic: false, inverse: false }] : [] })) };
}

describe('synthetic copies of live Claude and Muse shapes', () => {
  it('Claude idle keeps a complete focused frame at cursor x = 2', () => {
    const screen = view([rule, '❯\u00a0', rule, '  ⏵⏵ auto mode on'], { x: 2, y: 1 });
    expect(claude.nudge!.inputProof!(screen).span).toBeDefined();
    expect(nudgeVerdict(claude, screen)).toEqual({ ready: true });
  });

  it('Claude slash suggestions above its frame leave a draft at cursor x = 3', () => {
    const screen = view(['> /model  choose model', '  /mcp  list servers',
      rule, '❯\u00a0/', rule], { x: 3, y: 3 });
    expect(claude.nudge!.inputProof!(screen).span).toBeDefined();
    expect(nudgeVerdict(claude, screen)).toEqual({ ready: false, reason: 'draft' });
  });

  it('Claude model chooser replaces the frame and hides the cursor', () => {
    const screen = view(['Choose a model', '  Opus', '❯ Sonnet'], { x: 0, y: 2 }, true);
    expect(claude.nudge!.inputProof!(screen).span).toBeUndefined();
    expect(nudgeVerdict(claude, screen).ready).toBe(false);
  });

  it('Claude permission prompt replaces the frame and hides the cursor', () => {
    const screen = view(['Do you want to proceed?', '❯ 1. Yes', '  2. No'], { x: 0, y: 1 }, true);
    expect(claude.nudge!.inputProof!(screen).span).toBeUndefined();
    expect(nudgeVerdict(claude, screen).ready).toBe(false);
  });

  it('Muse idle keeps a complete focused Voice frame at cursor x = 2', () => {
    const screen = view([voice, '❯ ', rule], { x: 2, y: 1 });
    expect(muse.nudge!.inputProof!(screen).span).toBeDefined();
    expect(nudgeVerdict(muse, screen)).toEqual({ ready: true });
  });

  it('Muse slash suggestions inside the Voice frame leave a draft at cursor x = 3', () => {
    const screen = view([voice, '❯ /', '  /help', '  /resume', rule], { x: 3, y: 1 });
    expect(muse.nudge!.inputProof!(screen).span).toBeDefined();
    expect(nudgeVerdict(muse, screen).ready).toBe(false);
  });

  it('Muse approval replaces the editor marker inside the Voice frame', () => {
    const rows = [voice, 'Would you like to allow this tool action?',
      '  Tool action: run a sample command', '⟩ 1. Yes, proceed (y)',
      '  2. No, and tell Muse Code what to do differently (esc)',
      'Change approval defaults in /permissions', rule];
    const screen = view(rows, { x: 0, y: 3 }, true);
    expect(muse.nudge!.inputProof!(screen).span).toBeUndefined();
    expect(detectPrompt(rows.join('\n'), 'muse')?.selectedOption).toBe(0);
    expect(nudgeVerdict(muse, screen).ready).toBe(false);
  });
});

describe('synthetic screens without a live basis', () => {
  for (const agent of [claude, muse] as const) {
    it(`${agent.name} keeps a status marker and a second status row neutral`, () => {
      const top = agent.name === 'claude' ? rule : voice;
      const screen = view([top, '❯ ', rule, '❯ status output', '  More status'], { x: 2, y: 1 });
      expect(agent.nudge!.inputProof!(screen).span).toBeDefined();
    });

    it(`${agent.name} keeps a selected-last looking row neutral with focus in the editor`, () => {
      const top = agent.name === 'claude' ? rule : voice;
      const screen = view([top, '❯ ', rule, '  Yes', '❯ No'], { x: 2, y: 1 });
      expect(agent.nudge!.inputProof!(screen).span).toBeDefined();
    });
  }
});
