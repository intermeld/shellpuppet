import { afterEach, expect, it, vi } from 'vitest';
import { agy } from '../../src/agents/agy/index.js';
import { grok } from '../../src/agents/grok/index.js';
import { latestResult, signatureFor } from '../../src/core/reasoning.js';
import { recordedSession } from '../integration/recorded-nudge.js';

const rule = '─'.repeat(80);
const hints = '  Shift+Tab:mode  │  Ctrl+x:shortcuts';
const status = '  Grok sample █░░░ 12%';
const tip = '   Tip: Press ctrl+x for shortcuts';
const complete = ['     > An earlier request', '     A sample answer.', '     Worked for 2s', ''];
const spin = '   / Thinking… 3s';

function grokView(draft = '', before = complete, after = [status, hints], inset = 0, cols = 80) {
  const label = ' Grok sample · review ─┘';
  const rows = [...before, '  ┌' + '─'.repeat(cols - 4) + '┐',
    ('  │ > ' + draft).padEnd(cols - 1 - inset) + '│', '  └' + '─'.repeat(cols - 3 - label.length) + label, ...after];
  return { rows, cursor: { x: 6 + draft.length, y: before.length + 1 }, viewportCols: cols };
}

function agyView(draft = '') {
  return { rows: [rule, ('> ' + draft).trimEnd(), rule, '? for shortcuts'],
    cursor: { x: 2 + draft.length, y: 1 }, viewportCols: 80 };
}

function paint({ rows, cursor }: ReturnType<typeof agyView>) {
  return '\x1b[2J\x1b[H' + rows.join('\r\n') + '\x1b[' + (cursor.y + 1) + ';' + (cursor.x + 1) + 'H';
}

afterEach(() => { vi.useRealTimers(); });

async function start(agent: 'agy' | 'grok', view: ReturnType<typeof agyView>) {
  vi.useFakeTimers({ toFake: ['performance', 'Date', 'setTimeout', 'clearTimeout'] });
  const f = recordedSession(agent, { cols: view.viewportCols, rows: 14 });
  f.bytes(paint(view));
  await finish(f.session.snapshot());
  f.session.nudgeState(f.session.lastChangeAt(), undefined, true);
  return f;
}

async function finish(pending: Promise<unknown>) {
  let settled = false;
  const result = pending.finally(() => { settled = true; });
  for (let i = 0; i < 80 && !settled; i++) await vi.advanceTimersByTimeAsync(250);
  if (!settled) throw new Error('The input did not settle in twenty seconds');
  await result;
}

it.each(['agy', 'grok'] as const)('%s waits for the mail body after a status repaint', async agent => {
  const view = agent === 'agy' ? agyView() : grokView();
  const f = await start(agent, view);
  f.observed.write = () => f.bytes(paint({ ...view, rows: [...view.rows, '  Background task complete'] }));
  await finish(f.session.deliverMailNudge({ ids: ['m1'], line: 'A short sample.' }, () => f.session.lastChangeAt() + 2000));
  expect(f.writes).toEqual(['A short sample.']);
});

it('withholds Grok Enter while the empty queue controls are still visible', async () => {
  const view = grokView('', [spin], [status, '  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts']);
  const f = await start('grok', view);
  f.observed.write = () => f.bytes(paint(view));
  await finish(f.session.deliverMailNudge({ ids: ['m1'], line: 'A short sample.' }, () => f.session.lastChangeAt() + 2000));
  expect(f.writes).toEqual(['A short sample.']);
});

it('queues mail behind an existing Grok item when typing changes the Enter control', async () => {
  const screen = (draft = '') => grokView(draft, [spin], [status, draft
    ? '  Enter:queue  │  Alt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+Enter:send now  │  Ctrl+x:shortcuts'
    : '  Enter:send now  │  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+b:send to bg  │  Ctrl+;:queue  │  Ctrl+x:shortcuts'], 0, 187);
  const f = await start('grok', screen());
  f.observed.write = data => f.bytes(paint(screen(data === '\r' ? '' : data)));
  await finish(f.session.deliverMailNudge({ ids: ['m1'], line: 'New mail.' }, () => f.session.lastChangeAt() + 2000));
  expect(f.writes).toEqual(['New mail.', '\r']);
});

it('requires an observed Antigravity caret even on a single line', () => {
  const { rows } = agyView('note');
  expect(agy.nudge!.readiness({ rows, expectedDraft: 'note', requireDraftEnd: true })).not.toBe('ready');
});

it('submits a single Antigravity row with its trailing space', async () => {
  const f = await start('agy', agyView());
  f.observed.write = data => f.bytes(paint(agyView(data === '\r' ? '' : data)));
  await finish(f.session.writeWithResult('note ', { submitMode: 'on' }));
  expect(f.writes).toEqual(['note ', '\r']);
});

it('waits for the newer Antigravity editor to finish painting', async () => {
  const f = await start('agy', agyView());
  const view = agyView('note');
  f.observed.write = () => f.bytes(paint({ ...view, rows: [...view.rows, rule, '>'] }));
  await finish(f.session.writeWithResult('note', { submitMode: 'on' }));
  expect(f.writes).toEqual(['note']);
});

it('rejects the right column on the wrong Antigravity row for both submission and recovery', async () => {
  const head = 'a'.repeat(78);
  const view = { ...agyView('note'), rows: [rule, '> ' + head, '  note ', rule, '? for shortcuts'] };
  const f = await start('agy', agyView());
  f.observed.write = () => f.bytes(paint(view));
  await finish(f.session.writeWithResult(head + 'note', { submitMode: 'on' }));
  expect(f.writes).toEqual([head + 'note']);
  expect(agy.nudge!.ownsMailDraft!({ ...view, rows: view.rows.map(row => row.trimEnd()),
    mailbox: true, mailBodyUncontested: true }, head + 'note')).toBe(false);
});

