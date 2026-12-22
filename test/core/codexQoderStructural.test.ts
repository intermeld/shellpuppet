import { stripVTControlCharacters } from 'node:util';
import { expect, it } from 'vitest';
import { claude } from '../../src/agents/claude/index.js';
import { codex } from '../../src/agents/codex/index.js';
import { muse } from '../../src/agents/muse/index.js';
import { qoder } from '../../src/agents/qoder/index.js';
import { nudgeVerdict } from '../../src/core/nudge.js';
import type { NudgeView } from '../../src/agents/types.js';
import { matchBox } from '../../src/agents/codex/box.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { BUILT_IN_SIGNATURES, compileSignatures, hideReasoning, latestResult } from '../../src/core/reasoning.js';
import { ScreenRenderer, type StyledLine } from '../../src/core/renderer.js';
import { stringWidth } from '../../src/core/stringWidth.js';

const style = (text: string, colour?: string) => ({ text, spans: colour ? [{ from: 0, to: text.length,
  fg: colour, bg: null, bold: false, dim: false, italic: false, inverse: false }] : [] });

function codexScreen(cols: number, history: string[], footer: string[], draft = ''): NudgeView {
  const rule = '─'.repeat(cols);
  const rows = [...history, rule, '› ' + draft, rule, ...footer];
  const first = history.length;
  return { rows, styled: rows.map((row, i) => row.startsWith('  Worked for ') ?
    { text: row, spans: [{ from: 0, to: row.length, fg: null, bg: null,
      bold: false, dim: true, italic: false, inverse: false }] } :
    style(row, i === first || i === first + 2 ? '#808080' : draft && i === first + 1 ? 'p0' : undefined)),
    viewportCols: cols, cursor: { x: 2 + draft.length, y: first + 1 } };
}

const welcome = ['  >_ OpenAI Codex (v1.0.0)', '  /review - review any changes and find issues'];
const completed = ['› Earlier request', '• Working (2s • esc to interrupt)',
  '• An example answer.', '  Worked for 2s • 00:02'];
const signatures = compileSignatures(BUILT_IN_SIGNATURES, 'built-in').signatures;

// Writing the last cell lets the terminal carry the next row onto a physical wrap.
async function paintRows(rows: string[], wrapped: (row: number) => boolean): Promise<StyledLine[]> {
  const renderer = new ScreenRenderer({ cols: 80, rows: 24 });
  try {
    const bytes = rows.map((row, i) => {
      if (i === rows.length - 1) return row;
      return row + (wrapped(i + 1) ? ' '.repeat(80 - stringWidth(stripVTControlCharacters(row))) : '\r\n');
    }).join('');
    await renderer.write(bytes);
    const { lines } = renderer.styledLines();
    expect(lines.slice(0, rows.length).map(line => !!line.wrapped)).toEqual(rows.map((_, i) => i > 0 && wrapped(i)));
    return lines;
  } finally {
    await renderer.dispose();
  }
}

const codexResult = signatures.find(item => item.name === 'codex')!;
const request = '› Run a command and reply';
const summary = '▸ Worked for 4s • 03:34';
const dimSummary = '\x1b[2m' + summary + '\x1b[0m';
const answer = '\x1b[2m• \x1b[0mFinal answer';

async function toolTurn(history: string[], draft = '\x1b[2mAsk Codex to do anything\x1b[0m') {
  const rule = '\x1b[38;2;128;128;128m' + '─'.repeat(80) + '\x1b[0m';
  const lines = await paintRows([...history, '', rule, '› ' + draft, rule,
    '  GPT-6 high · Context 99% left · weekly 76% left'], () => true);
  return latestResult(lines, codexResult);
}

it('returns the dim Codex tool summary immediately above the final answer as its trailer', async () => {
  expect(await toolTurn([request, '', dimSummary, '', answer])).toMatchObject({
    found: true, prompt: request, answer: ['• Final answer'], trailer: [summary],
  });
});

it.each([
  ['an older turn', ['› Earlier request', '', dimSummary, '', request]],
  ['a later tool call', [request, dimSummary, '', '\x1b[1;32m• Ran a command\x1b[0m']],
  ['another answer', [request, dimSummary, '', '\x1b[2m• \x1b[0mEarlier answer']],
  ['plain text', [request, summary]],
  ['only a dim marker', [request, '\x1b[2m▸ \x1b[0mWorked for 4s • 03:34']],
  ['an indented closing line', [request, '\x1b[2m  Worked for 4s • 03:34\x1b[0m']],
  ['a missing prompt', [dimSummary]],
] as const)('refuses a Codex answer after %s without a closing line of its own', async (_, history) => {
  expect(await toolTurn([...history, '', answer])).toMatchObject({ found: false, reason: 'unfinished' });
});

it('waits for Codex to finish or send a typed prompt despite a tool summary', async () => {
  const history = [request, '', dimSummary, '', answer];
  expect(await toolTurn([...history, '', '• Working (2s • esc to interrupt)']))
    .toMatchObject({ found: false, reason: 'busy' });
  expect(await toolTurn(history, 'Next request')).toMatchObject({ found: false, reason: 'prompt-typed' });
});

