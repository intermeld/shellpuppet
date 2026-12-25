import { describe, expect, it } from 'vitest';
import { opencode } from '../../src/agents/opencode/index.js';
import { mimo } from '../../src/agents/mimo/index.js';
import type { NudgeView } from '../../src/agents/types.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { ScreenRenderer } from '../../src/core/renderer.js';
import { latestResult, signatureFor } from '../../src/core/reasoning.js';
import { compileSignatures } from '../../src/core/reasoning.js';
import { nudgeVerdict } from '../../src/core/nudge.js';
import { Session } from '../../src/core/session.js';
import { clippedQuestion } from '../fixtures/dialogs/clipped-question.js';

const modules = [opencode, mimo];
const question = ['  ┃', '  ┃  Which route should the sample take?', '  ┃',
  '  ┃  1. North', '  ┃  2. South', '  ┃  3. Type your own answer',
  '  ┃', '  ┃  ↑↓ select  enter submit  esc dismiss'];

function frame(agent: string, body = '', extra: string[] = [], sidebar = false): NudgeView {
  const edge = sidebar ? 153 : 78;
  const gutter = '  ┃';
  const rows = [
    ...(agent === 'mimo' ? ['     ▣  Build · MiMo-Example · 2m 18s'] : []),
    gutter, `${gutter}  ${body}`, gutter,
    `${gutter}  Build · ${agent === 'mimo' ? 'MiMo-Example Local' : 'Example'}`,
    '  ╹' + '▀'.repeat(edge - 3),
    agent === 'mimo' ? '   12.4K/800K (2%) · $0.02  tab switch mode  ctrl+p settings  @ attach file  $ subagent  / commands'
      : '  ~/project  shift+tab agents  ctrl+p commands',
    ...extra,
  ];
  if (sidebar) {
    rows[agent === 'mimo' ? 1 : 0] = gutter.padEnd(edge + 7) + 'Project';
    rows[agent === 'mimo' ? 3 : 2] = gutter.padEnd(edge + 7) + 'work/example';
    rows[rows.length - extra.length - 1] += ' '.repeat(65) + '  control';
  }
  return { rows, cursor: { x: 5 + body.length, y: agent === 'mimo' ? 2 : 1 } };
}

