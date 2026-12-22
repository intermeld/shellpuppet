import { describe, expect, it } from 'vitest';
import { claude } from '../../src/agents/claude/index.js';
import { muse } from '../../src/agents/muse/index.js';
import { agy } from '../../src/agents/agy/index.js';
import { codex } from '../../src/agents/codex/index.js';
import { grok } from '../../src/agents/grok/index.js';
import { hermes } from '../../src/agents/hermes/index.js';
import { qoder } from '../../src/agents/qoder/index.js';
import type { NudgeView } from '../../src/agents/types.js';
import { menuIsHistorical } from '../../src/agents/structuralInput.js';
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
      it(`reads an idle composer with ${count} monitor${count === 1 ? '' : 's'}${suffix}`, () => {
        const view = inked([rule, '❯\u00a0', rule, ...below], [rule], '#888888');
        expect(claude.nudge!.readiness({ ...view, cursor: { x: 2, y: 1 } })).toBe('ready');
      });

      // Issue #546: a monitor count is neutral to a framed busy composer.
      it(`queues under ${count} monitor${count === 1 ? '' : 's'}${suffix}`, () => {
        const view = inked(['❯ earlier request', '✻ Thinking… (12s · ↓ 300 tokens)',
          rule, '❯\u00a0', rule, ...below], [rule], '#888888');
        expect(claude.nudge!.readiness({ ...view, cursor: { x: 2, y: 3 }, whenBusy: 'queue' })).toBe('queue');
      });

      // Issue #546: the exact mailbox draft stays owned under a monitor footer.
      it(`confirms a mail draft with ${count} monitor${count === 1 ? '' : 's'}${suffix}`, () => {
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
  it('reports approval when task rows precede the status line', () => {
    expect(detectPrompt([...menu, ...task, status].join('\n'), 'muse')?.selectedOption).toBe(0);
  });

  // Issue #545: task rows do not make a marked approval historical.
  it('reports approval when task rows follow the status line', () => {
    expect(detectPrompt([...menu, status, ...task].join('\n'), 'muse')?.selectedOption).toBe(0);
  });

  it('ends the menu after a newer transcript turn or input box', () => {
    expect(detectPrompt([...menu, status, '◆ Answered the question.'].join('\n'), 'muse')).toBeNull();
    expect(detectPrompt([...menu, status, menu[0]!.padEnd(rule.length, '─'), '❯', rule].join('\n'), 'muse')).toBeNull();
  });

  it('blocks a later dialog without calling the menu historical', () => {
    const after = menu.length - 3;
    const dialog = ['╭── Application access ──╮', '│ Choose an action       │'];
    expect(menuIsHistorical([...menu, status, ...dialog], after)).toBe(false);
    expect(detectPrompt([...menu, status, ...dialog].join('\n'), 'muse')).toBeNull();
    expect(menuIsHistorical([...menu, status, ...dialog, '◆ Later answer.'], after)).toBe(true);
  });
});

