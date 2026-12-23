import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNCONFIRMED_OWN_LINE } from '../../src/core/session.js';
import { buildNudgeBatch } from '../../src/core/mailbox.js';
import { claude } from '../../src/agents/claude/index.js';
import { composerVisible, ownsMailDraft, readiness } from '../../src/agents/claude/nudge.js';
import { nudgeVerdict } from '../../src/core/nudge.js';
import { claudeTurn } from './nudge-frame.js';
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

const model = '  Haiku 4.5 ░░░░░░░░░░ 0%';

function frame(cols: number, pieces: string[], busy = false, transcript: string[] = [], footer = [model, '  ? for shortcuts']) {
  const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(cols) + '\x1b[0m';
  const editor = pieces.map((piece, i) => ((i ? '  ' : '❯\u00a0') + piece).padEnd(cols));
  // The live empty editor shows the terminal cursor on its ❯ row at x = 2.
  const idleCursor = pieces.length === 1 && pieces[0] === '' ? '\x1b[?25h' : '';
  const cursor = `\x1b[${transcript.length + 1 + Number(busy) + pieces.length};${3 + pieces.at(-1)!.length}H` + idleCursor;
  return '\x1b[2J\x1b[H' + transcript.map(row => row + '\r\n').join('') + (busy ? '✻ Thinking… (3s)\r\n' : '') + rule + editor.join('') + rule +
    '\r\n' + footer.join('\r\n') + cursor;
}

beforeEach(() => vi.useFakeTimers({ now: 60_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }));
afterEach(() => vi.useRealTimers());

async function station(cols: number) {
  const f = recordedSession('claude', { cols, rows: 24 });
  f.bytes(frame(cols, ['']));
  const ready = f.settle();
  await vi.advanceTimersByTimeAsync(6000);
  await ready;
  return f;
}

async function advance<T>(pending: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(6000);
  return pending;
}

async function deliver(cols: number, batch: { line: string; ids: string[] }, pieces: string[], exact: boolean) {
  const f = await station(cols);
  f.observed.write = data => {
    if (data === '\r') f.readInbox(batch.ids);
    f.bytes(data === '\r' ? frame(cols, [''], false, [claudeTurn(pieces.join('\r\n  ')), '']) : frame(cols, pieces));
  };
  const events: string[] = [];
  const attempt = f.session.deliverMailNudge({ ...batch, report: action => events.push(action) }, () => f.session.lastChangeAt() + 2000);
  await vi.advanceTimersByTimeAsync(6000);
  expect((await attempt).outcome).toBe(exact ? 'sent' : 'wait');
  expect(f.writes).toEqual(exact ? [batch.line, '\r'] : [batch.line]);
  expect(events).toEqual(exact ? ['nudge-typed', 'nudge-submitted'] : ['nudge-typed', 'nudge-pending']);
}

const reviewed = buildNudgeBatch([message('m901', 'synthetic-review-sender')]);
const branchWidth = 112;
// Same word lengths and separator as the observed line, with a synthetic sender and ID.
const branchBatch = buildNudgeBatch([message('m9001', 'fixture-claude-wrap-reviewer-01')]);
const branchRows = wordRows(branchBatch.line, branchWidth);

it('rejects the reviewer’s quoted titled panel even when it includes the Claude footer', () => {
  const title = ' Branched session (Branch) ';
  const left = '─'.repeat(branchWidth - title.length - 1);
  const rule = '─'.repeat(branchWidth);
  const ink = (from: number, to: number, fg: string | null = null, dim = false) => ({
    from, to, fg, dim, bg: null, bold: false, inverse: false, italic: false,
  });
  const rows = ['● Quoted panel, no active editor', left + title + '─', '❯\u00a0', rule,
    '  Haiku 5.5 high ███████░░░ 66%', '  ? for shortcuts'];
  const styled = rows.map((row, i) => ({ text: row, spans: i === 1 ? [ink(0, left.length, '#888888'),
    ink(left.length, row.length - 1, null, true), ink(row.length - 1, row.length, '#888888')] :
    [ink(0, row.length, i === 3 ? '#888888' : null)] }));
  const view = { rows, styled, cursor: { y: 0, x: 0 }, cursorHidden: false, viewportCols: branchWidth,
    viewportRows: 24, mailbox: true, unchangedMs: 2000, composerUnchangedMs: 2000 };
  expect(readiness(view)).toBe('unknown');
  expect(nudgeVerdict(claude, view)).toEqual({ ready: false, reason: 'input-box-not-found' });
  expect(composerVisible({ ...view, cursor: { y: 2, x: 2 } })).toBe(false);
  const body = '[ShellPuppet] Message m1 is waiting.';
  const copied = rows.map((row, i) => i === 2 ? '❯\u00a0' + body : row);
  expect(ownsMailDraft({ ...view, rows: copied, styled: styled.map((row, i) => i === 2 ?
    { text: copied[i]!, spans: [ink(0, copied[i]!.length)] } : row), mailBodyUncontested: true }, body)).toBe(false);
});

