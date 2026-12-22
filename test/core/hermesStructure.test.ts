import { expect, it } from 'vitest';
import { hermes } from '../../src/agents/hermes/index.js';
import { nudgeVerdict } from '../../src/core/nudge.js';
import { hideReasoning, signatureFor } from '../../src/core/reasoning.js';
import type { CellStyle, StyledLine, StyleSpan } from '../../src/core/renderer.js';

const width = 111;
const rule = '─'.repeat(width);
const title = 'Sample session';
const titled = '─'.repeat(width - title.length - 3) + ` ${title} ─`;
const summary = '─ 8.2s · called 1 tool · 09:10 AM';
const hint = '❯ Try an unfamiliar translated hint';
const status = (' ☤ sample · 🗜️ 1 · ⏲').padEnd(width - 3, ' ') + '...';

function span(from: number, to: number, fg: string | null, extra: Partial<CellStyle> = {}): StyleSpan {
  return { from, to, fg, bg: null, bold: false, dim: false, italic: false, inverse: false, ...extra };
}

function line(text: string, spans: StyleSpan[]): StyledLine { return { text, spans }; }

function idle(options: { cursorRow?: number; summary?: string; hint?: string; status?: string } = {}) {
  const top = 1;
  const input = options.hint ?? hint;
  const footer = options.status ?? status;
  const rows = [options.summary ?? summary, titled, input, rule, footer];
  const styled = [
    line(rows[0]!, [span(0, rows[0]!.length, null, { dim: true })]),
    line(titled, [span(0, width - title.length - 2, '#8b8682'),
      span(width - title.length - 2, width - 2, '#daa520'), span(width - 2, width, '#8b8682')]),
    line(input, [span(0, 2, '#fff8dc'), span(2, input.length, '#888888', { italic: true })]),
    line(rule, [span(0, width, '#8b8682')]),
    line(footer, [span(0, footer.length, '#8b8682')]),
  ];
  return { rows, styled, cursor: { x: 2, y: options.cursorRow ?? top + 3 },
    viewportCols: 112, viewportRows: 26, unchangedMs: 2000, composerUnchangedMs: 2000 };
}

it('reads the titled Hermes input when the cursor rests on a clipped status bar', () => {
  expect(nudgeVerdict(hermes, idle())).toEqual({ ready: true });
});

it('keeps the Hermes input and status visible when reasoning is hidden', () => {
  const view = idle();
  const filtered = hideReasoning(view.styled, signatureFor('hermes')!)!;
  for (const row of view.rows.slice(1)) expect(filtered.lines).toContain(row);
});

it('reads a translated hint and a new activity item without learning their wording', () => {
  const view = idle({ cursorRow: 2, summary: '─ 8.2s · checked 1 new item · 09:10 AM' });
  expect(nudgeVerdict(hermes, view)).toEqual({ ready: true });
});

it('keeps an extra status item and a bold gold gauge neutral', () => {
  const view = idle({ cursorRow: 2, status: ' ☤ sample · [████░░░░░░] 40% · ⏲ 2m · 🗜️ 1' });
  const gauge = view.rows[4]!.indexOf('[');
  view.styled[4] = line(view.rows[4]!, [span(0, gauge, '#8b8682'),
    span(gauge, gauge + 12, '#ffd700', { bold: true }),
    span(gauge + 12, view.rows[4]!.length, '#8b8682')]);
  expect(nudgeVerdict(hermes, view)).toEqual({ ready: true });
});

it('names a cursor outside the Hermes input and status row', () => {
  expect(nudgeVerdict(hermes, idle({ cursorRow: 0 }))).toEqual({
    ready: false, reason: 'input-box-cursor-outside',
  });
});

it('reads a cold Hermes input with a new status item', () => {
  const view = idle();
  view.rows.shift();
  view.styled.shift();
  view.cursor.y = 3;
  expect(nudgeVerdict(hermes, view)).toEqual({ ready: true });
});

it('queues at a busy Hermes input through a new status item', () => {
  const spinner = '── ⠹ Working ───';
  const redirect = '☤ ❯ type to redirect this turn · Tab queues it for after';
  const footer = ' ☤ sample · [██░░░░░░░░] · ⏱ 2s · 1 background task';
  const rows = [spinner, redirect, rule, footer];
  const styled = [line(spinner, [span(0, 3, '#8b8682'), span(3, 4, '#ffbf00', { bold: true }),
    span(4, spinner.length, '#8b8682')]),
  line(redirect, [span(0, redirect.length, '#b8860b', { italic: true })]),
  line(rule, [span(0, width, '#8b8682')]), line(footer, [span(0, footer.length, '#8b8682')])];
  const view = { rows, styled, cursor: { x: 4, y: 1 }, viewportRows: 26, viewportCols: 112,
    unchangedMs: 2000, composerUnchangedMs: 2000 };
  expect(nudgeVerdict(hermes, view)).toEqual({ ready: true, queued: true });
  const queue = ' Queue · 1 queued · /queue list · Ctrl+R collapse';
  const queued = { ...view, rows: [queue, ...rows], styled: [line(queue, [span(0, queue.length, '#ffd700',
    { bold: true })]), ...styled], cursor: { x: 4, y: 2 } };
  expect(hermes.nudge!.confirmQueued!(queued)).toBe(true);
  expect(nudgeVerdict(hermes, queued)).toEqual({ ready: false, reason: 'busy' });
});

it('requires an exact draft and a real caret at the end of a one-cell continuation', () => {
  const view = idle();
  const first = '❯ ' + 'x'.repeat(109);
  const body = first.slice(2) + '.';
  view.styled.splice(2, 1, line(first, [span(0, 2, '#fff8dc'), span(2, first.length, null)]),
    line('.', [span(0, 1, null)]));
  const draft = { ...view, rows: view.styled.map(row => row.text), cursor: { x: 1, y: 3 }, expectedDraft: body };
  expect(nudgeVerdict(hermes, draft)).toEqual({ ready: true });
  expect(hermes.nudge!.inputProof!(draft).span?.editable.map(row => row.from)).toEqual([2, 0]);
  for (const cursor of [{ x: 1, y: 2 }, { x: 0, y: 3 }, { x: 2, y: 3 }, { x: 1, y: 5 }]) {
    expect(nudgeVerdict(hermes, { ...draft, cursor }).ready).toBe(false);
  }
  expect(nudgeVerdict(hermes, { ...draft, expectedDraft: body.slice(1) }).ready).toBe(false);
});
