import { readFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { moduleFor } from '../../src/agents/index.js';
import { nudgeVerdict } from '../../src/core/nudge.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { hideReasoning, latestResult, signatureFor } from '../../src/core/reasoning.js';
import { ScreenRenderer } from '../../src/core/renderer.js';
import type { StyledLine } from '../../src/core/renderer.js';

const renderers: ScreenRenderer[] = [];
afterEach(async () => {
  for (const renderer of renderers.splice(0)) await renderer.dispose();
});

async function frame(name: string) {
  const base = new URL('../fixtures/hermes/', import.meta.url);
  const geometry = JSON.parse(readFileSync(new URL(name + '.json', base), 'utf8')) as { cols: number; rows: number };
  const renderer = new ScreenRenderer(geometry);
  renderers.push(renderer);
  await renderer.write(readFileSync(new URL(name + '.ansi', base), 'utf8'));
  const styled = renderer.styledLines().lines;
  return { styled, rows: styled.map(line => line.text), cursor: renderer.cursor, viewportRows: geometry.rows,
    unchangedMs: 2000, composerUnchangedMs: 2000, untrimmedRow: (y: number) => renderer.untrimmedRow(y) };
}

function signature() {
  const sig = signatureFor('hermes');
  expect(sig, 'registered Hermes reader').toBeTruthy();
  return sig!;
}

function kept(styled: StyledLine[]) {
  const filtered = hideReasoning(styled, signature())!;
  return filtered.rows.filter((_row, index) => !filtered.markers[index]);
}

const hermes = moduleFor('hermes');

it('starts at the painted welcome even with a previous answer or editor in scrollback', async () => {
  const old = await frame('answered');
  const fresh = await frame('welcome');
  // The greeting alone separates the sessions even with an unfamiliar status.
  fresh.styled.at(-1)!.text = fresh.styled.at(-1)!.text.replace('ctx --', 'active');
  const visible = hideReasoning(fresh.styled, signature())!.lines;
  for (const history of [old.styled.slice(0, -4), old.styled]) {
    const lines = [...history, ...fresh.styled];
    const filtered = hideReasoning(lines, signature(), history.length)!;
    expect.soft(filtered.lines).toEqual(visible);
    expect.soft(filtered.lines).toContain(fresh.rows[30]);
    expect.soft(filtered.lines).not.toContain(fresh.rows[31]);
    expect.soft(latestResult(lines, signature())).toEqual({
      found: false, reason: 'no-answer', status: [fresh.styled.at(-1)!.text],
    });
  }
});

it('hides an unproved greeting when its ink or spacing is missing', async () => {
  const fresh = await frame('welcome');
  const changes: [number, Partial<StyledLine>][] = [[30, { spans: [] }], [32, { text: 'More text' }]];
  for (const [i, change] of changes) {
    const lines = fresh.styled.map((row, y) => y === i ? { ...row, ...change } : row);
    expect(kept(lines)).not.toContain(30);
  }
});

it('accepts a compact initial editor after plain shell output', async () => {
  const view = await frame('initial-transcript-112');
  for (const text of ['Continue? [y/N]', '❯ hermes']) {
    const styled = view.styled.map((line, y) => y === 1 ? { ...line, text } : line);
    expect(nudgeVerdict(hermes, { ...view, styled, rows: styled.map(row => row.text) })).toEqual({ ready: true });
  }
});

it.each([['question', 10], ['denied', 16], ['approval', 10]] as const)(
  'ignores an old editor in scrollback during %s', async (name, hiddenLines) => {
    const renderer = new ScreenRenderer({ cols: 105, rows: 37, agent: 'hermes' });
    renderers.push(renderer);
    const paint = (file: string) => readFileSync(new URL('../fixtures/hermes/' + file + '.ansi', import.meta.url), 'utf8');
    await renderer.write(paint('answered') + '\x1b[37;1H\x1b[0m\r\n' + paint(name));
    const { lines, firstVisible } = renderer.styledLines({ above: 400 });
    expect(firstVisible).toBe(37);
    const filtered = hideReasoning(lines, signature(), firstVisible)!;
    expect.soft(filtered.hiddenLines).toBe(hiddenLines);
    expect.soft(filtered.lines).toEqual(hideReasoning(lines.slice(firstVisible), signature())!.lines);
    expect(latestResult(renderer.styledLines({ last: 3000 }).lines, signature())).toMatchObject({
      found: false, reason: name === 'denied' ? 'busy' : 'no-composer', status: [],
    });
  });

it('limits the editor to its own rows and one status row', async () => {
  const { styled, rows } = await frame('answered');
  const { styled: busy } = await frame('busy');
  const extra = [...styled, busy[14]!];
  expect.soft(kept(extra)).not.toContain(styled.length);
  expect.soft(latestResult(extra, signature()).status).toEqual([rows.at(-1)]);
  for (const boundary of [busy[29]!, busy[30]!, busy[33]!, busy[34]!]) {
    expect.soft(latestResult([...styled, boundary], signature()).found).toBe(false);
  }
});

it('keeps a quoted duration inside dim reasoning and shows it after a reply', async () => {
  const { styled } = await frame('busy');
  const text = '─ 8.2s · studied 1 file · 09:10 AM';
  for (const index of [14, 26]) styled[index] = { ...styled[index]!, text };
  const shown = kept(styled);
  expect(shown).toContain(26);
  expect(shown.filter(i => i >= 12 && i <= 18)).toEqual([]);
});

it('recognises the idle composer after a five-row skill update at 112 by 26', async () => {
  const view = await frame('post-turn-review-112');
  expect(view.cursor).toEqual({ x: 2, y: 23 });
  expect(view.styled.slice(17, 22).map(line => !!line.wrapped)).toEqual([false, true, true, true, true]);
  expect.soft(nudgeVerdict(hermes, view)).toEqual({ ready: true });
  expect.soft(hermes?.readiness?.readyScreen?.(view.rows.join('\n'))).toBe(true);
  const filtered = hideReasoning(view.styled, signature())!;
  expect.soft(filtered.lines.slice(-4)).toEqual(view.rows.slice(-4));
  expect(filtered.lines).toContain(view.rows[16]);
  expect(filtered.lines.join('\n')).not.toMatch(/Synthetic reasoning|sample-skill/);
  expect(latestResult(view.styled, signature())).toMatchObject({ found: true, answer: ['Synthetic answer'] });
});

it('uses the completed summary while notification wording stays neutral', async () => {
  const view = await frame('post-turn-review-112');
  for (const [index, change] of [
    [16, { text: 'An unfinished turn' }], [16, { wrapped: true }], [17, { text: 'A different notification' }],
    [17, { text: view.styled[17]!.text.replace('patched', 'ignored') }],
    [18, { wrapped: false }], [20, { spans: view.styled[20]!.spans.map(span => ({ ...span, dim: true })) }],
  ] as const) {
    const styled = view.styled.map((line, i) => i === index ? { ...line, ...change } : line);
    expect(nudgeVerdict(hermes, { ...view, styled, rows: styled.map(line => line.text) }))
      .toEqual(index === 16 ? { ready: false, reason: 'input-box-not-found' } : { ready: true });
  }
  expect(nudgeVerdict(hermes, { ...view, cursor: { x: 3, y: 23 } }).ready).toBe(false);
});

it('confirms a queued nudge only when the queue acknowledgement and empty busy composer are visible', async () => {
  const nudge = hermes!.nudge!;
  expect(nudge.confirmQueued!(await frame('busy'))).toBe(false);
  expect(nudge.confirmQueued!(await frame('queue-draft'))).toBe(false);
  expect(nudge.confirmQueued!(await frame('queued'))).toBe(true);
});

it('opens on the welcome banner with an empty suggestion and the cursor at the prefix', async () => {
  const view = await frame('welcome');
  expect(hermes?.readiness?.readyScreen?.(view.rows.join('\n'))).toBe(true);
  expect(nudgeVerdict(hermes, view)).toEqual({ ready: true });
  expect(nudgeVerdict(hermes, { ...view, cursor: { x: 0, y: 34 } }).ready).toBe(false);
  expect(nudgeVerdict(hermes, { ...view, queueDraft: true }).ready).toBe(false);
  const bare = view.styled.map((row, i) => i === 34 ? { ...row, text: '❯' } : row);
  expect(nudgeVerdict(hermes, { ...view, styled: bare, rows: bare.map(row => row.text) }))
    .toEqual({ ready: false, reason: 'input-box-not-found' });
  expect(hermes?.input?.submit?.matches?.('  \r')).toBe(true);
  expect(hermes?.input?.submit?.matches?.('\r')).toBe(false);
});

it.each([['initial-top-112', 2], ['initial-transcript-112', 10]] as const)(
  'recognises the initial composer in a full %s viewport', async (name, inputRow) => {
    const view = await frame(name);
    expect(view.cursor).toEqual({ x: 2, y: inputRow });
    const padded = Array.from({ length: view.viewportRows }, (_, i) => view.styled[i] ?? { text: '', spans: [] });
    const verdict = (styled: StyledLine[], cursor = view.cursor) =>
      nudgeVerdict(hermes, { ...view, cursor, styled, rows: styled.map(row => row.text) });
    expect(hermes?.readiness?.readyScreen?.(padded.map(row => row.text).join('\n'))).toBe(true);
    expect(verdict(padded)).toEqual({ ready: true });
    const unknown = { ready: false, reason: 'input-box-not-found' };
    expect(verdict(padded, { x: 3, y: inputRow })).toEqual(unknown);
    // Each part of the labelled rule, input, plain rule and initial footer needs its ink.
    for (const i of [inputRow - 1, inputRow, inputRow + 1, inputRow + 2]) {
      expect(verdict(padded.map((row, y) => y === i ? { ...row, spans: [] } : row))).toEqual(unknown);
    }
    expect(verdict([...view.styled, { text: 'Later output', spans: [] }])).toEqual({ ready: true });
  },
);

it.each(['welcome-long-129', 'welcome-seconds-129'])('recognises the synthetic %s welcome footer', async name => {
  const view = await frame(name);
  expect(view.styled).toHaveLength(25);
  expect(view.cursor).toEqual({ x: 2, y: 22 });
  expect(hermes?.readiness?.readyScreen?.(view.rows.join('\n'))).toBe(true);
  expect(nudgeVerdict(hermes, view)).toEqual({ ready: true });
  expect(kept(view.styled)).toEqual(expect.arrayContaining([21, 22, 23, 24]));
  const changed = view.styled.map((line, i) => i === 24 ?
    { ...line, text: line.text.replace('/ commands', '/ other') } : line);
  expect(nudgeVerdict(hermes, { ...view, styled: changed, rows: changed.map(line => line.text) }))
    .toEqual({ ready: true });
});

it('confirms the exact wrapped draft under the synthetic long-clock welcome footer', async () => {
  const view = await frame('welcome-long-draft-129');
  const draft = 'a'.repeat(200);
  expect(view.styled).toHaveLength(26);
  expect(view.cursor).toEqual({ x: 74, y: 23 });
  expect(nudgeVerdict(hermes, view)).toEqual({ ready: false, reason: 'draft' });
  expect(nudgeVerdict(hermes, { ...view, expectedDraft: draft })).toEqual({ ready: true });
  expect(nudgeVerdict(hermes, { ...view, expectedDraft: draft + 'x' }).ready).toBe(false);
});

it('recognises the synthetic completed frame with an overflow summary and a clipped timer', async () => {
  const view = await frame('post-turn-clipped-99');
  expect(view.styled).toHaveLength(35);
  expect(view.cursor).toEqual({ x: 2, y: 32 });
  expect(hermes?.readiness?.readyScreen?.(view.rows.join('\n'))).toBe(true);
  expect(nudgeVerdict(hermes, view)).toEqual({ ready: true });
  expect(kept(view.styled)).toEqual(expect.arrayContaining([30, 31, 32, 33, 34]));
});

it('keeps the completed-frame guards and other Hermes states', async () => {
  const view = await frame('post-turn-clipped-99');
  const verdict = (styled: StyledLine[], cursor = view.cursor) => nudgeVerdict(hermes, {
    ...view, styled, rows: styled.map(line => line.text), cursor,
  });
  const changedSummary = (text: string) => view.styled.map((line, i) => i === 30 ? { ...line, text } : line);
  expect(verdict(changedSummary(view.rows[30]!.replace('+3 more', '+more'))))
    .toEqual({ ready: true });
  expect(verdict(changedSummary(view.rows[30]!.replace('+3 more', '+3 more · +2 more'))))
    .toEqual({ ready: false, reason: 'input-box-not-found' });
  const plainSummary = view.styled.map((line, i) => i === 30 ?
    { ...line, spans: line.spans.map(span => ({ ...span, dim: false })) } : line);
  expect(verdict(plainSummary)).toEqual({ ready: false, reason: 'input-box-not-found' });
  const otherFooterInk = view.styled.map((line, i) => i === 34 ?
    { ...line, spans: line.spans.map(span => ({ ...span, fg: '#8a7a4a' })) } : line);
  expect(verdict(otherFooterInk)).toEqual({ ready: false, reason: 'input-box-not-found' });
  expect(verdict(view.styled, { x: 2, y: 31 })).toEqual({ ready: false, reason: 'input-box-cursor-outside' });
  const promptInk = view.styled[32]!.spans[0]!;
  const typed = view.styled.map((line, i) => i === 32 ? { text: '❯ hello', spans: [
    { ...promptInk, from: 0, to: 2 },
    { ...promptInk, from: 2, to: 7, fg: null, italic: false },
  ] } : line);
  expect(nudgeVerdict(hermes, { ...view, styled: typed, rows: typed.map(line => line.text),
    cursor: { x: 7, y: 32 }, untrimmedRow: undefined })).toEqual({ ready: false, reason: 'draft' });
  expect(nudgeVerdict(hermes, await frame('busy'))).toEqual({ ready: true, queued: true });
  expect(nudgeVerdict(hermes, await frame('approval'))).toEqual({ ready: false, reason: 'prompt' });
});

it('recognises the planning suggestion after a queued reply', async () => {
  const view = await frame('queued-answer');
  expect(hermes?.readiness?.readyScreen?.(view.rows.join('\n'))).toBe(true);
  expect(nudgeVerdict(hermes, view)).toEqual({ ready: true });
  const styled = view.styled.map(row => ({ ...row, text: row.text.replace('Plan a feature', 'Read a feature') }));
  expect(nudgeVerdict(hermes, { ...view, styled, rows: styled.map(row => row.text), untrimmedRow: undefined }))
    .toEqual({ ready: true });
});

it('reads the selected denial above the compact busy footer', async () => {
  const view = await frame('compact-approval');
  expect(detectPrompt(view.rows.join('\n'), 'hermes', 37, view.styled)).toMatchObject({
    options: ['Allow once', 'Allow for this session', 'Add to permanent allowlist', 'Deny'], selectedOption: 3,
  });
  expect(nudgeVerdict(hermes, view)).toEqual({ ready: false, reason: 'prompt' });
  const styled = view.styled.map(row => ({ ...row, text: row.text.replace(' · …', ' · ?') }));
  expect(detectPrompt(styled.map(row => row.text).join('\n'), 'hermes', 37, styled)?.selectedOption).toBe(3);
});

it('proves the full idle draft across the physical break before the right margin', async () => {
  const view = await frame('draft');
  expect(view.styled[34]!.wrapped).toBeFalsy();
  expect(view.rows[33]).toHaveLength(104);
  const expectedDraft = view.rows[33]!.slice(2) + view.rows[34]!;
  expect(nudgeVerdict(hermes, view)).toEqual({ ready: false, reason: 'draft' });
  expect(nudgeVerdict(hermes, { ...view, expectedDraft })).toEqual({ ready: true });
  for (const wrong of [expectedDraft + ' ', expectedDraft.slice(1), view.rows[34], expectedDraft + '\n']) {
    expect(nudgeVerdict(hermes, { ...view, expectedDraft: wrong }).ready).toBe(false);
  }
  expect(nudgeVerdict(hermes, { ...view, expectedDraft, cursor: { x: 13, y: 34 } }).ready).toBe(false);
  const styled = view.styled.map((row, i) => i === 33 ? { ...row, text: row.text.slice(0, -1) } : row);
  expect(nudgeVerdict(hermes, { ...view, expectedDraft, styled, rows: styled.map(row => row.text) }).ready).toBe(false);
});

it('hides both dim reasoning blocks and the spinner while retaining framed replies and labelled searches', async () => {
  const { styled } = await frame('thinking');
  const shown = kept(styled);
  for (const i of [0, 1, 2, 3, 18, 19, 27, 32, 33]) expect(shown).not.toContain(i);
  for (const i of [7, 8, 9, 10, 13, 14, 15, 34, 35, 36]) expect(shown).toContain(i);
  expect(latestResult(styled, signature())).toMatchObject({ found: false, reason: 'busy' });
  const unlabelled = styled.map((row, i) => i === 13 ? { ...row, spans: [] } : row);
  expect(kept(unlabelled)).not.toContain(13);
});

it('returns the completed answer after a command and hides the reasoning around it', async () => {
  const { styled, rows } = await frame('tool');
  const shown = kept(styled);
  expect(shown).toContain(rows.findIndex(row => row.startsWith('💻 $ ')));
  for (const i of [19, 20, 21, 22, 23]) expect(shown).not.toContain(i);
  expect(latestResult(styled, signature())).toMatchObject({ found: true, answer: rows.slice(28, 30) });
  const clipped = styled.map((row, i) => i === 26 ? { ...row, spans: [] } : row);
  expect(kept(clipped)).not.toContain(28);
  expect(latestResult(clipped, signature()).found).toBe(false);
  const earlierReply = styled.slice(26, 31);
  const damagedReply = styled.slice(26).map((row, i) => i === 1 ? { ...row, text: 'Other heading' } : row);
  expect(latestResult([...earlierReply, ...damagedReply], signature()).found).toBe(false);
});

it('keeps the clarification tool and the denial message while treating the following turn as busy', async () => {
  const clarified = await frame('clarified');
  const denied = await frame('denied');
  expect(kept(clarified.styled)).toContain(clarified.rows.findIndex(row => row.startsWith('❓ Clarify ')));
  expect(kept(denied.styled)).toContain(denied.rows.findIndex(row => row.startsWith('✗ $ ')));
  expect(latestResult(denied.styled, signature())).toMatchObject({ found: false, reason: 'busy' });
  expect(nudgeVerdict(hermes, denied).ready).toBe(false);
});

it('reads every paragraph of a long turn with a clipped grey usage footer', async () => {
  const { styled, rows } = await frame('long-turn');
  expect(latestResult(styled, signature())).toMatchObject({ found: true, answer: rows.slice(12, 30) });
  expect(kept(styled)).not.toContain(1);
  const missing = styled.map((row, i) => i === 36 ? { ...row, text: row.text.slice(0, -3) } : row);
  expect(latestResult(missing, signature()).found).toBe(true);
});

it.each(['approval', 'question'])('keeps the live %s, all options and the selection, and holds input', async name => {
  const view = await frame(name);
  const approval = name === 'approval';
  const top = approval ? 19 : 24;
  const prompt = detectPrompt(view.rows.join('\n'), 'hermes', 37, view.styled);
  expect(prompt).toMatchObject({
    question: approval ? '⚠️  Dangerous Command\n' + view.rows[22]!.slice(1, -1).trim() : 'xxxxx xx xxx xxxxxxx',
    selectedOption: approval ? 3 : 0, rows: [top, 32],
    optionRows: approval ? [24, 25, 26, 27] : [27, 28, 29],
    options: approval ? ['Allow once', 'Allow for this session', 'Add to permanent allowlist', 'Deny'] :
      ['xxxxx (Recommended)', 'xxxxx', 'Other (type your answer)'],
  });
  const shown = kept(view.styled);
  for (let i = top; i <= 32; i++) expect(shown).toContain(i);
  expect(shown).not.toContain(33);
  expect(nudgeVerdict(hermes, view)).toEqual({ ready: false, reason: 'prompt' });
  expect(detectPrompt(view.rows.join('\n'), 'hermes', 37)).toBeNull();
  const wrongInk = view.styled.map((row, i) => i === 30 ? { ...row, spans: [] } : row);
  expect(detectPrompt(view.rows.join('\n'), 'hermes', 37, wrongInk)).toBeNull();
  expect(detectPrompt(view.rows.slice(0, 31).join('\n'), 'hermes', 37, view.styled.slice(0, 31))).toBeNull();
});

it('keeps a focused approval through a new status item', async () => {
  const view = await frame('approval');
  const styled = view.styled.map((row, i) => i === view.styled.length - 1 ? {
    ...row, text: row.text + ' · 1 background task',
    spans: row.spans.map((span, index) => index === row.spans.length - 1 ? {
      ...span, to: span.to + ' · 1 background task'.length,
    } : span),
  } : row);
  const rows = styled.map(row => row.text);
  const prompt = detectPrompt(rows.join('\n'), 'hermes', view.viewportRows, styled);
  expect(prompt?.selectedOption).toBeDefined();
  expect(nudgeVerdict(hermes, { ...view, styled, rows })).toEqual({ ready: false, reason: 'prompt' });
  const selected = prompt!.optionRows![prompt!.selectedOption!]!;
  const unfocused = styled.map((row, i) => i === selected ? { ...row,
    spans: row.spans.map(span => ({ ...span, bold: false, fg: span.fg === '#ffd700' ? null : span.fg })) } : row);
  expect(detectPrompt(rows.join('\n'), 'hermes', view.viewportRows, unfocused)).toBeNull();
});

it('queues only a stable empty busy composer and requires the exact draft for Tab', async () => {
  const busy = await frame('busy');
  const typed = await frame('queue-draft');
  const queued = await frame('queued');
  const expectedDraft = typed.rows[34]!.slice(4);
  expect(nudgeVerdict(hermes, busy)).toEqual({ ready: true, queued: true });
  expect(nudgeVerdict(hermes, { ...busy, composerUnchangedMs: 1499 })).toEqual({ ready: false, reason: 'quiet' });
  expect(nudgeVerdict(hermes, { ...busy, cursor: { x: 3, y: 34 } }).ready).toBe(false);
  expect(nudgeVerdict(hermes, typed)).toEqual({ ready: false, reason: 'busy' });
  expect(nudgeVerdict(hermes, { ...typed, expectedDraft })).toEqual({ ready: false, reason: 'busy' });
  expect(nudgeVerdict(hermes, { ...typed, expectedDraft, queueDraft: true })).toEqual({ ready: true });
  expect(nudgeVerdict(hermes, { ...typed, expectedDraft: expectedDraft + ' ', queueDraft: true }).ready).toBe(false);
  expect(nudgeVerdict(hermes, queued)).toEqual({ ready: false, reason: 'busy' });
  expect(kept(queued.styled)).toEqual(expect.arrayContaining([31, 32]));
});