it('keeps the ordinary Codex closing line below an answer in preference to a tool summary', async () => {
  const closing = '  Worked for 7s • 03:35';
  expect(await toolTurn([request, '', dimSummary, '', answer, '', '\x1b[2m' + closing + '\x1b[0m']))
    .toMatchObject({ found: true, answer: ['• Final answer'], trailer: [closing] });
});

const qoderResult = signatures.find(item => item.name === 'qoder')!;
const qoderRule = '\x1b[38;2;149;148;144m' + '─'.repeat(80) + '\x1b[0m';
const qoderFrame = ['', '                                       ? for shortcuts', qoderRule,
  ' Auto Mode Shift+Tab to Accept Edits', qoderRule, ' > \x1b[38;2;149;149;143m  Type your message or @path/to/file\x1b[0m',
  qoderRule, ' Sample Model · ctx ░░░░ 2% · review'];
const qoderTurns = [' > First prompt', ' ▪ First answer', ' > Second prompt', '', ' Thoughts',
  ' │ One thinking row', ' │ Another thinking row'];

for (const layout of ['separate rows', 'wrapped markers', 'a wrapped prompt', 'full-width rows']) {
  const wrapped = (row: number) => layout === 'full-width rows' ||
    (layout !== 'separate rows' && ([4, 7, 11, 13].includes(row) || (layout === 'a wrapped prompt' && row === 2)));
  it('reads the latest Qoder answer with ' + layout, async () => {
    const lines = await paintRows([...qoderTurns, ' ▪ Second answer', ...qoderFrame], wrapped);
    expect(latestResult(lines, qoderResult)).toMatchObject({
      found: true, prompt: ' > Second prompt', answer: [' ▪ Second answer'], status: [qoderFrame.at(-1)],
    });
  });

  it('hides Qoder thoughts up to the answer with ' + layout, async () => {
    const lines = await paintRows([...qoderTurns, ' ▪ Second answer', ...qoderFrame], wrapped);
    const filtered = hideReasoning(lines, qoderResult)!;
    expect(filtered.hiddenLines).toBe(3);
    expect(filtered.lines.join('\n')).not.toMatch(/Thoughts|thinking row/u);
    expect(filtered.lines).toContain(' ▪ Second answer');
  });
}

it('refuses the previous Qoder answer while a wrapped second prompt still has no answer', async () => {
  const lines = await paintRows([...qoderTurns, ...qoderFrame], row => row >= 2);
  expect(latestResult(lines, qoderResult)).toMatchObject({ found: false, reason: 'no-answer' });
});

it.each([
  ['with the heading', [' \x1b[3mThinking\x1b[0m']],
  ['without the heading', []],
] as const)('keeps ordinary Qoder continuations with their thinking and answer rows %s', async (_, heading) => {
  const lines = await paintRows([' > Second prompt', '', ...heading, ' │ A thought',
    'continued thought', ' ▪ Answer', 'continued answer', ...qoderFrame], () => true);
  const filtered = hideReasoning(lines, qoderResult)!;
  expect(filtered.hiddenLines).toBe(heading.length + 2);
  expect(filtered.lines.join('\n')).not.toMatch(/Thinking|thought/u);
  expect(filtered.lines).toContain('continued answer');
  expect(latestResult(lines, qoderResult)).toMatchObject({ found: true, answer: [' ▪ Answer', 'continued answer'] });
});

it('waits while Qoder paints a wrapped spinner above the input controls', async () => {
  const lines = await paintRows([' > A prompt', '', ' ▪ Partial answer', ' ⠇ Working (esc to cancel, 3s)',
    ...qoderFrame], () => true);
  expect(latestResult(lines, qoderResult)).toMatchObject({ found: false, reason: 'busy' });
});

it('leaves wrapped Qoder rows alone without both painted input rules', async () => {
  const rows = [...qoderTurns, ' ▪ Second answer', ...qoderFrame];
  rows[rows.length - 2] = '─'.repeat(80);
  const lines = await paintRows(rows, () => true);
  expect(qoder.readingRules!.contentRegion?.(lines) ?? lines).toEqual(lines);
  expect(latestResult(lines, qoderResult)).toMatchObject({ found: false, reason: 'no-composer' });
});

for (const cols of [80, 112]) {
  for (const effort of ['low', 'xhigh']) {
    const footer = [`  GPT-6 ${effort} · Context 99% left · weekly 76% left`, '  1 monitor'];
    it(`reads the Codex ruled mailbox box at ${cols} columns with ${effort} effort`, () => {
      for (const history of [welcome, completed, [...completed, '• Another session notice']]) {
        const empty = codexScreen(cols, history, footer);
        expect(codex.nudge!.readiness({ ...empty, mailbox: true })).toBe('ready');
        const typed = codexScreen(cols, history, footer, 'A sample message');
        expect(codex.nudge!.readiness({ ...typed, mailbox: true, expectedDraft: 'A sample message',
          requireDraftEnd: true })).toBe('ready');
      }
      const partial = ['› Earlier request', '• An example answer.'];
      const empty = codexScreen(cols, partial, footer);
      expect(codex.nudge!.readiness({ ...empty, mailbox: true, whenBusy: 'skip' })).toBe('busy');
      const typed = codexScreen(cols, partial, footer, 'A sample message');
      expect(codex.nudge!.readiness({ ...typed, mailbox: true, expectedDraft: 'A sample message',
        requireDraftEnd: true })).toBe('ready');
    });
  }
}