describe('owned input spans', () => {
  const voice = '── Voice input (Alt+V to start) ';
  const museTop = voice + '─'.repeat(rule.length - voice.length);
  const claudeView = (above: string[] = [], below: string[] = []): NudgeView => {
    const view = inked([...above, rule, '❯\u00a0', rule, ...below], [rule], '#888888');
    return { ...view, cursor: { x: 2, y: above.length + 1 } };
  };
  const museView = (above: string[] = [], below: string[] = []): NudgeView => {
    const view = inked([...above, museTop, '❯', rule, ...below], [museTop, rule], '#676c74');
    return { ...view, cursor: { x: 2, y: above.length + 1 } };
  };

  it('keeps unknown rows above and below either focused frame neutral', () => {
    expect(claude.nudge!.readiness(claudeView(['opaque header'], ['  2 monitors', 'opaque status']))).toBe('ready');
    expect(muse.nudge!.readiness(museView(['opaque header'], ['  2 monitors', 'opaque status']))).toBe('ready');
  });

  it('names missing and moved cursor proof', () => {
    const claudeFrame = claudeView();
    expect(claude.nudge!.inputProof!({ ...claudeFrame, cursor: undefined }).reason).toBe('cursor');
    expect(claude.nudge!.readiness({ ...claudeFrame, cursor: { x: 2, y: 2 } })).toBe('unknown');
    const museFrame = museView();
    expect(muse.nudge!.inputProof!({ ...museFrame, cursor: undefined }).reason).toBe('cursor');
    expect(muse.nudge!.readiness({ ...museFrame, cursor: { x: 1, y: 2 } })).toBe('unknown');
  });

  it('accepts a painted Muse caret only when the terminal cursor is hidden', () => {
    const frame = museView();
    const rows = [...frame.rows];
    rows[1] = '❯  ';
    const styled = frame.styled!.map((line, i) => i === 1 ? { ...line, text: '❯  ',
      spans: [{ from: 2, to: 3, fg: null, bg: null, bold: false, dim: false,
        italic: false, inverse: true }] } : line);
    expect(muse.nudge!.inputProof!({ ...frame, rows, styled, cursor: { x: 0, y: 3 } }).reason)
      .toBe('cursor');
    expect(muse.nudge!.inputProof!({ ...frame, rows, styled, cursor: { x: 0, y: 3 },
      cursorHidden: true }).span?.cursor).toEqual({ x: 2, y: 1 });
  });

  it('uses the framed marker when the transcript contains another marker', () => {
    expect(claude.nudge!.readiness(claudeView(['❯ quoted list', '● Earlier answer.']))).toBe('ready');
    expect(muse.nudge!.readiness(museView(['❯ quoted list', '◆ Earlier answer.']))).toBe('ready');
  });

  it('keeps an unframed synthetic dialog below a focused editor neutral', () => {
    const dialog = ['Application requests access to files', '  > Permit this action', '    Cancel'];
    expect(claude.nudge!.inputProof!(claudeView([], dialog)).span).toBeDefined();
    expect(muse.nudge!.inputProof!(museView([], dialog)).span).toBeDefined();
  });

  it('blocks a side panel that takes focus from either input box', () => {
    const panel = ['┌────────────────┐', '│ Side panel     │', '└────────────────┘'];
    const claudeFrame = claudeView([], panel);
    const museFrame = museView([], panel);
    expect(claude.nudge!.inputProof!({ ...claudeFrame, cursor: { x: 4, y: 4 } }).reason).toBe('competing-widget');
    expect(muse.nudge!.inputProof!({ ...museFrame, cursor: { x: 4, y: 4 } }).reason).toBe('competing-widget');
  });

  it('blocks a frame before its caret or lower rule is painted', () => {
    const frame = claudeView();
    expect(claude.nudge!.readiness({ ...frame, cursor: undefined })).toBe('unknown');
    expect(claude.nudge!.inputProof!({ ...frame, rows: frame.rows.slice(0, 2),
      styled: frame.styled?.slice(0, 2) }).reason).toBe('frame');
    const museFrame = museView();
    expect(muse.nudge!.readiness({ ...museFrame, cursor: undefined })).toBe('unknown');
    expect(muse.nudge!.inputProof!({ ...museFrame, rows: museFrame.rows.slice(0, 2),
      styled: museFrame.styled?.slice(0, 2) }).reason).toBe('frame');
    // An incomplete footer outside a proved frame is synthetic and neutral.
    expect(claude.nudge!.inputProof!(claudeView([], ['  ⏵'])).span).toBeDefined();
  });

  it('rejects mismatched ink and an unproved continuation', () => {
    const frame = claudeView();
    const styled = frame.styled!.map((line, i) => i === 2 ? { ...line, spans: [] } : line);
    expect(claude.nudge!.inputProof!({ ...frame, styled }).reason).toBe('ink');
    const rows = [rule, '❯\u00a0', 'unproved text', rule];
    expect(claude.nudge!.inputProof!({ ...inked(rows, [rule], '#888888'),
      cursor: { x: 2, y: 1 } }).reason).toBe('continuation');
  });

  it('masks a Claude draft containing menu text through an unknown footer', () => {
    const rows = [rule, '❯\u00a0A note about the menu', '  Which route?', '  1. Allow',
      '  2. Deny', rule, '  2 monitors'];
    expect(detectPrompt(rows.join('\n'), 'claude')).toBeNull();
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
  it('queues in Qoder with an extra status row', () => {
    expect(qoder.nudge!.readiness(qoderView([...qoderRows, '  1 monitor']))).toBe('queue');
  });

  it('reads the base Antigravity, Codex and Grok frames', () => {
    expect(agy.nudge!.readiness({ rows: [rule, '>', rule, '? for shortcuts'], cursor: { x: 2, y: 1 } })).toBe('ready');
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
  it('reads an Antigravity composer above an extra status row', () => {
    expect(agy.nudge!.readiness({ rows: [rule, '>', rule, '? for shortcuts',
      '  1 monitor'], cursor: { x: 2, y: 1 } })).toBe('ready');
  });

  // Issue #546: a new footer item does not erase a focused Codex composer.
  it('reads a Codex composer with a new model status item', () => {
    const rows = ['  >_ OpenAI Codex (v1.0.0)', '  /review - review any changes and find issues',
      '› ', '', '  GPT-6 xhigh · Context 100% left · weekly 100% left', '  1 monitor'];
    expect(codex.nudge!.readiness({ rows, cursor: { x: 2, y: 2 } })).toBe('ready');
  });

  // Issue #546: an additional status item is neutral to a Grok frame.
  it('reads a Grok composer with a new status item', () => {
    const width = 80;
    const label = ' Grok sample · review ─┘';
    const rows = ['     A sample answer.', '', '     Worked for 2s', '',
      `  ┌${'─'.repeat(width - 4)}┐`, `  │ > ${' '.repeat(width - 7)}│`,
      `  └${'─'.repeat(width - 3 - label.length)}${label}`,
      '  Grok 4.7 xhigh █░░░░░░░░░ 12% · 1 monitor',
      '  Shift+Tab:mode  │  Ctrl+x:shortcuts'];
    expect(grok.nudge!.readiness({ rows, cursor: { x: 6, y: 5 } })).toBe('ready');
  });

  it('keeps the Antigravity input available below cron work and a new footer item', () => {
    const task = '  ● [12:03:57] cron (every minute) running';
    const rows = [rule, '>', rule, task, rule,
      '? for shortcuts       auto · Example · high · 1 task(s) · /tasks', '  1 monitor'];
    expect(agy.nudge!.readiness({ rows, cursor: { x: 2, y: 1 } })).toBe('ready');
    expect(agy.nudge!.readiness({ rows: ['Allow this command?', '  ❯ 1. Allow once',
      '    2. Reject'], cursor: { x: 4, y: 1 } })).toBe('unknown');
  });

  it('confirms a wrapped Antigravity mail draft under unfamiliar status', () => {
    const body = 'b'.repeat(78);
    const rows = [rule, '> ' + body, '', rule, '? for shortcuts', '  1 monitor'];
    expect(agy.nudge!.readiness({ rows, cursor: { x: 2, y: 2 },
      expectedDraft: body + ' ', viewportCols: 80 })).toBe('ready');
  });

  it('proves an owned Antigravity mail line across two or more editor rows', () => {
    const frameRule = '─'.repeat(120);
    for (const length of [168, 286]) {
      const body = 'a'.repeat(length);
      const pieces = [body.slice(0, 118), body.slice(118, 236), body.slice(236)].filter(Boolean);
      const rows = [frameRule, ...pieces.map((piece, index) => `${index ? '  ' : '> '}${piece}`),
        frameRule, '  New status'];
      const view = { ...inked(rows, [frameRule], '#888888'),
        cursor: { x: 2 + pieces.at(-1)!.length, y: pieces.length },
        viewportCols: 120, mailbox: true, mailBodyUncontested: true };
      expect(agy.nudge!.ownsMailDraft?.(view, body)).toBe(true);
      expect(agy.nudge!.ownsMailDraft?.({ ...view, cursor: { x: 2, y: pieces.length } }, body)).toBe(false);
      expect(agy.nudge!.ownsMailDraft?.({ ...view, mailBodyUncontested: false }, body)).toBe(false);
    }
  });

  it('reads both Grok box layouts through extra status while keeping their cursor and turn boundary', () => {
    const label = ' Grok sample · review ─┘';
    const top = `  ┌${'─'.repeat(76)}┐`;
    const box = `  │ > ${' '.repeat(73)}│`;
    const bottom = `  └${'─'.repeat(77 - label.length)}${label}`;
    const transcript = ['     A sample answer.', '', '     Worked for 2s', ''];
    const ordinary = [...transcript, top, box, bottom,
      '  Grok 4.7 xhigh █░░░░░░░░░ 12% · 1 monitor',
      '  Shift+Tab:mode  │  Ctrl+x:shortcuts', '  New status item'];
    const unified = [...transcript, top, box, bottom, '',
      '  Shift+Tab:mode  │  Ctrl+;:queue  │  Ctrl+x:shortcuts'.padEnd(71) + '[unified]',
      '  New status item'];
    for (const rows of [ordinary, unified]) {
      expect(grok.nudge!.readiness({ rows, cursor: { x: 6, y: 5 }, viewportCols: 80 })).toBe('ready');
      expect(grok.nudge!.readiness({ rows, cursor: { x: 0, y: 0 }, viewportCols: 80 })).not.toBe('ready');
      expect(grok.nudge!.readiness({ rows: [...rows, '     > A newer request'],
        cursor: { x: 6, y: 5 }, viewportCols: 80 })).not.toBe('ready');
    }
    const running = [...transcript.slice(0, -1), '   / Thinking… 3s', ...ordinary.slice(4)];
    running[running.length - 2] = '  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts';
    expect(grok.nudge!.readiness({ rows: running, cursor: { x: 6, y: 5 },
      viewportCols: 80, whenBusy: 'queue' })).toBe('queue');
    expect(grok.nudge!.readiness({ rows: ['  │  > Run this command?',
      '  │  1 (•) Yes', '  │  2 (○) No'], cursor: { x: 6, y: 1 } })).toBe('unknown');
  });

  it('keeps menu-like draft text inside each framed input', () => {
    const agyRows = [rule, '> 1. Allow once', '  2. Reject', rule, '? for shortcuts', '  New status'];
    expect(detectPrompt(agyRows.join('\n'), 'agy')).toBeNull();
    const label = ' Grok sample · review ─┘';
    const grokRows = ['     Worked for 2s', '', `  ┌${'─'.repeat(76)}┐`,
      `  │ > 1 (•) Allow once`.padEnd(79) + '│',
      `  │   2 (○) Reject`.padEnd(79) + '│',
      `  └${'─'.repeat(77 - label.length)}${label}`, '  New status'];
    expect(detectPrompt(grokRows.join('\n'), 'grok')).toBeNull();
  });

  it('uses the focused Antigravity and Grok frames for input visibility', () => {
    const agyRows = [rule, '>', rule, '  New status'];
    expect(agy.input!.composerVisible!({ rows: agyRows, cursor: { x: 2, y: 1 } })).toBe(true);
    expect(agy.input!.composerVisible!({ rows: agyRows, cursor: { x: 0, y: 0 } })).toBe(false);
    expect(agy.input!.composerVisible!({ rows: agyRows, cursor: { x: 2, y: 1 }, cursorHidden: true })).toBe(false);
    const label = ' Grok sample · review ─┘';
    const grokRows = ['     Worked for 2s', '', `  ┌${'─'.repeat(76)}┐`,
      `  │ > ${' '.repeat(73)}│`, `  └${'─'.repeat(77 - label.length)}${label}`, '  New status'];
    expect(grok.input!.composerVisible!({ rows: grokRows, cursor: { x: 6, y: 3 } })).toBe(true);
    expect(grok.input!.composerVisible!({ rows: grokRows, cursor: { x: 0, y: 0 } })).toBe(false);
    expect(grok.input!.composerVisible!({ rows: grokRows, cursor: { x: 6, y: 3 }, cursorHidden: true })).toBe(false);
  });
});