function branchDraft(caret: 'visible' | 'painted' | 'inside', pieces = branchRows) {
  const grey = '\x1b[38;2;136;136;136m';
  const title = ' Branched session (Branch) ';
  const top = grey + '─'.repeat(branchWidth - title.length - 1) + '\x1b[0;2m' + title + '\x1b[0m' + grey + '─\x1b[0m';
  const bottom = grey + '─'.repeat(branchWidth) + '\x1b[0m';
  const editor = pieces.map((row, i) => ((i ? '  ' : '❯\u00a0') + row).padEnd(branchWidth)).join('');
  const end = `\x1b[${pieces.length + 1};${pieces.at(-1)!.length + (caret === 'inside' ? 2 : 3)}H`;
  const cursor = caret === 'painted' ? end + '\x1b[7m \x1b[0m\x1b[?25l\x1b[1;1H' : end + '\x1b[?25h';
  return '\x1b[2J\x1b[H' + top + editor + bottom + '\r\n  Haiku 5.5 high ███████░░░ 66%\r\n' +
    '  ⏵⏵ auto mode on · 7 background tasks' + cursor;
}

it('rejects an on-screen titled frame with the caret outside or output below its footer', async () => {
  const f = await station(branchWidth);
  for (const replay of [branchDraft('visible', ['']) + '\x1b[1;1H',
    branchDraft('visible', ['']) + '\x1b[6;1H● More output\x1b[2;3H']) {
    f.bytes(replay);
    await advance(f.session.snapshot());
    const view = f.session['nudgeView']();
    expect(composerVisible(view)).toBe(false);
    expect(readiness(view)).toBe('unknown');
    expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, undefined, true).ready).toBe(false);
  }
});

it.each(['visible', 'painted'] as const)('submits the 112-column titled idle editor at its %s end caret', async caret => {
  expect(branchRows.map(row => row.length)).toEqual([107, 5]);
  expect(branchRows[1]).toBe('tool.');
  const f = await station(branchWidth);
  f.observed.write = data => {
    if (data === branchBatch.line) f.bytes(branchDraft(caret));
    if (data === '\r') f.readInbox(branchBatch.ids);
  };
  const scan = () => advance(f.session.deliverMailNudge(branchBatch, () => f.session.lastChangeAt() + 2000));
  const result = await scan();
  expect(f.writes).toEqual([branchBatch.line, '\r']);
  expect(result).toMatchObject({ outcome: 'sent', ids: branchBatch.ids, queued: false });
  expect((await scan()).outcome).toBe('wait');
  expect(f.writes).toEqual([branchBatch.line, '\r']);
  expect(composerVisible(f.session['nudgeView']())).toBe(true);
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, undefined, true).reason).toBe('occupied-own-line');
});

it('releases the unsent 112-column idle line without a proved end caret and protects a later person edit', async () => {
  const f = await station(branchWidth);
  const scan = () => advance(f.session.deliverMailNudge(branchBatch, () => f.session.lastChangeAt() + 2000));
  f.observed.write = () => f.bytes(branchDraft('inside'));
  expect((await scan()).outcome).toBe('wait');
  expect(f.writes).toEqual([branchBatch.line]);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(await scan()).toMatchObject({ outcome: 'wait', reason: 'occupied-own-line' });
  await vi.advanceTimersByTimeAsync(600_000);
  expect(await scan()).toMatchObject({ outcome: 'wait', reason: 'input-occupied' });
  expect(f.writes).toEqual([branchBatch.line]);
  await advance(f.session.write('x', { humanInput: true }));
  await advance(f.session.snapshot());
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, undefined, true).reason).toBe('draft');
  expect(f.writes).toEqual([branchBatch.line, 'x']);
});

