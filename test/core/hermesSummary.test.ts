import { stripVTControlCharacters } from 'node:util';
import { expect, it } from 'vitest';
import { hermes } from '../../src/agents/hermes/index.js';
import { buildNudge } from '../../src/core/mailbox.js';
import { nudgeVerdict } from '../../src/core/nudge.js';
import { hideReasoning, latestResult, signatureFor } from '../../src/core/reasoning.js';
import { ScreenRenderer } from '../../src/core/renderer.js';

const reset = '\x1b[0m';
const dim = '\x1b[2m';
const grey = '\x1b[38;2;139;134;130m';
const cream = '\x1b[38;2;255;248;220m';
const gold = '\x1b[38;2;255;191;0m';
const model = '\x1b[38;2;192;192;192m ☤ \x1b[1;38;2;255;215;0mmodel' + reset;
const hint = cream + '❯ \x1b[3;38;2;136;136;136mExplain this error and how to fix it';
const gauge = '\x1b[38;2;138;122;74m';
const usage = model + ' · 1K/1M pinned · ' + gauge + '[██░░░░░░░░]' + reset + ' 20% · ◎ 7% · ◷ 1s · ↑ 4 t/s · ';
const reportedUsage = model + ' · ~473K/1M pinned · ' + gauge + '[█████░░░░░]' + reset +
  ' ~47% · ◎ 95.7% · ◷ 18.3s · ↑ 66 t/s · ';
const clocks = '3h 5m · ⏲ 2m 7s · ✓ 9s';
const legacy = '─ 8.2s · updated 1 memory · searched 2 paths · 09:10 AM';

function reply(text: string, accent = gold) {
  const rule = accent + '─'.repeat(40);
  return [rule, accent + '\x1b[1m☤ Hermes', cream + text, rule, ''];
}

async function paint(rows: string[], cols: number, height: number, cursorX: number, expectedDraft?: string) {
  const renderer = new ScreenRenderer({ agent: 'hermes', cols, rows: height });
  try {
    await renderer.write(rows.join(reset + '\r\n') + reset + '\x1b[2A\r\x1b[' + cursorX + 'C');
    const styled = renderer.styledLines().lines;
    const view = { styled, rows: styled.map(row => row.text), cursor: renderer.cursor, viewportRows: height,
      viewportCols: cols, unchangedMs: 2000, composerUnchangedMs: 2000, expectedDraft,
      untrimmedRow: (y: number) => renderer.untrimmedRow(y) };
    const filtered = hideReasoning(styled, signatureFor('hermes')!)!;
    return { verdict: nudgeVerdict(hermes, view), visible: filtered.lines, result: latestResult(styled, signatureFor('hermes')!),
      footer: view.rows.at(-1), rows: view.rows, filtered };
  } finally { await renderer.dispose(); }
}

async function idle({ summary = legacy, times = clocks, before = reply('Synthetic answer'), cols = 132, height = 24,
  draft = '', ink = dim, clipped = false, usageRow = usage, labelled = false, review = '',
  changeFooter = (footer: string) => footer } = {}) {
  let footer = usageRow + times;
  // Hermes paints a clipped footer in a single ink to the width of the lower rule.
  if (clipped) {
    const text = stripVTControlCharacters(footer);
    cols = text.length + 1;
    footer = grey + text;
  }
  const edge = grey + '─'.repeat(cols - 1);
  const top = labelled ? grey + '─'.repeat(cols - 10) + ' \x1b[38;2;218;165;32mSample' + grey + ' ─' : edge;
  const afterSummary = review ? [review] : [];
  return paint([...before, ink + summary, ...afterSummary, top, draft ? cream + '❯ ' + reset + draft : hint,
    edge, changeFooter(footer)],
    cols, height, (draft.length + 2) % cols, draft || undefined);
}

const unknown = { ready: false, reason: 'input-box-not-found' };
const ready = { ready: true };