describe.each(modules)('$name messages and questions', module => {
  it('rejects a newer editor or turn below the owned edge', () => {
    const view = frame(module.name);
    for (const tail of [
      ['', '  ┃', '  ┃  editing', '  ┃'],
      ['', '  ┃  Next task', '     Reading files.'],
    ]) {
      expect(module.nudge!.readiness({ ...view, rows: [...view.rows, ...tail] })).not.toBe('ready');
      expect(module.input!.composerVisible!({ ...view, rows: [...view.rows, ...tail] })).toBe(false);
    }
  });

  it('rejects a short closing edge', () => {
    const view = frame(module.name);
    const foot = view.rows.findIndex(row => row.includes('╹▀'));
    const short = view.rows.map((row, index) => index === foot ? row.slice(0, 15) : row);
    expect(module.nudge!.readiness({ ...view, rows: short })).not.toBe('ready');
  });

  it('keeps a complete closing edge when the terminal marks it as wrapped', () => {
    const view = frame(module.name);
    const foot = view.rows.findIndex(row => row.includes('╹▀'));
    const styled = view.rows.map((text, index) => ({ text, wrapped: index === foot, spans: [] }));
    expect(module.nudge!.readiness({ ...view, styled })).toBe('ready');
  });

  it('does not claim a tool pane as an editor', () => {
    const rows = ['  ┃', '  ┃  Read project notes', '  ┃', '  ┃  Click to expand',
      '  ╹' + '▀'.repeat(75)];
    const styled = rows.map(text => ({ text, spans: [{ from: 0, to: text.length, fg: '#0a0a0a',
      bg: null, bold: false, dim: false, italic: false, inverse: false }] }));
    const view = { rows, styled, cursor: { x: 5, y: 1 } };
    expect(module.input!.composerVisible!(view)).toBe(false);
  });

  it('scopes busy and decision words to the left pane', () => {
    const view = frame(module.name);
    expect(module.nudge!.readiness({ ...view, rows: [...view.rows, '  Last choice: Allow once'] })).toBe('ready');
    const sidebar = view.rows.map((row, index) => index === view.rows.length - 1
      ? row.padEnd(125) + 'Help: esc interrupt' : row);
    expect(module.nudge!.readiness({ ...view, rows: sidebar, whenBusy: 'skip' })).toBe('ready');
  });

  it('keeps a question through a flush-left status row', async () => {
    expect(detectPrompt([...question, '1 monitor'].join('\n'), module.name)?.options)
      .toEqual(['North', 'South', 'Type your own answer']);
    const renderer = new ScreenRenderer({ agent: module.name, cols: 80, rows: 24 });
    try {
      const rows = clippedQuestion(module.name).slice(1);
      await renderer.write([...rows, '1 monitor'].join('\r\n'));
      const styled = renderer.styledLines().lines;
      expect(detectPrompt(styled.map(line => line.text).join('\n'), module.name, 24, styled)?.options)
        .toEqual(['Canal', 'Hills']);
    } finally { await renderer.dispose(); }
  });

  it('honours a configured replacement composer', () => {
    const signature = compileSignatures([{ name: module.name, composer: { text: '^Compose here$' },
      answer: { start: { text: '^Answer ' } } }]).signatures[0]!;
    const rows = ['Answer example', 'Compose here'].map(text => ({ text, spans: [] }));
    expect(latestResult(rows, signature)).toMatchObject({ found: true, answer: ['Answer example'] });
  });

  it('cuts sidebar labels and tool captions from a completed result', () => {
    const view = frame(module.name);
    const trailer = module.name === 'mimo' ? '     ▣  Build · MiMo-Example · 2s' : '     Build · Example · 2s';
    const edge = 153;
    const rows = ['  ┃  What changed?', ('     ' + 'A'.repeat(144)).padEnd(edge + 5) + 'Sidebar project',
      trailer, '', ...view.rows.slice(module.name === 'mimo' ? 1 : 0).map(row =>
        row.includes('╹▀') ? '  ╹' + '▀'.repeat(edge - 3) : row)];
    const styled = rows.map(text => ({ text, spans: [{ from: 0, to: text.length,
      fg: text === trailer ? '#808080' : '#eeeeee', bg: null,
      bold: false, dim: false, italic: false, inverse: false }] }));
    expect(latestResult(styled, signatureFor(module.name)!)).toMatchObject({
      found: true, prompt: '  ┃  What changed?', answer: ['     ' + 'A'.repeat(144)],
    });
    const toolRows = ['  ┃  What changed?', '  ┃  Read file', '  ┃  Click to expand',
      '  ╹' + '▀'.repeat(75), '', '     Sample answer.', trailer, '',
      ...view.rows.slice(module.name === 'mimo' ? 1 : 0)];
    const tool = toolRows.map((text, index) => ({ text, spans: [{ from: 0, to: text.length,
      fg: index >= 1 && index <= 3 ? '#0a0a0a' : text === trailer ? '#808080' : '#eeeeee',
      bg: null, bold: false, dim: false, italic: false, inverse: false }] }));
    expect(latestResult(tool, signatureFor(module.name)!)).toMatchObject({
      found: true, prompt: '  ┃  What changed?', answer: ['     Sample answer.'],
    });
  });
  it('receives a message with a new status item', () => {
    expect(module.nudge!.readiness(frame(module.name, '', ['  1 monitor']))).toBe('ready');
  });

  it('keeps an indented notice below the editor neutral', () => {
    expect(module.nudge!.readiness(frame(module.name, '', ['     A plain notice.']))).toBe('ready');
  });

  it('holds an unverified running control', () => {
    const view = frame(module.name, '', ['  esc interrupt  new control']);
    expect(module.nudge!.readiness({ ...view, whenBusy: 'queue' })).toBe('busy');
  });

  it('confirms only its own waiting message with a new status item', () => {
    const view = frame(module.name, 'a waiting message', ['  1 monitor']);
    expect(module.nudge!.readiness({ ...view, expectedDraft: 'a waiting message', requireDraftEnd: true })).toBe('ready');
    expect(module.nudge!.readiness({ ...view, expectedDraft: 'another message' })).not.toBe('ready');
    expect(module.nudge!.readiness({ ...view, expectedDraft: 'a waiting message', requireDraftEnd: true,
      cursor: { x: 5, y: view.cursor!.y } })).not.toBe('ready');
  });

  it('finds input beside a sidebar with a new control', () => {
    const view = frame(module.name, '', ['  new control'], true);
    expect(module.nudge!.readiness(view)).toBe('ready');
    expect(module.input!.composerVisible!(view)).toBe(true);
    expect(module.nudge!.readiness({ ...view, cursor: { x: 165, y: view.cursor!.y } })).not.toBe('ready');
  });

  it('keeps a question available after new status rows', () => {
    expect(detectPrompt([...question, '  1 monitor', '  another status item'].join('\n'), module.name)?.options)
      .toEqual(['North', 'South', 'Type your own answer']);
    expect(detectPrompt([...question, '  1 monitor', '  ┃  New answer'].join('\n'), module.name)).toBeNull();
    expect(detectPrompt([...question, '  1 monitor', '  esc interrupt'].join('\n'), module.name)).toBeNull();
  });

  it('keeps a long question available after a new status row', async () => {
    const renderer = new ScreenRenderer({ agent: module.name, cols: 80, rows: 24 });
    try {
      const rows = clippedQuestion(module.name);
      rows.shift();
      rows.push('  1 monitor');
      await renderer.write(rows.join('\r\n'));
      const styled = renderer.styledLines().lines;
      expect(detectPrompt(styled.map(line => line.text).join('\n'), module.name, 24, styled)?.options)
        .toEqual(['Canal', 'Hills']);
    } finally { await renderer.dispose(); }
  });

  it('holds delivery when a tool pane or newer input appears', () => {
    const view = frame(module.name);
    const tool = [...view.rows, '  ┃  Tool output', '  ┃  1. Text', '  ╹▀▀▀▀▀▀▀▀'];
    const later = [...view.rows, ...frame(module.name).rows];
    expect(module.nudge!.readiness({ ...view, rows: tool })).not.toBe('ready');
    expect(module.input!.composerVisible!({ ...view, rows: tool })).toBe(false);
    expect(module.nudge!.readiness({ ...view, rows: later })).not.toBe('ready');
    expect(module.input!.composerVisible!({ ...view, rows: later })).toBe(false);
  });

  it('does not report a question typed in the message box', () => {
    const view = frame(module.name, 'Which route?');
    const rows = [...view.rows];
    rows.splice(view.cursor!.y + 1, 0, '  ┃  1. North', '  ┃  2. South');
    expect(detectPrompt(rows.join('\n'), module.name)).toBeNull();
  });

  it('keeps an answer separate from new status text', () => {
    const bar = frame(module.name);
    const trailer = module.name === 'mimo' ? '     ▣  Build · MiMo-Example · 2s'
      : '     Build · Example · 2s';
    const rows = ['  ┃  What changed?', '     A sample answer.', trailer, '',
      ...bar.rows.slice(module.name === 'mimo' ? 1 : 0), '  1 monitor'];
    const styled = rows.map(text => ({ text, spans: [{ from: 0, to: text.length,
      fg: module.name === 'opencode' && text === trailer ? '#808080' : '#eeeeee',
      bg: null, bold: false, dim: false, italic: false, inverse: false }] }));
    const result = latestResult(styled, signatureFor(module.name)!);
    expect(result.found ? 'found' : result.reason).toBe('found');
    expect(result).toMatchObject({ found: true, answer: ['     A sample answer.'] });
    expect(result.status).toContain('  1 monitor');
    const newerTurn = [...styled, ...['', '  ┃  Next task', '     Reading files.'].map(text =>
      ({ text, spans: [] }))];
    expect(latestResult(newerTurn, signatureFor(module.name)!)).toMatchObject({ found: false });
  });
});