it('waits for an inbox read when another identical wrapped prompt scrolls into view', async () => {
  const cols = 80;
  const f = await station(cols);
  const pieces = wordRows(reviewed.line, cols);
  const turn = [...claudeTurn(pieces.join('\r\n  ')).split('\r\n'), '', '● OK', ''];
  f.bytes(frame(cols, [''], false, turn));
  const scan = () => advance(f.session.deliverMailNudge(reviewed, () => f.session.lastChangeAt() + 2000));
  f.observed.write = data => f.bytes(frame(cols, data === '\r' ? [''] : pieces, false, turn));
  expect((await scan()).outcome).toBe('wait');
  expect(f.writes).toEqual([reviewed.line, '\r']);
  f.bytes(frame(cols, [''], false, [...turn, ...turn]));
  expect((await scan()).outcome).toBe('wait');
  f.readInbox(reviewed.ids);
  expect((await scan()).outcome).toBe('sent');
  expect(f.writes).toEqual([reviewed.line, '\r']);
});

it('requires ink on the wrapped editor before retrying and accepts a repaint of its end caret alone', async () => {
  const cols = 80;
  const f = recordedSession('claude', { cols, rows: 26 });
  const rows = wordRows(reviewed.line, cols);
  const transcript = ['Earlier transcript'];
  const caret = `\x1b[${3 + rows.length};${3 + rows.at(-1)!.length}H\x1b[7m \x1b[0m\x1b[?25l\x1b[1;1H`;
  f.bytes(frame(cols, [''], true, transcript));
  await advance(f.settle());
  const scan = () => advance(f.session.deliverMailNudge(reviewed, () => f.session.lastChangeAt() + 2000));
  f.observed.write = data => {
    if (data === reviewed.line) f.bytes(frame(cols, rows, true, transcript) + caret);
  };
  expect((await scan()).outcome).toBe('unconfirmed');
  // A transcript redraw includes the very same first editor row. The later
  // status write in the same chunk also lies outside the editor.
  f.bytes('\x1b[1;1H❯\u00a0' + rows[0] + `\x1b[${5 + rows.length};1H  Haiku 4.5 ░░░░░░░░░░ 1%\x1b[1;1H`);
  expect((await scan()).outcome).toBe('wait');
  expect(f.writes).toEqual([reviewed.line, '\r']);
  f.observed.write = () => f.bytes(frame(cols, [''], true, transcript));
  f.bytes(caret);
  expect((await scan()).outcome).toBe('sent');
  expect(f.writes).toEqual([reviewed.line, '\r', '\r']);
});

const prMode = '  ⏵⏵ auto mode on · PR #27';
const partialPr = '  ⏵⏵ auto mode on · PR #';

