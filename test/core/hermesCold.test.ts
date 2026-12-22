import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { moduleFor } from '../../src/agents/index.js';
import { nudgeVerdict } from '../../src/core/nudge.js';
import { hideReasoning, signatureFor } from '../../src/core/reasoning.js';
import { ScreenRenderer } from '../../src/core/renderer.js';
import type { StyledLine } from '../../src/core/renderer.js';

async function paint(name: string) {
  const root = new URL('../fixtures/hermes/', import.meta.url);
  const geometry = JSON.parse(readFileSync(new URL(name + '.json', root), 'utf8')) as { cols: number; rows: number };
  const renderer = new ScreenRenderer(geometry);
  try {
    await renderer.write(readFileSync(new URL(name + '.ansi', root), 'utf8'));
    const styled = renderer.styledLines().lines;
    return { styled, rows: styled.map(line => line.text), cursor: renderer.cursor,
      viewportRows: geometry.rows, unchangedMs: 2000, composerUnchangedMs: 2000 };
  } finally {
    await renderer.dispose();
  }
}

const hermes = moduleFor('hermes');
const signature = signatureFor('hermes')!;

it('nudges an empty cold composer with the failing-test suggestion', async () => {
  const view = await paint('cold-welcome');
  expect(view.cursor).toEqual({ x: 2, y: 22 });
  expect(hermes?.readiness?.readyScreen?.(view.rows.join('\n'))).toBe(true);
  expect(nudgeVerdict(hermes, view)).toEqual({ ready: true });
});

it.each(['What changed in this repo recently?', 'Type / to browse commands, or Ctrl+P for the palette'])(
  'recognises the measured rotating placeholder %s', async suggestion => {
    const view = await paint('cold-welcome');
    const styled = view.styled.map((line, index) => index === 22 ? {
      ...line, text: '❯ ' + suggestion,
      spans: line.spans.map((span, i) => i === line.spans.length - 1 ? { ...span, to: 2 + suggestion.length } : span),
    } : line);
    const changed = { ...view, styled, rows: styled.map(line => line.text) };
    expect(hermes?.readiness?.readyScreen?.(changed.rows.join('\n'))).toBe(true);
    expect(nudgeVerdict(hermes, changed)).toEqual({ ready: true });
  },
);

it('keeps the exact welcome and composer while hiding the known tip', async () => {
  const view = await paint('cold-welcome');
  const filtered = hideReasoning(view.styled, signature)!;
  expect(filtered.lines).toContain(view.rows[18]);
  expect(filtered.lines).not.toContain(view.rows[19]);
  for (const row of [21, 22, 23, 24]) expect(filtered.lines).toContain(view.rows[row]);
});

it('hides unknown reasoning text painted as a tip', async () => {
  const view = await paint('cold-welcome');
  const text = '✦ Tip: private reasoning about a key';
  const styled = view.styled.map((line, index) => index === 19 ? {
    ...line, text, spans: line.spans.map(span => ({ ...span, to: text.length })),
  } : line);
  const filtered = hideReasoning(styled, signature)!;
  expect(filtered.lines).not.toContain(text);
  expect(filtered.lines).toContain(view.rows[18]);
});

it('still hides a reasoning block above the cold welcome banner', async () => {
  const view = await paint('cold-welcome');
  const reasoning = ['Synthetic reasoning begins', 'Synthetic reasoning continues'];
  const styled = view.styled.map((line, index) => index === 16 || index === 17 ? {
    text: reasoning[index - 16]!, spans: [{ ...view.styled[19]!.spans[0]!,
      fg: null, from: 0, to: reasoning[index - 16]!.length }],
  } : line);
  const filtered = hideReasoning(styled, signature)!;
  expect(filtered.hiddenBlocks).toBeGreaterThan(0);
  for (const line of reasoning) expect(filtered.lines).not.toContain(line);
  expect(filtered.lines).toContain(view.rows[18]);
});

it('holds a typed draft in the same cold composer', async () => {
  const view = await paint('cold-welcome');
  const first = view.styled[22]!;
  const draft = 'A person is writing';
  const styled: StyledLine[] = view.styled.map((line, index) => index === 22 ? {
    ...line, text: '❯ ' + draft, spans: [
      { ...first.spans[0]!, from: 0, to: 2 },
      { ...first.spans.at(-1)!, from: 2, to: 2 + draft.length, fg: null, italic: false },
    ],
  } : line);
  const changed = { ...view, styled, rows: styled.map(line => line.text), cursor: { x: 2 + draft.length, y: 22 } };
  expect(nudgeVerdict(hermes, changed)).toEqual({ ready: false, reason: 'draft' });
  const sameWords = view.styled.map((line, index) => index === 22 ? { ...line,
    spans: line.spans.map((span, i) => i === 1 ? { ...span, fg: null, italic: false } : span),
  } : line);
  expect(nudgeVerdict(hermes, { ...view, styled: sameWords, rows: view.rows,
    cursor: { x: view.rows[22]!.length, y: 22 } })).toEqual({ ready: false, reason: 'draft' });
});

it('does not treat a cold busy clock as an idle composer', async () => {
  const view = await paint('cold-welcome');
  const styled = view.styled.map((line, index) => index === 24 ? {
    ...line, text: line.text.replace('⏲ 0s', '⏱ 2s'),
  } : line);
  expect(nudgeVerdict(hermes, { ...view, styled, rows: styled.map(line => line.text) }).ready).toBe(false);
});

it('keeps the cold input visible through an unrecognised footer item', async () => {
  const view = await paint('cold-welcome');
  const styled = view.styled.map((line, index) => index === 24 ? { ...line,
    text: line.text.replace('○ cold', '○ unknown') } : line);
  const filtered = hideReasoning(styled, signature)!;
  expect(nudgeVerdict(hermes, { ...view, styled, rows: styled.map(line => line.text) }).ready).toBe(true);
  expect(filtered.lines).toContain(view.rows[18]);
  expect(filtered.lines).not.toContain(view.rows[19]);
});

it('keeps existing welcome and completed verdicts', async () => {
  expect(nudgeVerdict(hermes, await paint('welcome-seconds-129'))).toEqual({ ready: true });
  expect(nudgeVerdict(hermes, await paint('post-turn-clipped-99'))).toEqual({ ready: true });
});
