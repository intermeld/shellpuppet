import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildNudgeBatch } from '../../src/core/mailbox.js';
import { composerVisible, readClaudeInput, readiness } from '../../src/agents/claude/nudge.js';
import { recordedSession } from './recorded-nudge.js';

const batch = buildNudgeBatch([{ id: 'm1', from: { id: 's1', name: 'reviewer' } }]);
const mode = '  ⏵⏵ auto mode on · esc to interrupt';
const statusCases = [
  { name: 'no configured status line', rows: [] },
  { name: 'model and percentage', rows: ['  Opus 5 █████░░░░░ 50%'] },
  { name: 'text after the percentage', rows: ['  Opus 5 █████░░░░░ 50% (50k/100k)'] },
  { name: 'two status rows', rows: ['  Project example', '  Context 50% · 50k tokens'] },
  { name: 'blank status row', rows: ['', '  Project example'] },
  { name: 'no context bar', rows: ['  Project example · 50%'] },
  { name: 'non-English and emoji', rows: ['  📁 ejemplo · listo'] },
  { name: 'status text with a prompt marker', rows: ['  Project example', '❯ status output'] },
  { name: 'coloured gauge', rows: ['\x1b[48;2;80;80;80m  Context ███░ 50%\x1b[0m'] },
] as const;

function screen(cols: number, body: string, status: readonly string[], busy: boolean, update = false, footer = mode) {
  const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(cols) + '\x1b[0m';
  const top = update ? ['  Update available: run /update'] : [];
  const before = [...top, ...(busy ? ['✻ Thinking… (3s)'] : [])];
  const pieces = [''];
  for (const word of body.split(' ')) {
    const last = pieces.length - 1;
    if (pieces[last] && pieces[last].length + 1 + word.length > cols - 4) pieces.push(word);
    else pieces[last] += (pieces[last] ? ' ' : '') + word;
  }
  const input = pieces.map((piece, i) => ((i ? '  ' : '❯\u00a0') + piece).padEnd(cols)).join('');
  const below = [...status, ...(footer ? [footer] : [])];
  const cursor = `\x1b[${before.length + pieces.length + 1};${3 + pieces.at(-1)!.length}H`;
  return '\x1b[2J\x1b[H' + (before.length ? before.join('\r\n') + '\r\n' : '') +
    rule + input + rule + (below.length ? '\r\n' + below.join('\r\n') : '') + cursor;
}

beforeEach(() => vi.useFakeTimers({ now: 60_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }));
afterEach(() => vi.useRealTimers());

async function advance<T>(promise: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(6000);
  return promise;
}

const deliveries = [80, 112, 181].flatMap(cols => statusCases.flatMap(status =>
  [false, true].map(busy => ({ cols, status, busy,
    name: `${cols} columns, ${status.name}, ${busy ? 'busy' : 'idle'}` }))));

it.each(deliveries)('delivers with $name', async ({ cols, status, busy }) => {
  const f = recordedSession('claude', { cols, rows: 24 });
  f.bytes(screen(cols, '', [], false));
  await advance(f.session.snapshot());
  f.observed.write = data => {
    if (data === batch.line) f.bytes(screen(cols, batch.line, status.rows, busy, true));
    if (data === '\r') f.readInbox(batch.ids);
  };
  f.bytes(screen(cols, '', status.rows, busy, true));
  await advance(f.session.snapshot());
  const view = f.session['nudgeView']();
  expect(readiness(view)).toBe(busy ? 'queue' : 'ready');
  expect(composerVisible(view)).toBe(true);
  f.session.nudgeState(f.session.lastChangeAt(), undefined, true);
  const result = await advance(f.session.deliverMailNudge(batch, () => f.session.lastChangeAt() + 2000));
  expect(result).toMatchObject({ outcome: 'sent' });
  expect(f.writes).toEqual([batch.line, '\r']);
  await f.session.kill();
});