it.each([80, 112].flatMap(cols => [
  { cols, editor: 'empty', input: hint },
  { cols, editor: 'blank', input: cream + '❯ ' },
  { cols, editor: 'typed', input: cream + '❯ ' + reset + 'Please check the result.' },
  { cols, editor: 'wrapped', input: cream + '❯ ' + reset + 'Review the example. '.repeat(10) },
  { cols, editor: 'wrapped at the rule', input: cream + '❯ ' + reset + 'x'.repeat(cols - 3) + '\r\nMore text' },
]))('keeps the entire idle screen at $cols columns with $editor input and a clipped footer', async ({ cols, editor, input }) => {
  const fullFooter = ' ☤ Example alias · 26K/80K pinned · [███░░░░░░░] 31% · ◎ 42% · ○ cold · ' +
    '◷ 2.1s · ↑ 6 t/s · 2h 4m · ⏲ 2m 5s · ✓ 3s';
  // The clipped footer can occupy one cell fewer than the painted rules.
  // At 80 columns it ends before the frozen prompt timer.
  const footer = grey + fullFooter.slice(0, cols - 5) + '...';
  const edge = grey + '─'.repeat(cols - 1);
  const top = grey + '─'.repeat(cols - 10) + ' \x1b[38;2;218;165;32mSample' + grey + ' ─';
  const rows = [...reply('Synthetic answer'), dim + legacy, top, input, edge, footer];
  const frame = await paint(rows, cols, 26, 2);
  expect(frame.filtered).toMatchObject({ lines: frame.rows, rows: frame.rows.map((_, i) => i), hiddenLines: 0, hiddenBlocks: 0 });
  expect(frame.filtered.markers).not.toContain(true);
  if (cols === 80) expect(frame.verdict).toEqual(editor === 'empty' ? ready :
    editor === 'blank' ? unknown : { ready: false, reason: 'draft' });
  const thinking = await paint([dim + 'Synthetic reasoning', ...rows], cols, 26, 2);
  expect(thinking.filtered).toMatchObject({
    lines: ['[reasoning hidden: 1 line]', ...thinking.rows.slice(1)], hiddenLines: 1, hiddenBlocks: 1,
  });
});

it('recognises a frozen timer when the clipped footer is one cell shorter than the rules', async () => {
  const frame = await idle({ times: '3h 5m · ⏲ 17m 4s...', clipped: true,
    changeFooter: footer => footer.replace('model', 'mode') });
  expect(frame.verdict).toEqual(ready);
  expect(frame.filtered).toMatchObject({ lines: frame.rows, hiddenLines: 0, hiddenBlocks: 0 });
});

it.each([
  '─ 21m57s · read 1 file · ran 2 commands, 14 scripts · updated 2 skills · called 36 tools · 12:58 PM',
  '─ 22m46s · edited 10 files +35 -14 · read 1 file · ran 10 commands · called 1 tool · 01:56 PM',
])('recognises the reported summary %s', async summary => {
  const frame = await idle({ summary });
  expect.soft(frame.verdict).toEqual(ready);
  expect(frame.visible).toContain(summary);
  expect((await idle({ summary, ink: reset })).verdict).toEqual(unknown);
});

it.each([
  '1.1d · ⏲ 22m 45s · ✓ 4m',
  '3h 5m · ⏲ 2m 7s · ✓ 1.2d',
  '3h 5m · ⏲ 1d 2h 3m · ✓ 9s',
  '3h 5m · ⏲ 1h 2m 3s · ✓ 9s',
  '1.1d · ⏲ 1d 2h 3m · ✓ 1.2d',
])('keeps the idle frame with clocks %s', async times => {
  const frame = await idle({ times, usageRow: reportedUsage });
  expect.soft(frame.verdict).toEqual(ready);
  expect(frame.visible).toEqual(expect.arrayContaining([legacy, stripVTControlCharacters(reportedUsage) + times]));
});

it.each([
  'read 1 skill, 2 files, 1 page · ran 1 script, 2 commands',
  'updated 2 memories, 1 task list, 2 skills · listed skills 1 time',
  'searched the web 2 times · searched sessions 1 time · browsed 2 pages · delegated 1 task',
  'edited 1 file +0 -3', 'edited 2 files +3 -0',
  'called 1 tool · updated 1 skill · +1 more',
])('reads the expanded activity vocabulary in %s', async activity => {
  const summary = '─ 8.2s · ' + activity + ' · 09:10 AM';
  const frame = await idle({ summary, cols: 240 });
  expect.soft(frame.verdict).toEqual(ready);
  expect(frame.visible).toContain(summary);
});

