import { describe, expect, it } from 'vitest';
import { claude } from '../../src/agents/claude/index.js';
import { nudgeVerdict, NUDGE_QUIET_MS } from '../../src/core/nudge.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { compileSignatures, hideReasoning, latestResult } from '../../src/core/reasoning.js';
import { BUILT_IN_SIGNATURES } from '../../src/agents/index.js';
import { claudePanel } from '../fixtures/claudePlanPanel.js';

const signature = compileSignatures(BUILT_IN_SIGNATURES, 'built-in').signatures.find(s => s.name === 'claude')!;

describe('synthetic Claude Code plan panel', () => {
  it('keeps one approval episode signature when the panel changes width', () => {
    const signatures = ([120, 220, 90] as const).map(cols =>
      detectPrompt(claudePanel(cols).screen, 'claude')?.signature);
    expect(new Set(signatures)).toEqual(new Set(['claude-plan-panel']));
  });

  for (const cols of [120, 220, 90] as const) {
    for (const state of ['idle', 'draft', 'busy'] as const) {
      it(`keeps the ${cols}-column ${state} input frame separate from the plan`, () => {
        const fixture = claudePanel(cols, 'plan', state);
        expect(claude.nudge!.inputProof!(fixture.view).span?.marker.row).toBe(fixture.markerRow);
        const prompt = detectPrompt(fixture.screen, 'claude');
        expect(prompt?.question).toBe('Plan awaiting approval');
        expect(prompt?.notice?.kind).toBe('permission');
        expect(nudgeVerdict(claude, { ...fixture.view, viewportRows: 24,
          unchangedMs: NUDGE_QUIET_MS + 1 })).toEqual({ ready: false, reason: 'plan-panel-open' });
      });
    }

    it(`returns only the answer at ${cols} columns`, () => {
      const fixture = claudePanel(cols);
      const result = latestResult(fixture.styled, signature);
      expect(result).toMatchObject({ found: true, answer: ['● The answer is ready.', '  Answer continues.'] });
      if (result.found) expect(result.answer.join(' ')).not.toMatch(/Plan|comment|proceed/u);
      expect(hideReasoning(fixture.styled, signature)?.lines.join(' ')).not.toMatch(/Plan awaiting|comment|proceed/u);
    });

    it(`masks a synthetic diff panel at ${cols} columns without reporting a prompt`, () => {
      const fixture = claudePanel(cols, 'diff');
      expect(detectPrompt(fixture.screen, 'claude')).toBeNull();
      const result = latestResult(fixture.styled, signature);
      expect(result).toMatchObject({ found: true, answer: ['● The answer is ready.', '  Answer continues.'] });
      expect(nudgeVerdict(claude, { ...fixture.view, viewportRows: 24,
        unchangedMs: NUDGE_QUIET_MS + 1 })).toEqual({ ready: true });
    });

    it(`masks a synthetic file viewer at ${cols} columns`, () => {
      const fixture = claudePanel(cols, 'file');
      expect(detectPrompt(fixture.screen, 'claude')).toBeNull();
      expect(nudgeVerdict(claude, { ...fixture.view, viewportRows: 24, unchangedMs: NUDGE_QUIET_MS + 1 }))
        .toEqual({ ready: true });
      expect(latestResult(fixture.styled, signature)).toMatchObject({ found: true,
        answer: ['● The answer is ready.', '  Answer continues.'] });
    });

    it(`recognises a framed synthetic plan without its optional keyboard hint at ${cols} columns`, () => {
      const fixture = claudePanel(cols, 'plan', 'idle', 'Person draft', false);
      expect(detectPrompt(fixture.screen, 'claude')?.question).toBe('Plan awaiting approval');
    });
  }

  for (const cols of [120, 90] as const) {
    it(`detects a synthetic 33-row plan panel in a ${cols} x 37 viewport`, () => {
      const fixture = claudePanel(cols, 'plan', 'idle', 'Person draft', true, false, 33);
      expect(fixture.rows).toHaveLength(37);
      expect(detectPrompt(fixture.screen, 'claude')?.question).toBe('Plan awaiting approval');
      expect(nudgeVerdict(claude, { ...fixture.view, viewportRows: 37, unchangedMs: NUDGE_QUIET_MS + 1 }))
        .toEqual({ ready: false, reason: 'plan-panel-open' });
    });
  }

  it('does not treat a synthetic right-panel spinner as transcript activity', () => {
    const fixture = claudePanel(120, 'diff', 'idle', 'Person draft', true, true);
    expect(latestResult(fixture.styled, signature)).toMatchObject({ found: true,
      answer: ['● The answer is ready.', '  Answer continues.'] });
    expect(nudgeVerdict(claude, { ...fixture.view, viewportRows: 24,
      unchangedMs: NUDGE_QUIET_MS + 1 })).toEqual({ ready: true });
  });
});
