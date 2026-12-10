import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildNudgeBatch } from '../../src/core/mailbox.js';
import { recordedSession } from './recorded-nudge.js';

const message = (id: string, name: string) => ({ id, from: { id: 's1', name } });
const notice = (id: string, name: string) => ({
  ...message(id, name), notice: { kind: 'permission', phase: 'reminder', episode: 1, parentRevision: 0 } as const,
});
const three = ['a', 'b', 'c'].map((name, i) => message('m42' + (20 + i), name.repeat(26)));
const cases = [
  { name: 'single message', mail: [message('m3670', 'cdr-strategy-advisor')], rows105: 2, rows80: 2 },
  { name: 'single notice', mail: [notice('m1813', 'claude-lean-ac300k-cdr-keeper')], rows105: 2, rows80: 2 },
  { name: 'short mixed batch', mail: [message('m4220', 'aaaa'), notice('m4221', 'bbbb')], rows105: 2, rows80: 2 },
  { name: 'mixed batch', mail: [message('m4220', 'cdr-keeper-haiku'), message('m4227', 'claude-lean-cdr-management-chair'),
    notice('m4222', 'c3-p2fix5')], rows105: 2, rows80: 3 },
  { name: 'three messages', mail: three, rows105: 3, rows80: 3 },
  { name: 'three notices', mail: three.map(item => notice(item.id, item.from.name)), rows105: 3, rows80: 3 },
  { name: 'long mixed batch', mail: [three[0]!, three[1]!, notice('m4222', 'c'.repeat(40))], rows105: 3, rows80: 4 },
];

// Synthetic ASCII painter. The two-cell gutter on each side is outside the
// input. Claude paints the unused cells too, making xterm mark continuations.
function wordRows(line: string, cols: number): string[] {
  const rows: string[] = [];
  let row = '';
  for (const word of line.split(' ')) {
    if (row && row.length + 1 + word.length > cols - 4) {
      rows.push(row);
      row = '';
    }
    row += (row ? ' ' : '') + word;
  }
  return [...rows, row];
}

function frame(cols: number, pieces: string[]) {
  const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(cols) + '\x1b[0m';
  const editor = pieces.map((piece, i) => ((i ? '  ' : '❯\u00a0') + piece).padEnd(cols));
  const cursor = `\x1b[${1 + pieces.length};${3 + pieces.at(-1)!.length}H`;
  return '\x1b[2J\x1b[H' + rule + editor.join('') + rule + '\r\n  Haiku 4.5 ░░░░░░░░░░ 0%\r\n  ? for shortcuts' + cursor;
}

beforeEach(() => vi.useFakeTimers({ now: 60_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }));
afterEach(() => vi.useRealTimers());

async function deliver(cols: number, batch: { line: string; ids: string[] }, pieces: string[], exact: boolean) {
  const f = recordedSession('claude', { cols, rows: 24 });
  f.bytes(frame(cols, ['']));
  const ready = f.settle();
  await vi.advanceTimersByTimeAsync(6000);
  await ready;
  f.observed.write = data => f.bytes(frame(cols, data === '\r' ? [''] : pieces));
  const events: string[] = [];
  const attempt = f.session.deliverMailNudge({ ...batch, report: action => events.push(action) }, () => f.session.lastChangeAt() + 2000);
  await vi.advanceTimersByTimeAsync(6000);
  expect((await attempt).outcome).toBe(exact ? 'sent' : 'wait');
  expect(f.writes).toEqual(exact ? [batch.line, '\r'] : [batch.line]);
  expect(events).toEqual(exact ? ['nudge-typed', 'nudge-submitted'] : ['nudge-typed', 'nudge-pending']);
}

for (const cols of [105, 80]) {
  it.each(cases)(`submits the $name on its first attempt at ${cols} columns`, async ({ mail, rows105, rows80 }) => {
    const batch = buildNudgeBatch(mail);
    const pieces = wordRows(batch.line, cols);
    expect(pieces).toHaveLength(cols === 105 ? rows105 : rows80);
    await deliver(cols, batch, pieces, true);
  });

  it.each([2, 3])(`submits a mid-word break over %i rows at ${cols} columns`, async count => {
    const first = '[ShellPuppet] Message m31 from '.padEnd(cols - 4, 'a');
    const pieces = [first, ...Array<string>(count - 2).fill('a'.repeat(cols - 4)), 'aaaa is waiting.'];
    await deliver(cols, { ids: ['m31'], line: pieces.join('') }, pieces, true);
  });

  it(`withholds Enter after a one-character edit on a continuation at ${cols} columns`, async () => {
    const batch = buildNudgeBatch(cases[0]!.mail);
    const pieces = wordRows(batch.line, cols);
    pieces[1] = pieces[1]!.replace('tool.', 'tool!');
    await deliver(cols, batch, pieces, false);
  });
}