it('keeps one or two first-turn Codex notices neutral', () => {
  for (const notices of [['• Model changed to GPT-6 for this session only'],
    ['• Model changed to GPT-6 for this session only', '• An additional session notice']]) {
    const view = codexScreen(80, [...welcome, ...notices], ['  GPT-6 low · Context 99% left · weekly 76% left']);
    expect(codex.nudge!.readiness({ ...view, mailbox: true })).toBe('ready');
  }
});

it('queues in a ruled Codex box with an extra status item', () => {
  const view = codexScreen(80, ['› Earlier request', '• Working (3s • esc to interrupt)'],
    ['  GPT-6 low · Context 99% left · weekly 76% left', '  1 monitor']);
  expect(codex.nudge!.readiness({ ...view, mailbox: true, whenBusy: 'queue' })).toBe('queue');
});

it('proves a new Codex paste placeholder inside the ruled box', () => {
  const label = '[Pasted Content 5 chars]';
  const view = codexScreen(80, welcome, ['  GPT-6 low · Context 99% left · weekly 76% left', '  1 monitor'], label);
  const at = welcome.length + 1;
  const styled = view.styled!.map((row, i) => i === at ? { text: row.text, spans: [
    { from: 0, to: 2, fg: null, bg: null, bold: false, dim: false, italic: false, inverse: false },
    { from: 2, to: row.text.length, fg: 'p6', bg: null, bold: false, dim: false, italic: false, inverse: false },
  ] } : row);
  expect(matchBox({ ...view, styled }, 'hello', new Set())).toBe(true);
  expect(matchBox({ ...view, styled }, 'helloo', new Set())).toBe(false);
});

it('holds a Codex slash popup above the ruled input', () => {
  const view = codexScreen(80, [...welcome, '› /model  choose a model'],
    ['  GPT-6 low · Context 99% left · weekly 76% left', '  1 monitor'], '/model');
  expect(codex.nudge!.readiness({ ...view, expectedDraft: '/model' })).toBe('unknown');
});

it('rejects a quoted Codex marker and an old box above a newer turn', () => {
  const view = codexScreen(80, ['› A quoted line', '• Earlier answer.'],
    ['  GPT-6 low · Context 99% left · weekly 76% left']);
  expect(codex.nudge!.readiness(view)).toBe('ready');
  const rows = [...view.rows, '› A newer request'];
  expect(codex.nudge!.readiness({ ...view, rows, styled: [...view.styled!, style(rows.at(-1)!)] })).toBe('unknown');
  const signature = signatures.find(item => item.name === 'codex')!;
  expect(latestResult(view.styled!, signature)).toMatchObject({ found: false, reason: 'no-answer' });
  expect(latestResult([...view.styled!, style(rows.at(-1)!)], signature)).toMatchObject({ found: false, reason: 'no-composer' });
});

it('holds a quoted Codex marker when the cursor belongs to another row', () => {
  const rows = ['› ', '', '  GPT-6 low · Context 99% left · weekly 76% left', 'A transcript quotation'];
  expect(codex.nudge!.readiness({ rows, cursor: { x: 0, y: 3 } })).toBe('unknown');
});

it('keeps a Codex approval waiting with an extra status item', () => {
  const rows = ['  Would you like to run the following command?', '› 1. Yes, proceed (y)',
    '  2. No (esc)', '  Press enter to confirm', '  1 monitor'];
  expect(detectPrompt(rows.join('\n'), 'codex')?.options).toHaveLength(2);
});

it('holds Codex when the ruled box loses its ink or caret', () => {
  const view = codexScreen(80, welcome, ['  GPT-6 low · Context 99% left · weekly 76% left']);
  const lower = welcome.length + 2;
  expect(codex.nudge!.readiness({ ...view,
    styled: view.styled!.map((row, i) => i === lower ? style(row.text) : row) })).toBe('unknown');
  expect(codex.nudge!.readiness({ ...view, cursor: { x: 0, y: lower } })).toBe('unknown');
});

it('holds legacy Codex Enter when the caret is not at the end of the draft', () => {
  const rows = ['› A message', '', '  GPT-6 low · Context 99% left · weekly 76% left'];
  const view: NudgeView = { rows, styled: rows.map(row => style(row)),
    cursor: { x: 2, y: 0 }, expectedDraft: 'A message', requireDraftEnd: true };
  expect(codex.nudge!.readiness(view)).not.toBe('ready');
});

it('holds an unruled Codex input when its terminal cursor is missing', () => {
  const rows = ['› ', '', '  GPT-6 low · Context 99% left · weekly 76% left'];
  expect(codex.nudge!.readiness({ rows, styled: rows.map(row => style(row)) })).toBe('unknown');
});

