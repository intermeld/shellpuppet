import { describe, expect, it } from 'vitest';
import { grok } from '../../src/agents/grok/index.js';
import type { NudgeView } from '../../src/agents/types.js';
import { NUDGE_QUIET_MS, nudgeVerdict } from '../../src/core/nudge.js';

/** Synthetic square composer with the channel sharing the last footer row. */
function view(cols: 80 | 112, phase: 'welcome' | 'after-turn', draft = '', busy = false): NudgeView {
  const label = ' Grok sample · review ─┘';
  const top = `  ┌${'─'.repeat(cols - 4)}┐`;
  const composer = `  │ > ${draft}`.padEnd(cols - 1) + '│';
  const bottom = `  └${'─'.repeat(cols - 3 - label.length)}${label}`;
  const keys = phase === 'welcome' ? '' : '  Shift+Tab:mode  │  Ctrl+;:queue  │  Ctrl+x:shortcuts';
  const channel = phase === 'welcome' && cols === 80 ? 'Grok Build  3.2.1 [unified]' : '[unified]';
  const footer = `${keys}${' '.repeat(cols - keys.length - channel.length)}${channel}`;
  const before = phase === 'welcome' ? ['   Tip: Try a sample command', ''] :
    ['     A sample answer.', '', '     Worked for 2s', ''];
  return { rows: [...before, ...(busy ? ['   / Thinking… 3s'] : []), top, composer, bottom, '', footer],
    viewportCols: cols, viewportRows: 50 };
}

function verdict(screen: NudgeView) {
  return nudgeVerdict(grok, { ...screen, viewportRows: 50, unchangedMs: NUDGE_QUIET_MS });
}

describe('Grok unified-channel footer', () => {
  for (const cols of [80, 112] as const) {
    for (const phase of ['welcome', 'after-turn'] as const) {
      it(`accepts an empty ${phase} composer at ${cols} columns`, () => {
        const screen = view(cols, phase);
        expect(grok.nudge!.readiness(screen)).toBe('ready');
        expect(verdict(screen)).toEqual({ ready: true });
      });

      it(`holds a running turn and a person's draft at ${cols} columns after ${phase}`, () => {
        const busy = view(cols, phase, '', true);
        expect(verdict(busy)).toEqual({ ready: false, reason: 'busy' });
        const draft = view(cols, phase, 'a draft the person owns');
        expect(verdict(draft)).toEqual({ ready: false, reason: 'draft' });
      });
    }
  }

  it('accepts only the exact daemon draft for submission', () => {
    const line = '[ShellPuppet] Message m1 from sender is waiting.';
    const screen = view(112, 'after-turn', line);
    expect(grok.nudge!.readiness({ ...screen, expectedDraft: line })).toBe('ready');
    expect(grok.nudge!.readiness({ ...screen, expectedDraft: 'another line' })).toBe('draft');
  });

  it('holds a prompt and an unknown footer', () => {
    const screen = view(80, 'after-turn');
    const prompt = { ...screen, rows: ['  │  > Allow a sample command?',
      '  │  1 (•) Yes', '  │  2 (○) No'] };
    expect(verdict(prompt)).toEqual({ ready: false, reason: 'prompt' });
    const unknown = { ...screen, rows: [...screen.rows.slice(0, -1),
      '  Unrecognised choice'.padEnd(71) + '[unified]'] };
    expect(verdict(unknown)).toEqual({ ready: false, reason: 'unknown' });
  });
});
