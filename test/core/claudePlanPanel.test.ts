import { describe, expect, it } from 'vitest';
import { claude } from '../../src/agents/claude/index.js';
import { nudgeVerdict, NUDGE_QUIET_MS } from '../../src/core/nudge.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { compileSignatures, hideReasoning, latestResult } from '../../src/core/reasoning.js';
import { BUILT_IN_SIGNATURES } from '../../src/agents/index.js';
import { claudePanel, claudeLivePanel } from '../fixtures/claudePlanPanel.js';
import { claudePanel as readClaudePanel } from '../../src/agents/claude/panel.js';

const signature = compileSignatures(BUILT_IN_SIGNATURES, 'built-in').signatures.find(s => s.name === 'claude')!;

describe('Claude Code 2.1.353 panel geometry', () => {
  for (const cols of [90, 120, 220] as const) {
    it(`detects a waiting plan and reads the answer at ${cols} columns`, () => {
      const fixture = claudeLivePanel(cols);
      expect(readClaudePanel(fixture.rows)?.plan).toBe(true);
      expect(detectPrompt(fixture.screen, 'claude')).toMatchObject({
        question: 'Plan awaiting approval', signature: 'claude-plan-panel', notice: { kind: 'permission' },
      });
      expect(latestResult(fixture.styled, signature)).toMatchObject({ found: true,
        answer: ['● The garden note plan is ready for review.', '  It has three simple steps.'] });
      expect(nudgeVerdict(claude, { ...fixture.view, viewportRows: cols === 220 ? 40 : 34,
        unchangedMs: NUDGE_QUIET_MS + 1 }))
        .toEqual({ ready: false, reason: 'plan-panel-open' });
    });
    it(`holds a focused plan at ${cols} columns`, () => {
      const fixture = claudeLivePanel(cols, 'focused');
      expect(claude.nudge!.inputProof!(fixture.view).span).toBeUndefined();
      expect(latestResult(fixture.styled, signature)).toMatchObject({ found: true,
        answer: ['● The garden note plan is ready for review.', '  It has three simple steps.'] });
      expect(nudgeVerdict(claude, { ...fixture.view, viewportRows: cols === 220 ? 40 : 34,
        unchangedMs: NUDGE_QUIET_MS + 1 }))
        .toEqual({ ready: false, reason: 'plan-panel-open' });
    });
    it(`reads the answer after closure and ignores the plan footer at ${cols} columns`, () => {
      const fixture = claudeLivePanel(cols, 'closed');
      expect(detectPrompt(fixture.screen, 'claude')).toBeNull();
      expect(latestResult(fixture.styled, signature)).toMatchObject({ found: true,
        answer: ['● The garden note plan is ready for review.', '  It has three simple steps.'] });
    });
    it(`treats a dim suggestion as an empty input at ${cols} columns`, () => {
      const fixture = claudeLivePanel(cols, 'suggestion');
      expect(latestResult(fixture.styled, signature)).toMatchObject({ found: true });
      expect(claude.nudge!.readiness(fixture.view)).toBe('ready');
    });
  }
});