it('requires the latest completion for a skip-policy reminder even with the unruled Codex reader', () => {
  const rows = ['› Latest task', '• A partial answer.', '› ', '', '  GPT-6 low · Context 99% left · weekly 76% left'];
  const view = { rows, styled: rows.map(row => style(row)), cursor: { x: 2, y: 2 } };
  expect(codex.nudge!.readiness({ ...view, whenBusy: 'skip' })).toBe('busy');
});

it('keeps menu shaped Codex draft text inside the ruled input', () => {
  const view = codexScreen(80, welcome, ['  GPT-6 low · Context 99% left · weekly 76% left'], 'Which route?');
  const top = view.rows.slice(0, welcome.length + 2);
  const rows = [...top, '  1. Allow', '  2. Deny', ...view.rows.slice(welcome.length + 2)];
  expect(detectPrompt(rows.join('\n'), 'codex')).toBeNull();
});

function qoderScreen(busy: boolean, tail: string[] = []): NudgeView {
  const rule = '─'.repeat(80);
  const above = busy ? [' ⠇ Working (esc to cancel, 3s)', rule, ' Auto Shift+Tab to Accept Edits'] :
    [' ⠇ Working (esc to cancel, 3s)', ' > A quoted transcript',
      ' An example answer.', ' Auto Shift+Tab to Accept Edits'];
  const rows = [...above, rule, ' >   Type your message or @path/to/file', rule,
    ' Sample Model · default ctx ░░░░ 10% · review', ...tail];
  const at = above.length + 1;
  return { rows, viewportCols: 80, cursor: { x: 3, y: at }, whenBusy: 'queue',
    styled: rows.map((row, i) => i === at ? { text: row, spans: [
      { from: 0, to: 3, fg: null, bg: null, bold: false, dim: false, italic: false, inverse: false },
      { from: 3, to: 4, fg: '#95958f', bg: '#95958f', bold: false, dim: false, italic: false, inverse: false },
      { from: 4, to: row.length, fg: '#95958f', bg: null, bold: false, dim: false, italic: false, inverse: false },
    ] } : style(row, i === at - 1 || i === at + 1 ? '#959490' : undefined)) };
}

it('reads Qoder focused idle and busy queue through an extra model row', () => {
  expect(qoder.nudge!.readiness(qoderScreen(false, ['  1 monitor']))).toBe('ready');
  expect(qoder.nudge!.readiness(qoderScreen(true, ['  1 monitor']))).toBe('queue');
});

it('holds Qoder when a dialog replaces its focused box', () => {
  const view = qoderScreen(false, ['┌──── Access ────', '│ Choose an action']);
  expect(qoder.nudge!.readiness(view)).toBe('unknown');
});

it('holds Qoder when an approval replaces its input after a status row', () => {
  const view = qoderScreen(false, ['  1 monitor', ' Permission Required',
    '  ❯ 1. Allow once', '    2. Deny']);
  expect(qoder.nudge!.readiness(view)).toBe('unknown');
  const signature = signatures.find(item => item.name === 'qoder')!;
  expect(latestResult(view.styled!, signature)).toMatchObject({ found: false, reason: 'no-composer' });
});

it('holds Qoder when the ruled box loses its ink or caret', () => {
  const view = qoderScreen(false);
  const lower = view.rows.findIndex((row, i) => i > 0 && row.startsWith(' >   Type')) + 1;
  expect(qoder.nudge!.readiness({ ...view,
    styled: view.styled!.map((row, i) => i === lower ? style(row.text) : row) })).toBe('unknown');
  expect(qoder.nudge!.readiness({ ...view, cursor: { x: 0, y: lower } })).toBe('unknown');
});

it('rejects an old Qoder box above a newer turn', () => {
  const view = qoderScreen(false, [' > A newer request']);
  expect(qoder.nudge!.readiness(view)).toBe('unknown');
  const signature = signatures.find(item => item.name === 'qoder')!;
  expect(latestResult(view.styled!, signature)).toMatchObject({ found: false, reason: 'no-composer' });
});

it('holds a quoted Qoder marker without painted input rules', () => {
  const rows = [' > A quoted line', '   1. An example option', ' Sample Model · default ctx ░░░░ 10% · review'];
  const view: NudgeView = { rows, styled: rows.map(row => style(row)), cursor: { x: 3, y: 1 } };
  expect(qoder.nudge!.inputProof!(view).span).toBeUndefined();
  expect(qoder.nudge!.readiness(view)).not.toBe('ready');
});

it('keeps menu shaped Qoder draft text inside its ruled input', () => {
  const view = qoderScreen(false, ['  1 monitor']);
  const at = view.rows.findIndex(row => row.startsWith(' >   Type'));
  const rows = [...view.rows.slice(0, at), ' > Which route?', '   1. Allow', '   2. Deny', ...view.rows.slice(at + 1)];
  expect(detectPrompt(rows.join('\n'), 'qoder')).toBeNull();
});