it.each([
  'ran 0 scripts', 'updated 1 skills', 'read 2 page', 'ran 2 commands, 1 pages', 'studied 1 file',
  'edited 0 files +1 -0', 'edited 1 files +1 -0', 'edited 1 file +0 -0', 'edited 1 file +2',
])('keeps the input through an unrecognised activity %s', async activity => {
  const summary = '─ 8.2s · ' + activity + ' · 09:10 AM';
  const frame = await idle({ summary });
  expect(frame.verdict).toEqual(ready);
  expect(frame.visible).toContain(summary);
});

it.each([
  '2.0d · ⏲ 1.2d · ✓ 9s', '3h 5m · ⏲ 2m 7s · ✓ 1h 2m 3s', '3h 5m · ⏲ 2m 7s · ✓ 1d 2h 3m',
])('keeps the input through an unfamiliar clock format (%s)', async times => {
  const frame = await idle({ times });
  expect(frame.verdict).toEqual(ready);
  expect(frame.visible).toContain(frame.footer);
});

// The session age preceding the frozen prompt timer is opaque status text.
it.each([
  '1d 2h 3m · ⏲ 2m 7s · ✓ 9s',
  '1h 2m 3s · ⏲ 2m 7s · ✓ 9s',
])('accepts an alternate session age in %s', async times => {
  const frame = await idle({ times });
  expect(frame.verdict).toEqual(ready);
  expect(frame.visible).toContain(frame.footer);
});

it('uses compact age and frozen prompt clocks on clipped idle footers too', async () => {
  const frame = await idle({ times: '1.1d · ⏲ 1d 2h 3m ·...', clipped: true });
  expect.soft(frame.verdict).toEqual(ready);
  expect(frame.visible).toContain(frame.footer);
});

it('keeps the input through a compact day duration in the clipped clock', async () => {
  const frame = await idle({ times: '1.1d · ⏲ 1.2d ·...', clipped: true });
  expect(frame.verdict).toEqual(ready);
  expect(frame.visible).toContain(frame.footer);
});

it.each([
  [legacy, '3h 5m · ⏲ 15m 19s...', true, false],
  [legacy, '3h 5m · ⏲ 15m 9s...', true, true],
  ['─ 8.2s · read 1 skill · ran 2 scripts · 09:10 AM', clocks, false, true],
] as const)('keeps the idle composer with %s and %s', async (summary, times, clipped, cold) => {
  const usageRow = cold ? reportedUsage.replace('◷', '○ cold · ◷') : reportedUsage;
  const frame = await idle({ summary, usageRow, times, clipped });
  expect.soft(frame.verdict).toEqual(ready);
  expect(frame.visible.slice(-4)).toContain(frame.footer);
});

it('recognises a clipped frozen timer after a live cache status', async () => {
  const frame = await idle({ summary: '─ 6s · edited 2 files +4 -1 · ran 3 commands · called 7 tools · 03:18 PM',
    before: [dim + 'Synthetic reasoning', ...reply('Synthetic answer')],
    usageRow: reportedUsage.replace('◷', '● live 8m · ◷'), times: '4h 12m · ⏲ 37...', clipped: true, labelled: true });
  expect.soft(frame.verdict).toEqual(ready);
  expect(frame.visible.slice(-4)).toContain(frame.footer);
  expect(frame.visible).not.toContain('Synthetic reasoning');
});

it.each(['written', 'synchronised'])('reads the same answer and input after a long wrapped notification (%s)', async verb => {
  const update = Array.from({ length: 10 }, (_, i) =>
    `Skill 'longer-sample-name-for-a-skill-edit-${i}' ${verb} (references/status-indicator-example.md)`).join(' · ');
  const frame = await idle({ cols: 112, height: 26, review: '  💾 Self-improvement review: ' + update,
    usageRow: grey + ' ☤ sample · ', times: '⏲ 2m' });
  const count = frame.rows.length - frame.rows.indexOf(legacy) - 5;
  expect(count).toBe(verb === 'written' ? 9 : 10);
  expect.soft(frame.verdict).toEqual(ready);
  expect.soft(frame.visible.slice(-4)).toEqual(frame.rows.slice(-4));
  expect(frame.result).toMatchObject({ found: true, answer: ['Synthetic answer'], trailer: [legacy] });
});