describe('synthetic Claude Code plan panel', () => {
  it('keeps the file panel out of the answer and prompt with an extra answer colour', () => {
    const reading = structuredClone(claude.reading);
    reading.answer.start.lead!.fg!.push('#ccd3db');
    const configured = compileSignatures([reading]).signatures[0]!;
    const { styled } = claudePanel(120, 'file');
    styled[1]!.spans[0]!.fg = '#ccd3db';
    expect(latestResult(styled, configured, 24)).toMatchObject({
      found: true, prompt: '❯ make a plan', answer: ['● The answer is ready.', '  Answer continues.'],
      trailer: ['✻ Worked for 2s'],
    });
    expect(hideReasoning(styled, configured)?.lines.slice(0, 4)).toEqual([
      '❯ make a plan', '● The answer is ready.', '  Answer continues.', '✻ Worked for 2s',
    ]);
  });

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
        unchangedMs: NUDGE_QUIET_MS + 1 })).toEqual({ ready: false, reason: 'side-panel-open' });
    });

    it(`masks a synthetic file viewer at ${cols} columns`, () => {
      const fixture = claudePanel(cols, 'file');
      expect(detectPrompt(fixture.screen, 'claude')).toBeNull();
      expect(nudgeVerdict(claude, { ...fixture.view, viewportRows: 24, unchangedMs: NUDGE_QUIET_MS + 1 }))
        .toEqual({ ready: false, reason: 'side-panel-open' });
      expect(latestResult(fixture.styled, signature)).toMatchObject({ found: true,
        answer: ['● The answer is ready.', '  Answer continues.'] });
    });

    it(`recognises a framed synthetic plan without its optional keyboard hint at ${cols} columns`, () => {
      const fixture = claudePanel(cols, 'plan', 'idle', 'Person draft', false);
      expect(detectPrompt(fixture.screen, 'claude')?.question).toBe('Plan awaiting approval');
    });
  }

  it.each([
    { kind: 'plan', hint: false, choices: false },
    { kind: 'hint-plan', hint: true, choices: false },
    { kind: 'choice-plan', hint: false, choices: true },
  ] as const)('recognises synthetic $kind evidence without requiring all plan signals', ({ kind, hint, choices }) => {
      const fixture = claudePanel(120, kind, 'idle', 'Person draft', hint, false, 6, choices);
      expect(detectPrompt(fixture.screen, 'claude')?.question).toBe('Plan awaiting approval');
      expect(nudgeVerdict(claude, { ...fixture.view, viewportRows: 24, unchangedMs: NUDGE_QUIET_MS + 1 }))
        .toEqual({ ready: false, reason: 'plan-panel-open' });
    });

  it('holds a synthetic unknown side panel without reporting WAITING', () => {
    const fixture = claudePanel(120, 'unknown');
    expect(detectPrompt(fixture.screen, 'claude')).toBeNull();
    expect(nudgeVerdict(claude, { ...fixture.view, viewportRows: 24, unchangedMs: NUDGE_QUIET_MS + 1 }))
      .toEqual({ ready: false, reason: 'side-panel-open' });
    expect(latestResult(fixture.styled, signature)).toMatchObject({ found: true,
      answer: ['● The answer is ready.', '  Answer continues.'] });
  });

  it('holds a synthetic Preview panel with only the shared comment control without WAITING', () => {
    const fixture = claudePanel(120, 'preview', 'idle', 'Person draft', true, false, 6, false);
    expect(readClaudePanel(fixture.rows)).toMatchObject({ plan: false });
    expect(detectPrompt(fixture.screen, 'claude')).toBeNull();
    expect(nudgeVerdict(claude, { ...fixture.view, viewportRows: 24, unchangedMs: NUDGE_QUIET_MS + 1 }))
      .toEqual({ ready: false, reason: 'side-panel-open' });
  });

  it('recognises and masks a synthetic upper plan over a valid titled Claude editor', () => {
    const fixture = claudePanel(90, 'plan', 'idle', 'Person draft', true, false, 6, false, true);
    expect(claude.nudge!.inputProof!(fixture.view).span?.marker.row).toBe(fixture.markerRow);
    expect(readClaudePanel(fixture.rows)).toMatchObject({ plan: true, left: 0 });
    expect(detectPrompt(fixture.screen, 'claude')).toMatchObject({
      question: 'Plan awaiting approval', signature: 'claude-plan-panel', notice: { kind: 'permission' },
    });
    expect(nudgeVerdict(claude, { ...fixture.view, viewportRows: 24, unchangedMs: NUDGE_QUIET_MS + 1 }))
      .toEqual({ ready: false, reason: 'plan-panel-open' });
    expect(latestResult(fixture.styled, signature)).toMatchObject({ found: true,
      answer: ['● The answer is ready.', '  Answer continues.'] });
    expect(hideReasoning(fixture.styled, signature)?.lines.join(' ')).not.toMatch(/Plan awaiting|comment|proceed/u);
  });

  it('keeps the synthetic side panel visible while the editor lower rule repaints', () => {
    const fixture = claudePanel(120, 'unknown');
    const rows = [...fixture.rows];
    rows[fixture.markerRow + 1] = '';
    expect(nudgeVerdict(claude, { ...fixture.view, rows, styled: undefined, viewportRows: 24,
      unchangedMs: NUDGE_QUIET_MS + 1 })).toEqual({ ready: false, reason: 'side-panel-open' });
  });

  it('does not mask a synthetic full-width dialog that replaced the editor', () => {
    const rule = '─'.repeat(88);
    const rows = [`┌${rule}┐`, `│ ${'Do you want to proceed?'.padEnd(86)} │`,
      `│ ${'❯ 1. Yes    2. No'.padEnd(86)} │`, `└${rule}┘`];
    expect(readClaudePanel(rows)).toBeNull();
  });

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
      unchangedMs: NUDGE_QUIET_MS + 1 })).toEqual({ ready: false, reason: 'side-panel-open' });
  });
});