it('holds a Codex running turn when its work row disappears during a repaint', () => {
  const view = codexScreen(80, ['› Earlier request', '• An answer still streaming.'], ['  1 monitor']);
  expect(codex.nudge!.readiness({ ...view, mailbox: true, runningTurn: true })).not.toBe('ready');
  expect(codex.nudge!.readiness({ ...view, mailbox: true, runningTurn: true, whenBusy: 'skip' })).toBe('busy');
});

it('releases a running Codex turn only for the latest dim completion above the full editor', () => {
  const read = (history: string[]) => codex.nudge!.readiness({ ...codexScreen(80, history, []),
    mailbox: true, runningTurn: true, whenBusy: 'skip' });
  expect(read([...completed, '› Next request', '• An answer.'])).toBe('busy');
  expect(read([...completed, '• Working (1s • esc to interrupt)'])).toBe('busy');
  expect(read(completed)).toBe('ready');
});

it('waits for both Codex rules to return before releasing a running turn', () => {
  const rows = ['› Latest request', '  Worked for 3s', '› My notes', '', '  GPT-6 low · Context 99% left · weekly 76% left'];
  const styled = rows.map((text, i) => ({ text, spans: [{ ...style(text, 'p0').spans[0]!, dim: i === 1 }] }));
  const view = { rows, styled, cursor: { x: 10, y: 2 }, runningTurn: true, mailbox: true, expectedDraft: 'My notes' };
  expect(codex.nudge!.readiness(view)).toBe('busy');
  expect(codex.nudge!.stagedDraft!(view, 'My notes')).toBeUndefined();
});

it('checks current Codex work and the queue hint on the exact staged draft', () => {
  const line = 'A queued message';
  const view = codexScreen(80, ['› Earlier request', '• An answer still streaming.'],
    ['  1 monitor'], line);
  expect(codex.nudge!.stagedDraft!({ ...view, runningTurn: true }, line)).toBe('idle');
  expect(codex.nudge!.stagedDraft!(view, line + ' more')).toBeUndefined();
  const working = ['› Latest request', '• Working (3s • esc to interrupt)'];
  expect(codex.nudge!.stagedDraft!(codexScreen(80, working, [], line), line)).toBe('clear');
  expect(codex.nudge!.stagedDraft!(codexScreen(80, [], ['  tab to queue message'], line), line)).toBe('queue');
  const done = codexScreen(80, [...completed], ['  1 monitor'], line);
  expect(codex.nudge!.stagedDraft!(done, line)).toBe('idle');
});

it('checks every editable row for a Qoder draft', () => {
  const view = qoderScreen(false);
  const at = view.rows.findIndex(row => row.startsWith(' >   Type'));
  const rows = [...view.rows.slice(0, at), ' > A message', '   Someone else wrote this', ...view.rows.slice(at + 1)];
  const styled = rows.map((row, i) => style(row, i === at - 1 || i === at + 2 ? '#959490' : '#eeeeeb'));
  const draft = { ...view, rows, styled, cursor: { x: 12, y: at }, expectedDraft: 'A message', requireDraftEnd: true };
  expect(qoder.nudge!.readiness(draft)).not.toBe('ready');
});

it('honours the Qoder busy policy for an exact draft', () => {
  const busy = qoderScreen(true);
  const typed = busy.rows.map(row => row.startsWith(' >   Type') ? ' > A message' : row);
  const typedAt = typed.findIndex(row => row === ' > A message');
  expect(qoder.nudge!.readiness({ ...busy, rows: typed,
    styled: busy.styled!.map((row, i) => i === typedAt ? style(typed[i]!, '#eeeeeb') : row),
    cursor: { x: 12, y: typedAt }, expectedDraft: 'A message', whenBusy: 'skip' })).not.toBe('ready');
});

it('accepts a complete Qoder draft wrapped at its measured width', () => {
  const view = qoderScreen(false);
  const at = view.rows.findIndex(row => row.startsWith(' >   Type'));
  const expectedDraft = 'a'.repeat(74) + 'b';
  const rows = [...view.rows.slice(0, at), ' > ' + 'a'.repeat(74), '   b', ...view.rows.slice(at + 1)];
  const styled = rows.map((row, i) => style(row, i === at - 1 || i === at + 2 ? '#959490' : '#eeeeeb'));
  expect(qoder.nudge!.readiness({ ...view, rows, styled, cursor: { x: 4, y: at + 1 },
    expectedDraft, requireDraftEnd: true })).toBe('ready');
});

it('rejects a Qoder draft painted in placeholder ink', () => {
  const view = qoderScreen(false);
  const at = view.rows.findIndex(row => row.startsWith(' >   Type'));
  const rows = view.rows.map((row, i) => i === at ? ' > A message' : row);
  const styled = view.styled!.map((row, i) => i === at ? style(rows[i]!, '#95958f') : row);
  expect(qoder.nudge!.readiness({ ...view, rows, styled, cursor: { x: 12, y: at },
    expectedDraft: 'A message' })).not.toBe('ready');
});

