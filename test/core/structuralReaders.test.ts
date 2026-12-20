import { describe, expect, it } from 'vitest';
import { claude } from '../../src/agents/claude/index.js';
import { agy } from '../../src/agents/agy/index.js';
import { codex } from '../../src/agents/codex/index.js';
import { grok } from '../../src/agents/grok/index.js';
import { hermes } from '../../src/agents/hermes/index.js';
import { qoder } from '../../src/agents/qoder/index.js';
import type { NudgeView } from '../../src/agents/types.js';
import { detectPrompt } from '../../src/core/promptDetector.js';

const rule = '─'.repeat(80);
const inked = (rows: string[], ruleRows: string[], colour: string): NudgeView => ({
  rows,
  styled: rows.map(text => ({ text, spans: ruleRows.includes(text)
    ? [{ from: 0, to: text.length, fg: colour, bg: null, bold: false,
      dim: colour === '#676c74', italic: false, inverse: false }] : [] })),
});

describe('Claude Code monitor footer', () => {
  const draft = 'A scheduled message is waiting.';
  const custom = '  Model · custom status';
  it('reads the same idle frame with a known activity item', () => {
    const view = inked([rule, '❯\u00a0', rule, '  ⏵⏵ auto mode on · 1 shell · ↓ to manage'], [rule], '#888888');
    expect(claude.nudge!.readiness({ ...view, cursor: { x: 2, y: 1 } })).toBe('ready');
  });
  for (const count of [1, 2]) {
    for (const status of [false, true]) {
      const suffix = status ? ' with a custom status row' : '';
      const footer = `  ⏵⏵ auto mode on · ${count} monitor${count === 1 ? '' : 's'} · ↓ to manage`;
      const below = status ? [custom, footer] : [footer];

      // Issue #546: a monitor count is neutral to a framed idle composer.
      it.fails(`reads an idle composer with ${count} monitor${count === 1 ? '' : 's'}${suffix}`, () => {
        const view = inked([rule, '❯\u00a0', rule, ...below], [rule], '#888888');
        expect(claude.nudge!.readiness({ ...view, cursor: { x: 2, y: 1 } })).toBe('ready');
      });

      // Issue #546: a monitor count is neutral to a framed busy composer.
      it.fails(`queues under ${count} monitor${count === 1 ? '' : 's'}${suffix}`, () => {
        const view = inked(['❯ earlier request', '✻ Thinking… (12s · ↓ 300 tokens)',
          rule, '❯\u00a0', rule, ...below], [rule], '#888888');
        expect(claude.nudge!.readiness({ ...view, cursor: { x: 2, y: 3 }, whenBusy: 'queue' })).toBe('queue');
      });

      // Issue #546: the exact mailbox draft stays owned under a monitor footer.
      it.fails(`confirms a mail draft with ${count} monitor${count === 1 ? '' : 's'}${suffix}`, () => {
        const prompt = `❯\u00a0${draft}`;
        const view = inked([rule, prompt, rule, ...below], [rule], '#888888');
        expect(claude.nudge!.readiness({ ...view, cursor: { x: prompt.length, y: 1 },
          expectedDraft: draft, mailbox: true, requireDraftEnd: true })).toBe('ready');
      });
    }
  }
});

describe('Muse approval with a background task', () => {
  const menu = ['── Voice input (Alt+V to start) ─────────────────────────────────────',
    'Would you like to allow this tool action?', '  Tool action: run a sample command',
    '⟩ 1. Yes, proceed (y)', '  2. No, and tell Muse Code what to do differently (esc)',
    'Change approval defaults in /permissions', rule];
  const task = ['main · ↓ to select', '└ ◆ Example task  running  12s'];
  const status = '  example-model · high · C:/work/project · Launch overrides';

  it('reports the same approval without task rows', () => {
    expect(detectPrompt([...menu, status].join('\n'), 'muse')?.selectedOption).toBe(0);
  });

  // Issue #545: task rows do not make a marked approval historical.
  it.fails('reports approval when task rows precede the status line', () => {
    expect(detectPrompt([...menu, ...task, status].join('\n'), 'muse')?.selectedOption).toBe(0);
  });

  // Issue #545: task rows do not make a marked approval historical.
  it.fails('reports approval when task rows follow the status line', () => {
    expect(detectPrompt([...menu, status, ...task].join('\n'), 'muse')?.selectedOption).toBe(0);
  });
});