it('requires the end of an OpenCode waiting message in the common verdict', () => {
  const view = frame('opencode', 'meeting notes');
  expect(nudgeVerdict(opencode, { ...view, viewportRows: view.rows.length, unchangedMs: 2_000,
    expectedDraft: 'meeting notes', requireDraftEnd: true,
    cursor: { x: 7, y: view.cursor!.y } }).ready).toBe(false);
});

it('requires the end of an OpenCode waiting message at scheduled confirmation and first mail inspection', () => {
  const view = frame('opencode', 'meeting notes');
  const middle = { ...view, cursor: { x: 7, y: view.cursor!.y },
    styled: view.rows.map(text => ({ text, spans: [] })) };
  const fake = {
    renderer: { hasPendingWrites: false }, agentModule: opencode,
    panelOpen: () => false, getStalled: () => undefined,
    nudgeView: () => middle, ptyWriteRevision: 0,
  } as unknown as Session;
  expect(Session.prototype.nudgeReadyWithLine.call(fake, 'meeting notes')).toBe(false);
  expect(opencode.nudge?.requireIdleMailEcho).toBe('at-caret');
  const mail = Session.prototype as unknown as {
    mailComposer: (this: Session, attempt: { line: string; ptyWriteRevision: number; startedQueued: boolean;
      lastKey?: undefined; suggestionBeforePaste?: null }) => { exact: boolean };
  };
  expect(mail.mailComposer.call(fake, { line: 'meeting notes', ptyWriteRevision: 0,
    startedQueued: false })).toMatchObject({ exact: false });
});