it('treats a quoted summary in the answer as ordinary cream text', async () => {
  const quote = '─ 8.2s · called 1 tool · 09:10 AM';
  const frame = await idle({ before: reply('Here is the line\r\n' + quote) });
  expect.soft(frame.verdict).toEqual(ready);
  expect(frame.result).toMatchObject({ found: true, answer: ['Here is the line', quote], trailer: [legacy] });
});

it('recognises a completed frame after an applied skill creation in a wrapped notification', async () => {
  const review = "  💾 Self-improvement review: Skill 'synthetic-first' patched · Skill 'synthetic-second' created · " +
    "Skill 'synthetic-third' patched";
  const frame = await idle({ review, usageRow: reportedUsage.replace('◷', '● live 8m · ◷'),
    times: '4h 12m · ⏲ 37...', clipped: true });
  expect.soft(frame.verdict).toEqual(ready);
  expect(frame.visible.slice(-4)).toContain(frame.footer);
  expect(frame.visible.join('\n')).not.toContain('synthetic-second');
});

it.each([false, true])('treats variable footer fields as opaque with clipping set to %s', async clipped => {
  const usageRow = model.replace('mmodel', 'mExample alias') + ' · Context estimate · ' +
    '\x1b[1;38;2;255;140;0m[█████████░]' + reset + ' · Extra status · ';
  const frame = await idle({ usageRow, times: clipped ? '⏲ 1...' : '⏲ 1m · ✓ 5s', clipped });
  expect.soft(frame.verdict).toEqual(ready);
  expect(frame.visible).toContain(frame.footer);
});

// Optional cache labels are opaque status text.
it('accepts an unfamiliar cache label with a valid clipped frozen clock', async () => {
  const frame = await idle({ usageRow: reportedUsage.replace('◷', '○ cool · ◷'),
    times: '3h 5m · ⏲ 15m 19s...', clipped: true });
  expect(frame.verdict).toEqual(ready);
  expect(frame.visible).toContain(frame.footer);
});

it.each([
  ['○ cold', '3h 5m · ⏲ 15m 69s...'],
  ['○ cold', '3h 5m · ⏱ 15m 19s...'],
  ['', '3h 5m · ⏱ 15m 19s...'],
])('uses the input frame with cache label %s and clocks %s', async (cache, times) => {
  const usageRow = cache ? reportedUsage.replace('◷', cache + ' · ◷') : usage;
  const frame = await idle({ usageRow, times, clipped: true });
  expect(frame.verdict).toEqual(times.includes('⏱') ? unknown : ready);
  if (times.includes('⏱')) expect(frame.visible).not.toContain(frame.footer);
  else expect(frame.visible).toContain(frame.footer);
});

it.each([
  '⏲...', '⏲ 8m...', '⏲ 1h 2m 3...', '⏲ 1d 2h 3...', '⏲ 2s · ✓ 3...',
])('keeps the idle frame when a valid frozen clock is clipped as %s', async times => {
  const frame = await idle({ times, clipped: true });
  expect(frame.verdict).toEqual(ready);
  expect(frame.visible).toContain(frame.footer);
});

it.each([
  ['Hermes glyph', (footer: string) => footer.replace('☤', '?')],
  ['gauge', (footer: string) => footer.replace('░', '?')],
  ['frozen clock marker', (footer: string) => footer.replace('⏲', '⏱')],
  ['ellipsis', (footer: string) => footer.replace(/\.\.\.$/u, '???')],
  ['grey paint', (footer: string) => footer.replace(grey, reset)],
  ['width', (footer: string) => footer.replace('model', 'mod')],
] as const)('checks the clipped status structure when its %s changes', async (field, changeFooter) => {
  const frame = await idle({ times: '3h 5m · ⏲ 15m 19s...', clipped: true, changeFooter });
  const structural = field === 'Hermes glyph' || field === 'frozen clock marker' || field === 'grey paint';
  expect(frame.verdict).toEqual(structural ? unknown : ready);
  if (structural) expect(frame.visible).not.toContain(frame.footer);
  else expect(frame.visible).toContain(frame.footer);
});