describe('Other footer readers', () => {
  const hermesFooter = ` ☤ sample · ctx -- · [${'░'.repeat(10)}] -- · 1s · ⏲ 1s · ready  / commands · @ files · ! shell`;
  const hermesScreen = (footer: string) => ['─'.repeat(60),
    '❯ Set a reminder or schedule a recurring task', '─'.repeat(60), footer].join('\n');

  it('reads the base Hermes initial frame', () => {
    expect(hermes.readiness!.readyScreen!(hermesScreen(hermesFooter))).toBe(true);
  });

  // Issue #546: a new footer item does not erase a Hermes input frame.
  it.fails('reads a Hermes initial frame with an extra footer item', () => {
    expect(hermes.readiness!.readyScreen!(hermesScreen(`${hermesFooter} · 1 monitor`))).toBe(true);
  });

  const qoderRows = [' ⠇ Working (esc to cancel, 3s)', rule,
    ' Auto Shift+Tab to Accept Edits', rule,
    ' >   Type your message or @path/to/file', rule,
    ' Sample Model · default ctx ░░░░ 10% · review'];
  const qoderView = (rows: string[]): NudgeView => ({ rows, cursor: { x: 3, y: 4 }, whenBusy: 'queue',
    styled: rows.map((text, i) => ({ text, spans: i === 4
      ? [{ from: 0, to: 3, fg: null, bg: null, bold: false, dim: false, italic: false, inverse: false },
        { from: 3, to: 4, fg: '#95958f', bg: '#95958f', bold: false, dim: false, italic: false, inverse: false },
        { from: 4, to: text.length, fg: '#95958f', bg: null, bold: false, dim: false, italic: false, inverse: false }]
      : [1, 3, 5].includes(i) ? [{ from: 0, to: text.length, fg: '#959490', bg: null,
        bold: false, dim: false, italic: false, inverse: false }] : [] })),
  });

  it('reads the base Qoder busy frame', () => {
    expect(qoder.nudge!.readiness(qoderView(qoderRows))).toBe('queue');
  });

  // Issue #546: a new status row does not close a focused Qoder input.
  it.fails('queues in Qoder with an extra status row', () => {
    expect(qoder.nudge!.readiness(qoderView([...qoderRows, '  1 monitor']))).toBe('queue');
  });

  it('reads the base Antigravity, Codex and Grok frames', () => {
    expect(agy.nudge!.readiness({ rows: [rule, '>', rule, '? for shortcuts'] })).toBe('ready');
    const codexRows = ['  >_ OpenAI Codex (v1.0.0)', '  /review - review any changes and find issues',
      '› ', '', '  GPT-6 xhigh · Context 100% left · weekly 100% left'];
    expect(codex.nudge!.readiness({ rows: codexRows, cursor: { x: 2, y: 2 } })).toBe('ready');
    const label = ' Grok sample · review ─┘';
    const grokRows = ['     A sample answer.', '', '     Worked for 2s', '',
      `  ┌${'─'.repeat(76)}┐`, `  │ > ${' '.repeat(73)}│`,
      `  └${'─'.repeat(77 - label.length)}${label}`,
      '  Grok 4.7 xhigh █░░░░░░░░░ 12%', '  Shift+Tab:mode  │  Ctrl+x:shortcuts'];
    expect(grok.nudge!.readiness({ rows: grokRows, cursor: { x: 6, y: 5 } })).toBe('ready');
  });

  const question = ['  ┃', '  ┃  Which route should the sample take?', '  ┃',
    '  ┃  1. North', '  ┃  2. South', '  ┃  3. Type your own answer',
    '  ┃', '  ┃  ↑↓ select  enter submit  esc dismiss'];
  for (const agent of ['opencode', 'mimo']) {
    it(`reports a ${agent} question with its normal controls`, () => {
      expect(detectPrompt(question.join('\n'), agent)?.options).toEqual([
        'North', 'South', 'Type your own answer']);
    });

    // Issue #545: a new status row cannot make a framed question historical.
    it.fails(`reports a ${agent} question with an extra status row`, () => {
      expect(detectPrompt([...question, '  1 monitor'].join('\n'), agent)?.options).toEqual([
        'North', 'South', 'Type your own answer']);
    });
  }

  // Issue #546: a new footer item does not erase an Antigravity composer.
  it.fails('reads an Antigravity composer above an extra status row', () => {
    expect(agy.nudge!.readiness({ rows: [rule, '>', rule, '? for shortcuts',
      '  1 monitor'] })).toBe('ready');
  });

  // Issue #546: a new footer item does not erase a focused Codex composer.
  it.fails('reads a Codex composer with a new model status item', () => {
    const rows = ['  >_ OpenAI Codex (v1.0.0)', '  /review - review any changes and find issues',
      '› ', '', '  GPT-6 xhigh · Context 100% left · weekly 100% left', '  1 monitor'];
    expect(codex.nudge!.readiness({ rows, cursor: { x: 2, y: 2 } })).toBe('ready');
  });

  // Issue #546: an additional status item is neutral to a Grok frame.
  it.fails('reads a Grok composer with a new status item', () => {
    const width = 80;
    const label = ' Grok sample · review ─┘';
    const rows = ['     A sample answer.', '', '     Worked for 2s', '',
      `  ┌${'─'.repeat(width - 4)}┐`, `  │ > ${' '.repeat(width - 7)}│`,
      `  └${'─'.repeat(width - 3 - label.length)}${label}`,
      '  Grok 4.7 xhigh █░░░░░░░░░ 12% · 1 monitor',
      '  Shift+Tab:mode  │  Ctrl+x:shortcuts'];
    expect(grok.nudge!.readiness({ rows, cursor: { x: 6, y: 5 } })).toBe('ready');
  });
});