describe.each(['idle', 'busy'])('%s Claude composer', phase => {
  for (const cols of [80, 112, 170]) {
    it.each([
      { kind: 'truncated PR alone', footer: [partialPr] },
      { kind: 'truncated PR below the model', footer: [model, partialPr] },
    ])(`withholds the paste with a $kind at ${cols} columns`, async ({ footer }) => {
      const busy = phase === 'busy';
      const f = recordedSession('claude', { cols, rows: 24 });
      f.bytes(frame(cols, [''], busy, [], footer));
      await advance(f.session.snapshot());
      f.session.nudgeState(f.session.lastChangeAt());
      const result = await advance(f.session.deliverMailNudge(reviewed, () => f.session.lastChangeAt() + 2000));
      expect(f.writes).toEqual([]);
      expect(result.outcome).toBe(busy ? 'wait' : 'unknown');
      expect(readiness(f.session['nudgeView']())).toBe(busy ? 'busy' : 'unknown');

      f.bytes(frame(cols, [''], busy, [], [model, prMode]));
      await advance(f.settle());
      expect(readiness(f.session['nudgeView']())).toBe(busy ? 'queue' : 'ready');
    });

    it.each([
      { mode: '⏵⏵ auto mode on · PR #42', update: false },
      { mode: '⏵⏵ auto mode on · PR #42 · 2 shells', update: true },
      { mode: '⏵⏵ auto mode on · 2 shells', update: true },
    ])(`delivers at ${cols} columns with $mode (update $update)`, async ({ mode, update }) => {
      const busy = phase === 'busy';
      const f = recordedSession('claude', { cols, rows: 24 });
      const above = busy ? ['✻ Thinking… (3s)'] : [];
      if (update) above.push('✔ Update installed · Restart to update'.padStart(cols - 2));
      const paint = (pieces: string[]) => f.bytes(frame(cols, pieces, false, above, [model, '  ' + mode]));
      paint(['']);
      await advance(f.session.snapshot());
      f.session.nudgeState(f.session.lastChangeAt());
      f.observed.write = data => {
        if (!busy && data === '\r') f.readInbox(reviewed.ids);
        paint(data === '\r' ? [''] : wordRows(data, cols));
      };
      const result = await advance(f.session.deliverMailNudge(reviewed, () => f.session.lastChangeAt() + 2000));
      expect(f.writes).toEqual([reviewed.line, '\r']);
      expect(result).toMatchObject({ outcome: 'sent', ids: reviewed.ids, queued: busy });
    });

    it.each([
      { kind: 'truncated PR alone', partial: [partialPr] },
      { kind: 'truncated PR below the model', partial: [model, partialPr] },
    ])(`withholds Enter with a $kind at ${cols} columns`, async ({ partial }) => {
      const busy = phase === 'busy';
      const batch = { ids: ['m1'], line: '[ShellPuppet] Message m1 is waiting.' };
      const f = recordedSession('claude', { cols, rows: 24 });
      const paint = (draft: string, footer = [model, prMode]) => f.bytes(frame(cols, [draft], busy, [], footer));
      paint('');
      await advance(f.settle());
      f.observed.write = data => {
        if (data === batch.line) paint(data, partial);
        if (data === '\r') {
          if (!busy) f.readInbox(batch.ids);
          paint('');
        }
      };
      const scan = () => advance(f.session.deliverMailNudge(batch, () => f.session.lastChangeAt() + 2000));
      const result = await scan();
      expect(f.writes).toEqual([batch.line]);
      expect(result.outcome).toBe('wait');
      expect(readiness({ ...f.session['nudgeView'](), expectedDraft: batch.line, mailbox: true, requireDraftEnd: true })).toBe('draft');

      paint(batch.line);
      expect(await scan()).toMatchObject({ outcome: 'sent', ids: batch.ids, queued: busy });
      expect(f.writes).toEqual([batch.line, '\r']);
    });
  }

  const carets = ['missing', 'two', 'visible before end', 'visible on another row', 'painted end', 'visible end'] as const;
  it.each(carets)('checks the insertion point before the first Enter (%s)', async caret => {
    const busy = phase === 'busy';
    const editorRow = busy ? 3 : 2;
    const cols = 150;
    const f = recordedSession('claude', { cols, rows: 26 });
    f.bytes(frame(cols, [''], busy));
    await advance(f.settle());
    const end = reviewed.line.length + 3;
    const block = '\x1b[7m \x1b[0m';
    const cursor = {
      missing: '\x1b[?25l',
      two: block + '\x1b[' + editorRow + ';' + (end + 2) + 'H' + block + '\x1b[?25l\x1b[1;1H',
      'visible before end': '\x1b[' + editorRow + ';' + (end - 1) + 'H',
      'visible on another row': '\x1b[1;1H',
      'painted end': block + '\x1b[?25l\x1b[1;1H',
      'visible end': '',
    }[caret];
    f.observed.write = data => {
      if (!busy && data === '\r') f.readInbox(reviewed.ids);
      f.bytes(data === '\r' ? frame(cols, [''], busy, [claudeTurn(reviewed.line), '']) : frame(cols, [data], busy) + cursor);
    };
    const result = await advance(f.session.deliverMailNudge(reviewed, () => f.session.lastChangeAt() + 2000));
    const proved = caret === 'painted end' || caret === 'visible end';
    expect(f.writes).toEqual(proved ? [reviewed.line, '\r'] : [reviewed.line]);
    expect(result.outcome).toBe(proved ? 'sent' : 'wait');
  });
});

