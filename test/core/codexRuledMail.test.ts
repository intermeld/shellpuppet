import { expect, it } from 'vitest';
import { codex } from '../../src/agents/codex/index.js';
import { nudgeVerdict } from '../../src/core/nudge.js';
import type { StyledLine } from '../../src/core/renderer.js';

const ink = { bold: false, dim: false, italic: false, inverse: false, fg: null, bg: null };

function ruled(cols: number, phase: 'welcome' | 'after-turn', effort: 'low' | 'medium' | 'high' | 'xhigh',
  change: 'empty' | 'busy' | 'draft' | 'prompt' | 'streaming' | 'approval' | 'copied-footer' | 'no-trailer' = 'empty') {
  const rule = '─'.repeat(cols);
  const before = phase === 'welcome'
    ? ['  >_ OpenAI Codex (v0.174.0)', '     D:\\scratch', '  ⠟⠿⠳']
    : ['› Give a short answer', '• A short answer.',
      change === 'streaming' ? '• The first words' :
        change === 'approval' ? 'Allow this operation? (y/n)' :
          change === 'copied-footer' ? '  GPT-6-Sol high · Context 98% left · weekly 75% left' :
            change === 'no-trailer' ? '• A final answer.' :
            '  Worked for 1s • 12:00', ''];
  if (change === 'busy') before.push('• Working (2s • esc to interrupt)');
  if (change === 'prompt') before.push('› /status  show current session configuration');
  const at = before.length + 1;
  const input = change === 'draft' ? '› A person is writing' : '› Ask Codex to do anything';
  const rows = [...before, rule, input, rule];
  if (phase === 'after-turn') rows.push(`  GPT-6-Sol ${effort} · Context 98% left · weekly 75% left · Daybreak off`);
  const styled: StyledLine[] = rows.map((text, i) => ({
    text,
    wrapped: i === at || i === at + 1,
    spans: text ? [{ from: 0, to: text.length, ...ink,
      fg: text === rule ? '#808080' : null,
      dim: (i === at && change !== 'draft') || text.startsWith('  Worked for '),
      inverse: change === 'prompt' && i === at - 2,
    }] : [],
  }));
  return { rows, styled, viewportCols: cols, viewportRows: rows.length,
    cursor: { x: change === 'draft' ? input.length : 2, y: at }, unchangedMs: 2_000, mailbox: true };
}

it.each([80, 112])('accepts the synthetic ruled Codex welcome at %i columns', cols => {
  expect(nudgeVerdict(codex, ruled(cols, 'welcome', 'low'))).toEqual({ ready: true });
});

it.each([80, 112])('accepts the synthetic ruled Codex completed turn at %i columns', cols => {
  for (const effort of ['low', 'medium', 'high', 'xhigh'] as const) {
    expect(nudgeVerdict(codex, ruled(cols, 'after-turn', effort))).toEqual({ ready: true });
  }
});

it('accepts the measured optional shortcuts row after a complete model footer', () => {
  const view = ruled(112, 'after-turn', 'high');
  const hint = '  ← for agents · ? for shortcuts';
  expect(nudgeVerdict(codex, { ...view, rows: [...view.rows, hint],
    styled: [...view.styled, { text: hint, spans: [{ ...ink, from: 0, to: hint.length }] }],
    viewportRows: view.viewportRows + 1 })).toEqual({ ready: true });
});

it('holds a question painted above the welcome editor', () => {
  const view = ruled(80, 'welcome', 'low');
  const question = 'Allow this operation? (y/n)';
  const before = view.cursor.y - 1;
  const rows = [...view.rows.slice(0, before), question, ...view.rows.slice(before)];
  const styled = [...view.styled.slice(0, before),
    { text: question, spans: [{ ...ink, from: 0, to: question.length }] }, ...view.styled.slice(before)];
  expect(nudgeVerdict(codex, { ...view, rows, styled, cursor: { x: 2, y: view.cursor.y + 1 },
    viewportRows: view.viewportRows + 1 }).ready).toBe(false);
});

it.each([80, 112])('holds a running turn, a person draft and a prompt at %i columns', cols => {
  for (const change of ['busy', 'draft', 'prompt'] as const) {
    expect(nudgeVerdict(codex, ruled(cols, 'after-turn', 'high', change)).ready).toBe(false);
  }
});