it.each([' b', '─'.repeat(78) + 'end'])('keeps a hard-wrapped Antigravity continuation of %s', rest => {
  const head = 'a'.repeat(78);
  const rows = [rule, '> ' + head, ...rest.match(/.{1,78}/gu)!.map(s => '  ' + s), rule, '? for shortcuts'];
  const cursor = { x: rows.at(-3)!.length, y: rows.length - 3 };
  expect(agy.nudge!.readiness({ rows, cursor, viewportCols: 80, expectedDraft: head + rest })).toBe('ready');
});

it('ignores Antigravity activity from a previous turn', () => {
  const rows = ['⣻  Working...', '> A newer request', '  Complete.', ...agyView().rows];
  expect(agy.nudge!.readiness({ rows, cursor: { x: 2, y: 4 }, whenBusy: 'queue' })).toBe('ready');
});

it('submits the line in the inset Grok welcome editor', async () => {
  const f = await start('grok', grokView('', [tip, ''], ['', ' '.repeat(64) + '[stable]']));
  const send = '  Enter:send  │  Alt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+x:shortcuts';
  f.observed.write = data => f.bytes(paint(data === '\r' ? grokView() : grokView(data, [tip, ''], ['', send], 1)));
  await finish(f.session.writeWithResult('note', { submitMode: 'on' }));
  expect(f.writes).toEqual(['note', '\r']);
});

it('accepts one spare column beside the rounded Grok editor', () => {
  for (const draft of ['', 'note']) {
    const view = grokView(draft, complete, [status, hints], 0, 127);
    const rows = view.rows.map(row => row.replace('┌', '╭').replace('┐', '╮').replace('└', '╰').replace('┘', '╯'));
    const input = { ...view, rows, expectedDraft: draft || undefined, viewportCols: 128 };
    expect(grok.nudge!.readiness(input)).toBe('ready');
    expect(grok.nudge!.readiness({ ...input, viewportCols: 133 })).not.toBe('ready');
    expect(grok.nudge!.readiness({ ...input, cursor: undefined })).not.toBe('ready');
  }
});

it('requires the Grok caret after the last character', () => {
  const view = grokView('note');
  expect(grok.nudge!.readiness({ ...view, cursor: { ...view.cursor, x: 7 }, expectedDraft: 'note' })).not.toBe('ready');
});

it.each(['Approve this action?', 'Use esc to cancel.'])('accepts a completed Grok answer quoting %s', text => {
  expect(grok.nudge!.readiness(grokView('', [complete[0]!, '     ' + text, complete[2]!]))).toBe('ready');
});

it('accepts a status after the Grok turn summary', () => {
  expect(grok.nudge!.readiness(grokView('', [...complete, '  Background tasks: 2']))).toBe('ready');
});

it('keeps a hint in the Grok draft out of busy detection', () => {
  const draft = 'Tell me how to use esc to cancel.';
  expect(grok.nudge!.readiness({ ...grokView(draft), expectedDraft: draft, whenBusy: 'skip' })).toBe('ready');
});

it.each(['agy', 'grok'] as const)('%s scans a pending transcript a bounded number of times', agent => {
  let reads = 0;
  const lines = Array.from({ length: 100 }, () => ({ get text() { reads++; return '  Progress'; }, spans: [] }));
  expect(latestResult(lines, signatureFor(agent)!).found).toBe(false);
  expect(reads).toBeLessThan(lines.length * 12);
});

function result(agent: 'agy' | 'grok', rows: string[]) {
  const lines = rows.map(text => ({ text, spans: text ? [{ from: 0, to: text.length, fg: null, bg: null,
    inverse: false, dim: false, bold: false, italic: false }] : [] }));
  return latestResult(lines, signatureFor(agent)!);
}

it.each(['answer', 'draft'])('ignores an activity label quoted in the Grok %s', where => {
  const quote = 'Explain ♦ Thinking…';
  const before = [complete[0]!, where === 'answer' ? '     ' + quote : complete[1]!, complete[2]!, ''];
  const view = grokView(where === 'draft' ? quote : '', before);
  expect(result('grok', view.rows)).toMatchObject({ found: true, answer: [before[1]] });
});

it('separates the Antigravity answer from the cron panel', () => {
  const rows = ['> A request', '  The answer.', rule, '  ● [12:03:57] cron (every minute) running', ...agyView().rows];
  expect(result('agy', rows)).toMatchObject({ found: true, answer: ['  The answer.'] });
});

it.each(['agy', 'grok'] as const)('%s excludes the entire draft from result status', agent => {
  const rows = agent === 'agy' ? ['> A request', '  An answer.', rule, '> A draft', '  more text', rule, '  Status'] :
    [...complete, '  ┌' + '─'.repeat(76) + '┐', '  │ > A draft'.padEnd(79) + '│',
      '  │   more text'.padEnd(79) + '│', '  └' + '─'.repeat(76) + '┘', '  Status'];
  expect(result(agent, rows)).toMatchObject({ found: true, status: ['  Status'] });
});

it.each(['agy', 'grok'] as const)('%s rejects conflicting rule colours', agent => {
  const view = agent === 'agy' ? agyView('note') : grokView('note');
  const styled = view.rows.map((text, y) => ({ text, spans: [{ from: 0, to: text.length,
    fg: y === view.cursor.y + 1 ? '#00aa00' : '#888888', bg: null, inverse: false, dim: false, bold: false, italic: false }] }));
  const module = agent === 'agy' ? agy : grok;
  expect(module.nudge!.readiness({ ...view, styled, expectedDraft: 'note' })).not.toBe('ready');
});