it.each([0, 1])('compares a wrapped line at its painted insertion point with %i extra spaces', async extra => {
  const cols = 80;
  const f = await station(cols);
  const rows = wordRows(reviewed.line, cols);
  const y = 1 + rows.length;
  const x = 3 + rows.at(-1)!.length;
  f.observed.write = data => {
    if (data === '\r') {
      f.readInbox(reviewed.ids);
      f.bytes(frame(cols, [''], false, [claudeTurn(rows.join('\r\n  ')), '']));
    }
    else f.bytes(frame(cols, rows) + `\x1b[${y};${x + extra}H\x1b[7m \x1b[0m\x1b[?25l` +
      `\x1b[${y};${x + (extra ? 0 : 1)}H`);
  };
  const result = await advance(f.session.deliverMailNudge(reviewed, () => f.session.lastChangeAt() + 2000));
  expect(result.outcome).toBe(extra ? 'wait' : 'sent');
  expect(f.writes).toEqual(extra ? [reviewed.line] : [reviewed.line, '\r']);
});

it('waits for the queued body to paint before writing Enter to Claude Code', async () => {
  const cols = 112;
  const f = recordedSession('claude', { cols, rows: 26 });
  const paint = (pieces: string[]) => f.bytes(frame(cols, pieces, true));
  paint(['']);
  await advance(f.settle());
  const scan = () => f.session.deliverMailNudge(reviewed, () => f.session.lastChangeAt() + 2000);
  let echoed = false;
  let echoedAtEnter = false;
  f.observed.write = data => {
    if (data === reviewed.line) setTimeout(() => { echoed = true; paint(wordRows(data, cols)); }, 300);
    else if (data === '\r') {
      echoedAtEnter = echoed;
      paint(['']);
    }
  };
  const result = await advance(scan());
  expect(echoedAtEnter).toBe(true);
  expect(result).toMatchObject({ outcome: 'sent', queued: true });
  expect(f.writes).toEqual([reviewed.line, '\r']);
});

it.each([false, true])('keeps a swallowed Enter pending when an empty Claude editor has no caret or acknowledgement (expired: %s)',
  async expired => {
    const cols = 112;
    const f = recordedSession('claude', { cols, rows: 26 });
    f.bytes(frame(cols, [''], true));
    await advance(f.settle());
    const scan = () => advance(f.session.deliverMailNudge(reviewed, () => f.session.lastChangeAt() + 2000));
    f.observed.write = data => {
      if (data === reviewed.line) f.bytes(frame(cols, wordRows(data, cols), true));
      // The PTY accepted the write, but Claude swallowed Enter. A later output
      // repaint clears the editor without a visible cursor, caret or receipt.
      if (data === '\r') f.bytes(frame(cols, [''], true) + '\x1b[?25l\x1b[1;1H');
    };
    expect((await scan()).outcome).not.toBe('sent');
    expect(f.session.hasUnconfirmedMail).toBe(true);
    expect(f.writes).toEqual([reviewed.line, '\r']);
    expect((await scan()).outcome).not.toBe('sent');
    if (expired) {
      await vi.advanceTimersByTimeAsync(31_000);
      expect((await scan()).outcome).not.toBe('sent');
      expect((await scan()).outcome).not.toBe('sent');
    } else {
      f.readInbox(reviewed.ids);
      expect(await scan()).toMatchObject({ outcome: 'sent', ids: reviewed.ids });
    }
    expect(f.writes).toEqual([reviewed.line, '\r']);
  });