it('holds an unfamiliar frame or footer', () => {
  const view = ruled(80, 'after-turn', 'high');
  const lower = view.rows.indexOf('─'.repeat(80), view.cursor.y + 1);
  const wrongInk = view.styled.map((row, i) => i === lower
    ? { ...row, spans: row.spans.map(span => ({ ...span, fg: '#ff0000' })) } : row);
  expect(nudgeVerdict(codex, { ...view, styled: wrongInk }).ready).toBe(false);
  expect(nudgeVerdict(codex, { ...view, rows: [...view.rows, 'Unknown control'],
    styled: [...view.styled, { text: 'Unknown control', spans: [] }] }).ready).toBe(false);
  expect(nudgeVerdict(codex, { ...view, rows: view.rows.slice(0, -1).concat(''),
    styled: view.styled.slice(0, -1).concat({ text: '', spans: [] }) }).ready).toBe(false);
});

const unfinished = ([80, 112] as const).flatMap(cols =>
  (['streaming', 'approval', 'copied-footer', 'no-trailer'] as const).map(change => [cols, change] as const));

it.each(unfinished)('holds an unfinished %s-column %s screen', (cols, change) => {
  expect(nudgeVerdict(codex, ruled(cols, 'after-turn', 'high', change)).ready).toBe(false);
});

it.each(unfinished)('holds an owned draft over an unfinished %s-column %s screen', (cols, change) => {
  const view = ruled(cols, 'after-turn', 'high', change);
  expect(nudgeVerdict(codex, { ...view, rows: view.rows.map((row, i) => i === view.cursor.y
    ? '› Owned text' : row), styled: view.styled.map((line, i) => i === view.cursor.y
    ? { ...line, text: '› Owned text', spans: [{ ...ink, from: 0, to: 12 }] } : line),
  cursor: { x: 12, y: view.cursor.y }, expectedDraft: 'Owned text' }).ready).toBe(false);
});

it('holds an after-turn box when the model footer is clipped', () => {
  const view = ruled(80, 'after-turn', 'high');
  expect(nudgeVerdict(codex, { ...view, rows: view.rows.slice(0, -1),
    styled: view.styled.slice(0, -1), viewportRows: view.viewportRows - 1 }).ready).toBe(false);
});

it('holds a partial lower rule', () => {
  const view = ruled(80, 'after-turn', 'high');
  const lower = view.cursor.y + 1;
  const text = '─'.repeat(79);
  const rows = view.rows.map((row, i) => i === lower ? text : row);
  const styled = view.styled.map((line, i) => i === lower
    ? { ...line, text, spans: [{ ...ink, from: 0, to: text.length, fg: '#808080' }] } : line);
  expect(nudgeVerdict(codex, { ...view, rows, styled }).ready).toBe(false);
});

const unknownFooters = ['  GPT-6-Sol high · Approve this action?',
  '  GPT-6-Sol high · Context 98% left · weekly 75% left · unfamiliar'] as const;
it.each(unknownFooters.flatMap(footer => (['empty', 'draft'] as const).map(change => [footer, change] as const)))(
  'holds unfamiliar footer %s with %s editor', (footer, change) => {
    const view = ruled(80, 'after-turn', 'high', change);
    const rows = [...view.rows.slice(0, -1), footer];
    const styled = [...view.styled.slice(0, -1), { text: footer,
      spans: [{ ...ink, from: 0, to: footer.length }] }];
    expect(nudgeVerdict(codex, { ...view, rows, styled,
      expectedDraft: change === 'draft' ? 'A person is writing' : undefined }).ready).toBe(false);
});

it.each([80, 112])('accepts only the owned draft in the ruled box at %i columns', cols => {
  const view = ruled(cols, 'after-turn', 'low', 'draft');
  const own = { ...view, expectedDraft: 'A person is writing' };
  expect(nudgeVerdict(codex, own)).toEqual({ ready: true });
  expect(nudgeVerdict(codex, { ...own, expectedDraft: 'Other words' }).ready).toBe(false);
});

it('keeps the older unframed layout working', () => {
  const rows = ['  Worked for 1s • 12:00', '› Ask Codex to do anything', '',
    '  GPT-6-Sol high · Context 98% left · weekly 75% left'];
  const styled: StyledLine[] = rows.map((text, i) => ({ text, spans: text ? [{ from: 0, to: text.length,
    ...ink, dim: i < 2 }] : [] }));
  expect(nudgeVerdict(codex, { rows, styled, viewportRows: rows.length, cursor: { x: 2, y: 1 },
    unchangedMs: 2_000, mailbox: true })).toEqual({ ready: true });
});