it('holds a synthetic two-choice list below an otherwise focused Claude editor', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 24 });
  f.bytes(screen(120, '', ['> Proceed', '  Go back'], false));
  await advance(f.session.snapshot());
  expect(readClaudeInput(f.session['nudgeView']()).reason).toBe('competing-widget');
  const result = await advance(f.session.deliverMailNudge(batch, () => f.session.lastChangeAt() + 2000));
  expect(result.outcome).not.toBe('sent');
  expect(f.writes).toEqual([]);
  await f.session.kill();
});

const withoutMode = [80, 112, 181].flatMap(cols => [false, true].map(busy => ({ cols, busy,
  name: `${cols} columns, ${busy ? 'busy' : 'idle'}` })));

it.each(withoutMode)('delivers status output without a built-in mode row at $name', async ({ cols, busy }) => {
  const f = recordedSession('claude', { cols, rows: 24 });
  const status = ['  beliebig 🧭', '  arbitrary second row'];
  f.bytes(screen(cols, '', [], false));
  await advance(f.session.snapshot());
  f.observed.write = data => {
    if (data === batch.line) f.bytes(screen(cols, batch.line, status, busy, false, ''));
    if (data === '\r') f.readInbox(batch.ids);
  };
  f.bytes(screen(cols, '', status, busy, false, ''));
  await advance(f.session.snapshot());
  expect(readiness(f.session['nudgeView']())).toBe(busy ? 'queue' : 'ready');
  f.session.nudgeState(f.session.lastChangeAt(), undefined, true);
  const result = await advance(f.session.deliverMailNudge(batch, () => f.session.lastChangeAt() + 2000));
  expect(result).toMatchObject({ outcome: 'sent' });
  expect(f.writes).toEqual([batch.line, '\r']);
});

const builtInFooters = [
  { name: 'extended mode with PR and shell count', line: '  ⏵⏵ auto mode on · PR #27 · 2 shells' },
  { name: 'accept edits mode', line: '  ⏵⏵ accept edits on (shift+tab to cycle)' },
  { name: 'bypass permissions mode', line: '  ⏵⏵ bypass permissions on' },
  { name: "don't ask mode", line: "  ⏵⏵ don't ask on" },
  { name: 'plan mode', line: '  ⏸ plan mode on' },
  { name: 'manual mode', line: '  ⏸ manual mode on' },
  { name: 'Vim insert mode', line: '  -- INSERT -- ⏵⏵ auto mode on' },
  { name: 'shortcuts hint', line: '  ? for shortcuts' },
  { name: 'agents and shortcuts hints', line: '  ← for agents · ? for shortcuts' },
  { name: 'one background task', line: '  1 background task' },
  { name: 'several background tasks', line: '  2 background tasks' },
] as const;

const afterFooter = [80, 112, 181].flatMap(cols => builtInFooters.flatMap(footer =>
  [false, true].map(busy => ({ cols, footer, busy,
    name: `${cols} columns, ${footer.name}, ${busy ? 'busy' : 'idle'}` }))));

it.each(afterFooter)('holds a row after the built-in footer before paste at $name', async ({ cols, footer, busy }) => {
  const status = ['  Project example'];
  const withChoice = footer.line + '\r\n  Choose a template';
  const beforePaste = recordedSession('claude', { cols, rows: 24 });
  beforePaste.bytes(screen(cols, '', status, busy, false, withChoice));
  await advance(beforePaste.session.snapshot());
  const blocked = readiness(beforePaste.session['nudgeView']());
  expect(blocked).not.toBe('ready');
  expect(blocked).not.toBe('queue');
  beforePaste.session.nudgeState(beforePaste.session.lastChangeAt(), undefined, true);
  const beforeResult = await advance(beforePaste.session.deliverMailNudge(batch,
    () => beforePaste.session.lastChangeAt() + 2000));
  expect(beforeResult.outcome).not.toBe('sent');
  expect(beforePaste.writes).toEqual([]);
});