it('holds a later exact busy draft when a queue marker appeared since Enter', async () => {
  const cols = 80;
  const f = recordedSession('claude', { cols, rows: 26 });
  f.bytes(frame(cols, [''], true));
  await advance(f.settle());
  const rows = wordRows(reviewed.line, cols);
  f.observed.write = data => { if (data === reviewed.line) f.bytes(frame(cols, rows, true)); };
  const scan = () => advance(f.session.deliverMailNudge(reviewed, () => f.session.lastChangeAt() + 2000));
  expect((await scan()).outcome).toBe('unconfirmed');
  f.bytes(frame(cols, rows, true, ['❯ another request', '  ⎿  Queued · ctrl+x ctrl+s to send now']));
  expect((await scan()).outcome).toBe('wait');
  expect(f.writes).toEqual([reviewed.line, '\r']);
});

const queueMarker = '  ⎿  Queued · ctrl+enter to send now';
const oldQueueMarker = '  ⎿  Queued · ctrl+x ctrl+s to send now';

it.each([
  ['idle paste, busy at Enter', 150, 1, true],
  ['two rows', 80, 2, true],
  ['three rows', 50, 3, true],
  ['second queued message', 80, 2, true],
  ['different shortcuts', 80, 2, true],
  ['different message', 80, 2, false],
  ['incomplete echo', 80, 2, false],
  ['quoted receipt', 80, 2, false],
  ['changed shortcut on an old receipt', 80, 2, false],
  ['wrong gutter', 80, 2, false],
  ['missing shortcut', 80, 2, false],
  ['different hint', 80, 2, false],
] as const)('checks the message and the queue at the editor (%s)', async (kind, cols, height, confirmed) => {
  const f = recordedSession('claude', { cols, rows: 26 });
  const pieces = wordRows(reviewed.line, cols);
  expect(pieces).toHaveLength(height);
  const echo = pieces.map((row, i) => (i ? '  ' : '❯ ') + row);
  const prior = kind === 'second queued message' ? ['❯ another request', oldQueueMarker] :
    kind === 'changed shortcut on an old receipt' ? [...echo, oldQueueMarker] : [];
  f.bytes(frame(cols, [''], kind !== 'idle paste, busy at Enter', prior));
  await advance(f.settle());
  const marker = kind === 'different shortcuts' ? '  ⎿  Queued · alt+k shift+s to send now' :
    kind === 'wrong gutter' ? queueMarker.trimStart() :
    kind === 'missing shortcut' ? '  ⎿  Queued ·  to send now' : queueMarker;
  const transcript = kind === 'second queued message' ? [...prior] : [];
  if (kind === 'incomplete echo') echo.pop();
  transcript.push(...echo);
  if (kind === 'different message') transcript.push('❯ another request');
  transcript.push(marker);
  if (kind === 'quoted receipt') transcript.push('❯ Press up to edit queued messages', '● End of example');
  const hint = kind === 'different shortcuts' ? 'Press ↑ to edit queued messages' :
    kind === 'different hint' ? 'Press up to edit a draft' : 'Press up to edit queued messages';
  f.observed.write = data => {
    if (data !== '\r') f.bytes(frame(cols, pieces, true, prior));
    else f.bytes(queuedFrame(cols, transcript, '\x1b[7mP\x1b[0;2m' + hint.slice(1) + '\x1b[0m'));
  };
  const result = await advance(f.session.deliverMailNudge(reviewed, () => f.session.lastChangeAt() + 2000));
  expect(result).toMatchObject(confirmed ? { outcome: 'sent', queued: true, ids: reviewed.ids } : { outcome: 'wait' });
  expect(f.writes).toEqual([reviewed.line, '\r']);
});

function queuedFrame(cols: number, transcript: string[], hint: string) {
  const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(cols) + '\x1b[0m';
  return '\x1b[2J\x1b[H' + [...transcript, '', '✻ Thinking… (3s)', '   ◐ medium · /effort',
    rule, '❯\u00a0' + hint, rule, model, '  ? for shortcuts'].join('\r\n') +
    `\x1b[${transcript.length + 5};3H`;
}