it.each([['plain', false], ['titled', true]] as const)('keeps a Qoder suggestion with a painted caret in a %s frame', async (_layout, titled) => {
  const renderer = new ScreenRenderer({ cols: 80, rows: 24 });
  const rule = '\x1b[38;2;149;148;144m' + '─'.repeat(80) + '\x1b[0m';
  const title = '─'.repeat(63) + ' colour notes ' + '─'.repeat(3);
  const suggestion = '\x1b[38;2;0;0;0;48;2;149;149;143mL\x1b[0m' +
    '\x1b[38;2;149;149;143mist the colours\x1b[0m';
  await renderer.write([' ▪ A finished answer.', rule, ' Default Shift+Tab to Accept Edits',
    titled ? title : rule, ' > ' + suggestion, rule, '  1 monitor'].join('\r\n') + '\x1b[24;80H');
  const styled = renderer.styledLines({ last: 2000 }).lines;
  const view = { rows: styled.map(line => line.text), styled, viewportRows: 24, viewportCols: 80,
    cursor: renderer.cursor, cursorHidden: true,
    untrimmedRow: (y: number, includeUnderline?: boolean) => renderer.untrimmedRow(y, includeUnderline) };
  expect(qoder.nudge!.readiness(view)).toEqual({ suggestion: ' > List the colours' });
  await renderer.dispose();
});

it('holds Qoder when the upper frame disappears', () => {
  const view = qoderScreen(false);
  const at = view.rows.findIndex(row => row.startsWith(' >   Type'));
  const rows = view.rows.map((row, i) => i === at - 1 ? '' : row);
  expect(qoder.nudge!.readiness({ ...view, rows,
    styled: view.styled!.map((row, i) => i === at - 1 ? style('') : row) })).not.toBe('ready');
});

it('holds Qoder when a shortened title cannot prove its upper frame', () => {
  const title = '─'.repeat(63) + ' colour notes ─';
  const rule = '─'.repeat(80);
  const rows = [' Default Shift+Tab to Accept Edits', title,
    ' >   Type your message or @path/to/file', rule,
    ' Example Model · High · ctx ░░░░░░░░░░ 2% · quiz'];
  const styled = rows.map((row, i) => i === 2 ? {
    text: row, spans: [
      { from: 0, to: 3, fg: null, bg: null, bold: false, dim: false, italic: false, inverse: false },
      { from: 3, to: row.length, fg: '#95958f', bg: null, bold: false, dim: false, italic: false, inverse: false },
    ],
  } : style(row, i === 3 ? '#959490' : undefined));
  expect(qoder.nudge!.readiness({ rows, styled, cursor: { x: 3, y: 2 }, viewportCols: 80 })).toBe('unknown');
});

it('proves the measured titled Qoder frame before reading its input', () => {
  const view = qoderScreen(false);
  const at = view.rows.findIndex(row => row.startsWith(' >   Type'));
  const title = '─'.repeat(63) + ' colour notes ' + '─'.repeat(3);
  const rows = view.rows.map((row, i) => i === at - 1 ? title : row);
  const styled = view.styled!.map((row, i) => i === at - 1 ? style(title) : row);
  expect(qoder.nudge!.inputProof!({ ...view, rows, styled }).span).toBeDefined();
});

it('preserves a live chooser inside apparent editor geometry', () => {
  const view = codexScreen(80, welcome, ['  1 monitor']);
  const first = welcome.length + 1;
  const rows = [...view.rows.slice(0, first), '› Which route?', '› 1. Allow', '  2. Deny',
    ...view.rows.slice(first + 1)];
  expect(detectPrompt(rows.join('\n'), 'codex')?.options).toHaveLength(2);
});

it('preserves an ordinary numbered chooser during a Codex redraw', () => {
  const view = codexScreen(80, welcome, []);
  const first = welcome.length + 1;
  const rows = [...view.rows.slice(0, first), '› Which route?', '  1. Allow', '  2. Deny',
    view.rows[first + 1]!];
  expect(detectPrompt(rows.join('\n'), 'codex')?.options).toHaveLength(2);
});

it('preserves a selected Qoder chooser inside apparent editor geometry', () => {
  const view = qoderScreen(false);
  const at = view.rows.findIndex(row => row.startsWith(' >   Type'));
  const rows = [...view.rows.slice(0, at), ' > Which route?', '  ❯ 1. Allow',
    '    2. Deny', ...view.rows.slice(at + 1)];
  expect(detectPrompt(rows.join('\n'), 'qoder')?.options).toHaveLength(2);
});

it.each([80, 112])('reads an empty Codex box after the renderer trims its marker at %i columns', async cols => {
  const renderer = new ScreenRenderer({ cols, rows: 12 });
  const rule = '\x1b[38;2;128;128;128m' + '─'.repeat(cols) + '\x1b[0m';
  await renderer.write([...welcome, rule, '› ', rule, '  1 monitor'].join('\r\n') +
    `\x1b[${welcome.length + 2};3H`);
  const styled = renderer.styledLines({ last: 2000 }).lines;
  const view = { rows: styled.map(line => line.text), styled, cursor: renderer.cursor, viewportCols: cols,
    untrimmedRow: (y: number) => renderer.untrimmedRow(y) };
  expect(view.rows[welcome.length + 1]).toBe('›');
  expect(codex.nudge!.readiness({ ...view, mailbox: true })).toBe('ready');
  await renderer.dispose();
});