it.each(afterFooter)('holds a row after the built-in footer before Enter at $name', async ({ cols, footer, busy }) => {
  const status = ['  Project example'];
  const withChoice = footer.line + '\r\n  Choose a template';
  const beforeEnter = recordedSession('claude', { cols, rows: 24 });
  beforeEnter.bytes(screen(cols, '', status, busy, false, footer.line));
  await advance(beforeEnter.session.snapshot());
  beforeEnter.observed.write = data => {
    if (data === batch.line) beforeEnter.bytes(screen(cols, batch.line, status, busy, false, withChoice));
  };
  beforeEnter.session.nudgeState(beforeEnter.session.lastChangeAt(), undefined, true);
  const entered = await advance(beforeEnter.session.deliverMailNudge(batch,
    () => beforeEnter.session.lastChangeAt() + 2000));
  expect(entered.outcome).not.toBe('sent');
  expect(beforeEnter.writes).toEqual([batch.line]);
  expect(readiness({ ...beforeEnter.session['nudgeView'](), expectedDraft: batch.line,
    mailbox: true, requireDraftEnd: true })).not.toBe('ready');
});

const copiedFooterCases = builtInFooters.flatMap(footer => [false, true].map(busy => ({ footer, busy,
  name: `${footer.name}, ${busy ? 'busy' : 'idle'}` })));

it.each(copiedFooterCases)('documents the footer-copy limit before paste: $name', async ({ footer, busy }) => {
  const f = recordedSession('claude', { cols: 112, rows: 24 });
  f.bytes(screen(112, '', [footer.line, '  More status output'], busy));
  await advance(f.session.snapshot());
  const state = readiness(f.session['nudgeView']());
  expect(state).not.toBe('ready');
  expect(state).not.toBe('queue');
  f.session.nudgeState(f.session.lastChangeAt(), undefined, true);
  const result = await advance(f.session.deliverMailNudge(batch, () => f.session.lastChangeAt() + 2000));
  expect(result.outcome).not.toBe('sent');
  expect(f.writes).toEqual([]);
});

it.each(copiedFooterCases)('documents the footer-copy limit before Enter: $name', async ({ footer, busy }) => {
  const f = recordedSession('claude', { cols: 112, rows: 24 });
  f.bytes(screen(112, '', ['  Project example'], busy));
  await advance(f.session.snapshot());
  f.observed.write = data => {
    if (data === batch.line) f.bytes(screen(112, batch.line, [footer.line, '  More status output'], busy));
  };
  f.session.nudgeState(f.session.lastChangeAt(), undefined, true);
  const result = await advance(f.session.deliverMailNudge(batch, () => f.session.lastChangeAt() + 2000));
  expect(result.outcome).not.toBe('sent');
  expect(f.writes).toEqual([batch.line]);
  expect(readiness({ ...f.session['nudgeView'](), expectedDraft: batch.line,
    mailbox: true, requireDraftEnd: true })).not.toBe('ready');
});

it.each([80, 112, 181])('blocks a lookalike panel at %i columns', async cols => {
  const f = recordedSession('claude', { cols, rows: 24 });
  const rule = '─'.repeat(cols);
  f.bytes('\x1b[2J\x1b[H' + [rule, '❯\u00a0', rule, '  Select an option', '  1. Allow', '  2. Deny'].join('\r\n') + '\x1b[5;4H');
  await advance(f.session.snapshot());
  expect(readiness(f.session['nudgeView']())).not.toBe('ready');
  expect(readiness(f.session['nudgeView']())).not.toBe('queue');
});

it.each([80, 112, 181])('blocks a framed lookalike when the caret belongs to a panel at %i columns', async cols => {
  const f = recordedSession('claude', { cols, rows: 24 });
  f.bytes(screen(cols, '', ['  Select an option', '  1. Allow', '  2. Deny'], false) + '\x1b[5;4H');
  await advance(f.session.snapshot());
  expect(readiness(f.session['nudgeView']())).not.toBe('ready');
  expect(readiness({ ...f.session['nudgeView'](), mailKeySent: true })).not.toBe('ready');
});

it.each([80, 112, 181])('blocks a choice painted after the built-in mode row at %i columns', async cols => {
  const f = recordedSession('claude', { cols, rows: 24 });
  f.bytes(screen(cols, '', ['  Project example'], true, false, mode + '\r\n  Choose an option'));
  await advance(f.session.snapshot());
  expect(readiness(f.session['nudgeView']())).not.toBe('queue');
});