it.each([
  ['new', true], ['new after historical receipt', true], ['already visible', false],
  ['old marker moved', false], ['another line', false], ['later answer', false], ['unpainted hint', false],
  ['dim hint', false],
] as const)('checks the queue receipt against the pre-key transcript and editor (%s)', async (kind, confirmed) => {
  const cols = 80;
  const f = recordedSession('claude', { cols, rows: 26 });
  const marker = oldQueueMarker;
  const echo = wordRows(reviewed.line, cols).map((row, i) => (i ? '  ' : '❯ ') + row);
  const own = [...echo, marker];
  const other = ['❯ another request', marker];
  const prior = kind === 'already visible' ? own : kind === 'old marker moved' || kind === 'new after historical receipt' ? other : [];
  const latest = kind === 'another line' ? other : own;
  const transcript = [...(kind === 'new after historical receipt' ? prior : []), ...latest];
  if (kind === 'later answer') transcript.push('● A subsequent answer');
  f.bytes(frame(cols, [''], true, prior));
  await advance(f.settle());
  const hint = kind === 'unpainted hint' ? 'Press up to edit queued messages' : kind === 'dim hint' ?
    '\x1b[2mPress up to edit queued messages\x1b[0m' : '\x1b[7mP\x1b[0;2mress up to edit queued messages\x1b[0m';
  f.observed.write = data => {
    if (data !== '\r') f.bytes(frame(cols, wordRows(data, cols), true, prior));
    else f.bytes(queuedFrame(cols, transcript, hint));
  };
  const scan = () => advance(f.session.deliverMailNudge(reviewed, () => f.session.lastChangeAt() + 2000));
  expect((await scan()).outcome).toBe(confirmed ? 'sent' : 'wait');
  if (!confirmed) expect((await scan()).outcome).toBe('wait');
  expect(f.writes).toEqual([reviewed.line, '\r']);
});

it('accepts a late busy queue receipt during the hold without writing another key', async () => {
  const cols = 170;
  const f = recordedSession('claude', { cols, rows: 26 });
  f.bytes(frame(cols, [''], true));
  await advance(f.settle());
  const scan = () => advance(f.session.deliverMailNudge(reviewed, () => f.session.lastChangeAt() + 2000));
  f.observed.write = data => f.bytes(frame(cols, [data === '\r' ? 'Press up to edit queued messages' : data], true));
  expect((await scan()).outcome).toBe('wait');
  await vi.advanceTimersByTimeAsync(31_000);
  expect(await scan()).toMatchObject({ reason: UNCONFIRMED_OWN_LINE });
  const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(cols) + '\x1b[0m';
  f.bytes('\x1b[2J\x1b[H' + [claudeTurn(reviewed.line), '  ⎿  Queued · ctrl+x ctrl+s to send now',
    '', '✻ Thinking… (35s)', rule, '❯\u00a0\x1b[7mP\x1b[0;2mress up to edit queued messages\x1b[0m', rule,
    '  Haiku 4.5 ░░░░░░░░░░ 0%', '  ? for shortcuts'].join('\r\n') + '\x1b[6;3H');
  expect(await scan()).toMatchObject({ outcome: 'sent', ids: reviewed.ids, queued: true });
  expect(f.writes).toEqual([reviewed.line, '\r']);
});

it('keeps Enter withheld when the same line is already echoed above the busy editor', async () => {
  const cols = 170;
  const f = recordedSession('claude', { cols, rows: 26 });
  const echo = [claudeTurn(reviewed.line)];
  f.bytes(frame(cols, [''], true, echo));
  await advance(f.settle());
  f.observed.write = data => f.bytes(frame(cols, [data], true, echo));
  const events: string[] = [];
  await advance(f.session.deliverMailNudge({ ...reviewed, report: (action, _queued, reason) => {
    if (action === 'nudge-pending' && reason) events.push(reason);
  } }, () => f.session.lastChangeAt() + 2000));
  expect(f.writes).toEqual([reviewed.line]);
  expect(events).toEqual(['pending-submit']);
});

function boundaryFrames(cols: number) {
  const original = wordRows(reviewed.line, cols);
  const boundary = original[0]!.length;
  expect(reviewed.line[boundary]).toBe(' ');
  const doubled = wordRows(reviewed.line.slice(0, boundary) + ' ' + reviewed.line.slice(boundary), cols);
  expect(frame(cols, doubled)).toBe(frame(cols, original));
  return { original, doubled };
}