it('keeps MiMo draft and caret protection after a shortcut rename', () => {
  const footer = '   12.4K/800K (2%) · $0.02  tab select mode  ctrl+p settings  @ attach file  $ subagent  / commands';
  const view = frame('mimo');
  const rows = view.rows.map(row => row.startsWith('   12.4K/') ? footer : row);
  expect(mimo.nudge!.readiness({ ...view, rows, cursor: { x: 4, y: view.cursor!.y } })).not.toBe('ready');
  const physical = { text: '  ┃     ', spans: [{ from: 5, to: 8, fg: '#eeeeee', bg: null,
    bold: false, dim: false, italic: false, inverse: false }] };
  const painted = { ...view, rows, untrimmedRow: (y: number) => y === view.cursor!.y ? physical : undefined };
  expect(mimo.nudge!.readiness(painted)).toBe('ready');
  expect(mimo.nudge!.readiness({ ...painted, cursor: { x: 6, y: view.cursor!.y } })).toBe('draft');
  const running = ['     ▣  Build · MiMo-Example', ...rows];
  expect(mimo.nudge!.readiness({ ...view, rows: running, cursor: { x: 5, y: view.cursor!.y + 1 },
    whenBusy: 'skip' })).toBe('ready');
});

it('holds an OpenCode suggestion during an unverified busy footer', () => {
  const hint = 'Ask anything… "Summarise changes"';
  const view = frame('opencode', hint);
  const rows = view.rows.map(row => row.startsWith('  ~/project')
    ? '   ⬝⬝⬝⬝⬝⬝⬝⬝ esc interrupt  shift+tab agents  ctrl+p commands' : row);
  const styled = rows.map(text => ({ text, spans: [{ from: 0, to: text.length,
    fg: '#808080', bg: null, bold: false, dim: false, italic: false, inverse: false }] }));
  expect(opencode.nudge!.readiness({ ...view, rows, styled, cursor: { x: 5, y: view.cursor!.y },
    whenBusy: 'skip' })).toBe('busy');
  expect(opencode.nudge!.readiness({ ...view, rows, styled, cursor: { x: 5, y: view.cursor!.y },
    whenBusy: 'queue' })).not.toBe('queue');
});

it('queues MiMo input only with a complete, inked interrupt control', () => {
  const view = frame('mimo');
  const footer = '   ·  esc interrupt  tab switch mode  ctrl+p settings';
  const rows = view.rows.map(row => row.startsWith('   12.4K/') ? footer : row);
  const esc = footer.indexOf('esc interrupt');
  const spans = Array.from(footer, (_, index) => ({ from: index, to: index + 1,
    fg: index >= esc && index < esc + 3 ? '#eeeeee' : '#808080', bg: null,
    bold: false, dim: false, italic: false, inverse: false }));
  const styled = rows.map(text => ({ text, spans: text === footer ? spans : [] }));
  expect(mimo.nudge!.readiness({ ...view, rows, styled, whenBusy: 'queue' })).toBe('queue');
  const monochrome = styled.map(line => ({ ...line, spans: line.spans.map(span => ({ ...span, fg: '#eeeeee' })) }));
  expect(mimo.nudge!.readiness({ ...view, rows, styled: monochrome, whenBusy: 'queue' })).toBe('busy');
});