it('reads the result beside the newest Qoder editor after an older frame', () => {
  const rule = '─'.repeat(80);
  const title = '─'.repeat(63) + ' colour notes ' + '─'.repeat(3);
  const rows = [rule, ' >   Type your message or @path/to/file', rule,
    ' > List the colours', ' ▪ Blue and green.', title,
    ' >   Type your message or @path/to/file', rule, '  1 monitor'];
  const styled = rows.map((row, i) => style(row, [0, 2, 7].includes(i) ? '#959490' :
    i === 4 ? '#eeeeeb' : [1, 6].includes(i) ? '#95958f' : undefined));
  const signature = signatures.find(item => item.name === 'qoder')!;
  expect(latestResult(styled, signature)).toMatchObject({ found: true, answer: [' ▪ Blue and green.'] });
});

it('holds a Codex editor when its upper rule is missing but its lower rule survives', () => {
  const history = ['› Earlier request', '• An example answer.', '  Worked for 2s • 00:02'];
  const view = codexScreen(80, history, ['  GPT-6 low · Context 99% left · weekly 76% left']);
  const top = history.length;
  const rows = [...view.rows.map((row, i) => i === top ? '' : row)];
  const styled = [...view.styled!.map((row, i) => i === top ? style('') : row)];
  rows[top + 1] = '› Ask Codex to do anything';
  styled[top + 1] = { text: rows[top + 1]!, spans: [{ ...style(rows[top + 1]!, 'p0').spans[0]!, dim: true }] };
  rows.splice(top + 3, 0, '');
  styled.splice(top + 3, 0, style(''));
  expect(codex.nudge!.inputProof!({ ...view, rows, styled }).reason).toBe('frame');
  expect(codex.nudge!.readiness({ ...view, rows, styled, mailbox: true })).not.toBe('ready');
  const draftRows = [...rows];
  draftRows[top + 1] = '› A message';
  const draftStyled = [...styled];
  draftStyled[top + 1] = { text: draftRows[top + 1]!,
    spans: [{ ...style(draftRows[top + 1]!, 'p0').spans[0]!, dim: true }] };
  expect(codex.nudge!.readiness({ ...view, rows: draftRows, styled: draftStyled,
    cursor: { x: draftRows[top + 1]!.length, y: top + 1 }, expectedDraft: 'A message',
    requireDraftEnd: true })).not.toBe('ready');
});

it('holds a Codex bare marker when an editable non-breaking space occupies its first cell', async () => {
  const renderer = new ScreenRenderer({ cols: 80, rows: 12 });
  const rule = '\x1b[38;2;128;128;128m' + '─'.repeat(80) + '\x1b[0m';
  await renderer.write([...welcome, rule, '› \u00a0', rule,
    '  GPT-6 low · Context 99% left · weekly 76% left'].join('\r\n') +
    `\x1b[${welcome.length + 2};3H`);
  const styled = renderer.styledLines({ last: 2000 }).lines;
  const view = { rows: styled.map(line => line.text), styled, cursor: renderer.cursor, viewportCols: 80,
    untrimmedRow: (y: number) => renderer.untrimmedRow(y) };
  expect(renderer.untrimmedRow(welcome.length + 1)!.text.slice(2, 3)).toBe('\u00a0');
  expect(codex.nudge!.readiness({ ...view, mailbox: true })).not.toBe('ready');
  expect(codex.nudge!.readiness(view)).toBe('draft');
  await renderer.dispose();
});

it('holds a Codex draft with an extra blank editable row', () => {
  const view = codexScreen(80, welcome, ['  GPT-6 low · Context 99% left · weekly 76% left'], 'A message');
  const bottom = welcome.length + 2;
  const rows = [...view.rows.slice(0, bottom), '  ', ...view.rows.slice(bottom)];
  const styled = [...view.styled!.slice(0, bottom), style('  '), ...view.styled!.slice(bottom)];
  expect(codex.nudge!.readiness({ ...view, rows, styled, expectedDraft: 'A message',
    requireDraftEnd: true })).not.toBe('ready');
});