it.each([false, true])('hides a lookalike composer without a painted Hermes completion or chrome (clock clipped: %s)', async clockClipped => {
  const cols = 96;
  const edge = grey + '─'.repeat(cols - 1);
  const start = ' ☤ Example model · [███░░░░░░░] · ';
  const end = clockClipped ? '...' : ' · ⏲ 1...';
  const footer = start + 'x'.repeat(cols - 1 - start.length - end.length) + end;
  for (const [summaryInk, footerInk, prompt] of [
    [reset, grey, hint], [dim, reset, hint], [dim, grey, cream + '❯ ' + reset + dim + 'Synthetic reasoning'],
  ] as const) {
    const frame = await paint([summaryInk + legacy, edge, prompt, edge, footerInk + footer], cols, 7, 2);
    expect(frame.verdict).toEqual(unknown);
    expect(frame.visible).not.toContain(footer);
    expect(frame.visible).not.toContain(stripVTControlCharacters(prompt));
  }
});

it('keeps the summary ready when the transcript rule has scrolled out at 132 by 5', async () => {
  const frame = await idle({ height: 5 });
  expect(frame.verdict).toEqual(ready);
  expect(frame.visible).toContain(legacy);
});

it('recognises the empty composer and exact wrapped three-message draft at 105 by 7', async () => {
  const draft = buildNudge(['m-one', 'm-two', 'm-three'].map(id => ({ id, from: { id: 'parent', name: 'sender' } })));
  expect(draft.length).toBeGreaterThan(105);
  for (const body of ['', draft]) {
    const frame = await idle({ cols: 105, height: 7, draft: body });
    expect(frame.verdict).toEqual(ready);
    expect(frame.visible).toContain(legacy);
  }
});

it.each([
  ['post-stream addition', [...reply('Synthetic answer'), 'Synthetic post-stream addition']],
  ['alternate accent', reply('Synthetic answer', '\x1b[38;2;255;153;0m')],
])('keeps the verdict and summary after a %s', async (_, before) => {
  const frame = await idle({ before });
  expect(frame.verdict).toEqual(ready);
  expect(frame.visible).toContain(legacy);
});

it.each([1, 2, 3, 4, 5, 6, 0])('keeps the legacy summary with max_segments=%i', async limit => {
  const groups = ['edited 1 file', 'read 1 file', 'ran 1 command', 'updated 1 memory', 'searched 1 path', 'called 1 tool'];
  const count = limit || groups.length;
  const parts = groups.slice(0, count);
  if (count < groups.length) parts.push('+' + (groups.length - count) + ' more');
  const summary = '─ 8.2s · ' + parts.join(' · ') + ' · 09:10 AM';
  const frame = await idle({ summary, cols: 240 });
  expect(frame.verdict).toEqual(ready);
  expect(frame.visible).toContain(summary);
});

it('keeps earlier-turn summaries and legacy counts visible', async () => {
  const earlier = '─ 8.2s · updated 0 memory · 09:00 AM';
  const rule = gold + '─'.repeat(40);
  const before = [...reply('First answer'), dim + earlier, '', rule,
    gold + '\x1b[1m❯ ' + reset + '\x1b[1mSecond question', rule, '', ...reply('Second answer')];
  const frame = await idle({ before });
  expect(frame.verdict).toEqual(ready);
  expect(frame.visible).toEqual(expect.arrayContaining(['First answer', earlier, 'Second answer', legacy]));
  expect((await idle({ summary: earlier })).verdict).toEqual(ready);
});

it.each(['running', 'running draft', 'welcome'])('accepts a session age in days on the %s frame', async state => {
  const edge = grey + '─'.repeat(131);
  const spinner = grey + '── \x1b[1;38;2;255;191;0m⠹ ' + reset + 'Reading ───';
  const busy = state !== 'welcome';
  const draft = state === 'running draft';
  const input = busy ? '\x1b[3;38;2;184;134;11m☤ ❯ ' +
    (draft ? reset + 'sample' : 'type to redirect this turn · Tab queues it for after') : hint;
  for (const age of ['5m', '1.2d']) {
    const footer = busy ? usage + age + ' · ⏱ 2m 7s' : model + ' · ctx -- · ' + gauge + '[░░░░░░░░░░]' +
      reset + ' -- · ' + age + ' · ⏲ 0s · test  / commands · @ files · ! shell';
    const frame = await paint(['Synthetic transcript', busy ? spinner : edge, input, edge, footer], 132, 24,
      draft ? 10 : busy ? 4 : 2);
    expect(frame.verdict).toEqual(draft ? { ready: false, reason: 'busy' } : busy ? { ready: true, queued: true } : ready);
  }
});