for (const cols of [105, 80]) {
  it(`accepts the reviewer's doubled-space paint with only the daemon body on the PTY at ${cols} columns`, async () => {
    // The frames are identical. Only the original line was written, so its provenance resolves the separator.
    await deliver(cols, reviewed, boundaryFrames(cols).doubled, true);
  });

  it.each(['viewer', 'terminal_type'] as const)(`protects a boundary space written by %s at ${cols} columns`, async source => {
    const { doubled } = boundaryFrames(cols);
    const f = await station(cols);
    const scan = () => f.session.deliverMailNudge(reviewed, () => f.session.lastChangeAt() + 2000);
    // A partial paint leaves the body pending and releases the writer slot. The next
    // writer really reaches the PTY before the complete editor is observed.
    f.observed.write = data => f.bytes(frame(cols, data === reviewed.line ? ['[Shell'] : doubled));
    expect((await advance(scan())).outcome).toBe('wait');
    const attempt = f.session['unconfirmedNudge']!;
    if (source === 'viewer') await advance(f.session.write(' ', { humanInput: true }));
    else await advance(f.session.writeWithResult(' ', { submitMode: 'off' }));
    await advance(f.session.snapshot());
    expect(f.session['mailComposer'](attempt).exact).toBe(false);
    await advance(scan());
    await vi.advanceTimersByTimeAsync(31_000);
    await advance(scan());
    expect(f.writes).toEqual([reviewed.line, ' ']);
  });

  it.each(['between scans', 'before expired retry', 'before expired clear'] as const)(
    `withholds ambiguous mail keys after a PTY report %s at ${cols} columns`, async phase => {
      const { original } = boundaryFrames(cols);
      const f = await station(cols);
      const scan = () => advance(f.session.deliverMailNudge(reviewed, () => f.session.lastChangeAt() + 2000));
      f.observed.write = data => f.bytes(frame(cols, phase === 'between scans' && data === reviewed.line ? ['[Shell'] : original));
      await scan();
      if (phase !== 'between scans') {
        await vi.advanceTimersByTimeAsync(31_000);
        await scan();
      }
      if (phase === 'before expired clear') {
        expect(await scan()).toMatchObject({ reason: UNCONFIRMED_OWN_LINE });
        await vi.advanceTimersByTimeAsync(3_000);
      }
      // A terminal report reaches the PTY without ending the existing mail attempt.
      const report = '\x1b[I';
      await advance(f.session.writeBinary(Buffer.from(report), { terminalReport: true }));
      const before = [...f.writes];
      expect(before.at(-1)).toBe(report);
      await scan();
      await vi.advanceTimersByTimeAsync(31_000);
      await scan();
      expect(f.writes).toEqual(before);
    });

  it(`still submits a lossless mid-word match after a PTY report at ${cols} columns`, async () => {
    const f = await station(cols);
    const pieces = ['a'.repeat(cols - 4), 'abc'];
    const line = pieces.join('');
    const scan = () => advance(f.session.deliverMailNudge({ line, ids: ['m1'] }, () => f.session.lastChangeAt() + 2000));
    f.observed.write = data => {
      if (data === '\r') f.readInbox();
      f.bytes(frame(cols, data === line ? ['aa'] : data === '\r' ? [''] : pieces, false, data === '\r' ? [claudeTurn(line), ''] : []));
    };
    expect((await scan()).outcome).toBe('wait');
    await advance(f.session.write('\x1b[I', { terminalReport: true }));
    expect((await scan()).outcome).toBe('sent');
    expect(f.writes).toEqual([line, '\x1b[I', '\r']);
  });

  it(`holds an untouched expired word wrap at ${cols} columns`, async () => {
    const f = await station(cols);
    const { original } = boundaryFrames(cols);
    f.observed.write = data => f.bytes(frame(cols, data === '\x15' ? [''] : original));
    const scan = () => advance(f.session.deliverMailNudge(reviewed, () => f.session.lastChangeAt() + 2000));
    await scan();
    await vi.advanceTimersByTimeAsync(31_000);
    await scan();
    const before = [...f.writes];
    expect(await scan()).toMatchObject({ reason: UNCONFIRMED_OWN_LINE });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await scan()).toMatchObject({ reason: UNCONFIRMED_OWN_LINE });
    expect(f.writes).toEqual(before);
  });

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