it.each([
  { reader: claude, ink: '38;2;136;136;136', marker: '❯\u00a0' },
  { reader: muse, ink: '2;38;2;103;108;116', marker: '❯\u00a0' },
  { reader: codex, ink: '38;2;128;128;128', marker: '› ' },
  { reader: qoder, ink: '38;2;149;148;144', marker: ' > ' },
])('keeps a focused $reader.name draft with a non-breaking suffix in its frame',
  async ({ reader, ink, marker }) => {
    const renderer = new ScreenRenderer({ cols: 80, rows: 12 });
    const rule = (title = '') => '\x1b[' + ink + 'm' + title.padEnd(80, '─') + '\x1b[0m';
    const typed = reader === qoder ? '\x1b[38;2;238;238;235mA message\x1b[0m' : 'A message';
    const history = reader === codex ? welcome : [];
    const row = history.length + 1;
    const end = marker.length + 'A message'.length;
    await renderer.write([...history, rule(reader === muse ? '── Voice input (Alt+V to start) ' : ''),
      marker + typed + '\u00a0', rule()].join('\r\n') + '\x1b[' + (row + 1) + ';' + (end + 1) + 'H');
    const styled = renderer.styledLines({ last: 2000 }).lines;
    const view = { rows: styled.map(line => line.text), styled, cursor: renderer.cursor, viewportCols: 80,
      untrimmedRow: (y: number) => renderer.untrimmedRow(y), viewportRows: 12, unchangedMs: 2000 };
    expect(renderer.untrimmedRow(row)!.text[end]).toBe('\u00a0');
    expect(reader.nudge!.readiness({ ...view, expectedDraft: 'A message', requireDraftEnd: true })).not.toBe('ready');
    expect(nudgeVerdict(reader, { ...view, cursor: { x: end + 1, y: row } })).toEqual({ ready: false, reason: 'draft' });
    expect(reader.nudge!.inputProof!(view).span?.occupied).toBe(true);
    if (reader === codex) {
      expect(matchBox(view, 'A message', null)).toBe(false);
      expect(codex.nudge!.stagedDraft!(view, 'A message')).toBeUndefined();
    }
    if (reader === claude) {
      expect(claude.nudge!.ownsMailDraft!(view, 'A message')).toBe(false);
      expect(claude.nudge!.retainedDraft!(view, 'A message')).toBeUndefined();
    }
    await renderer.dispose();
  });

it('reports a focused, occupied Qoder editor as a draft', () => {
  const view = qoderScreen(false);
  const at = view.rows.findIndex(row => row.startsWith(' >   Type'));
  const rows = view.rows.map((row, i) => i === at ? ' > A message' : row);
  const styled = view.styled!.map((row, i) => i === at ? style(rows[i]!, '#eeeeeb') : row);
  expect(qoder.nudge!.inputProof!({ ...view, rows, styled, cursor: { x: 12, y: at } }).span).toBeDefined();
  expect(qoder.nudge!.readiness({ ...view, rows, styled, cursor: { x: 12, y: at } })).toBe('draft');
});

it('accepts a single painted Qoder caret spanning a combined grapheme', async () => {
  const renderer = new ScreenRenderer({ cols: 80, rows: 24 });
  const rule = '\x1b[38;2;149;148;144m' + '─'.repeat(80) + '\x1b[0m';
  const suggestion = '\x1b[38;2;0;0;0;48;2;149;149;143mL\u0301\x1b[0m' +
    '\x1b[38;2;149;149;143mist the colours\x1b[0m';
  await renderer.write([' ▪ A finished answer.', rule, ' Default Shift+Tab to Accept Edits',
    rule, ' > ' + suggestion, rule, '  1 monitor'].join('\r\n') + '\x1b[24;80H');
  const styled = renderer.styledLines({ last: 2000 }).lines;
  const view = { rows: styled.map(line => line.text), styled, viewportRows: 24, viewportCols: 80,
    cursor: renderer.cursor, cursorHidden: true,
    untrimmedRow: (y: number, includeUnderline?: boolean) => renderer.untrimmedRow(y, includeUnderline) };
  expect(qoder.nudge!.readiness(view)).toEqual({ suggestion: ' > L\u0301ist the colours' });
  await renderer.dispose();
});

it('reads a Qoder answer beside a title with mixed measured rule ink', () => {
  const rule = '─'.repeat(80);
  const title = '─'.repeat(63) + ' colour notes ' + '─'.repeat(3);
  const rows = [rule, ' > First request', rule, ' ▪ First answer.', rule,
    ' > Second request', rule, ' ▪ Second answer.', title,
    ' >   Type your message or @path/to/file', rule, '  1 monitor'];
  const styled: StyledLine[] = rows.map((row, i) => style(row, [0, 2, 4, 6, 10].includes(i) ? '#959490' :
    i === 7 ? '#eeeeeb' : i === 9 ? '#95958f' : undefined));
  styled[8] = { text: title, spans: [
    { from: 0, to: 12, fg: '#959490', bg: null, bold: false, dim: false, italic: false, inverse: false },
    { from: 12, to: title.length, fg: null, bg: null, bold: false, dim: false, italic: false, inverse: false },
  ] };
  const view = { rows, styled, cursor: { x: 3, y: 9 }, viewportCols: 80 };
  expect(qoder.nudge!.inputProof!(view).span).toBeDefined();
  const signature = signatures.find(item => item.name === 'qoder')!;
  expect(latestResult(styled, signature)).toMatchObject({ found: true, answer: [' ▪ Second answer.'] });
});

it('preserves a live letter chooser inside apparent Codex editor geometry', () => {
  const view = codexScreen(80, welcome, []);
  const first = welcome.length + 1;
  const rows = [...view.rows.slice(0, first), '› Which route?', '  [A] Allow', '  [D] Deny',
    view.rows[first + 1]!];
  expect(detectPrompt(rows.join('\n'), 'codex')?.options).toHaveLength(2);
});
