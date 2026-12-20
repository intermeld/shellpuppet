import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { buildNudge, buildNudgeBatch } from '../../src/core/mailbox.js';
import { stringWidth } from '../../src/core/stringWidth.js';
import { recordedMailbox, recordedSession } from './recorded-nudge.js';

const grey = '\x1b[38;2;139;134;130m';
const reset = '\x1b[0m';
const prompt = '\x1b[38;2;255;248;220m❯ ' + reset;
const hint = '\x1b[3;38;2;136;136;136mAsk anything…';
const model = '\x1b[38;2;192;192;192m ☤ \x1b[1;38;2;255;215;0mm' + reset;
const gauge = '\x1b[38;2;138;122;74m[░░░░░░░░░░]' + reset;
const welcomeFooter = model + ' · ctx -- · ' + gauge + ' -- · 1s · ⏲ 0s · x  / commands · @ files · ! shell';
const turnFooter = model + ' · 1/1 pinned · ' + gauge + ' 0% · ◎ 0% · ◷ 0s · ↑ 1 t/s · 1s · ⏲ 0s · ✓ 1s';

/** The native editor moves the whole next word when it would cross the painted rule. */
function wordRows(width: number, body: string): string[] {
  const rows = ['❯'];
  for (const word of body.split(' ')) {
    const joined = rows.at(-1) + ' ' + word;
    if (stringWidth(joined) > width) rows.push(word);
    else rows[rows.length - 1] = joined;
  }
  return rows;
}

// The editor preserves every byte of these ASCII notices at hard wraps.
function hardRows(width: number, body: string): string[] {
  const line = '❯ ' + body;
  const rows: string[] = [];
  for (let i = 0; i < line.length; i += width) rows.push(line.slice(i, i + width));
  return rows;
}

function paint(width: number, welcome: boolean, body = '', wrap = wordRows): string {
  const rows = wrap(width, body);
  const cursor = stringWidth(rows.at(-1)!);
  rows[0] = prompt + (body ? rows[0]!.slice(2) : hint);
  const rule = grey + '─'.repeat(width);
  const upper = welcome ? grey + '─'.repeat(width - 10) + ' \x1b[38;2;218;165;32mexample' + grey + ' ─' : rule;
  const history = welcome ? 'Welcome to Hermes' : '\x1b[2m─ 8.2s · 09:10 AM';
  return '\x1b[2J\x1b[H' + [history, upper, ...rows, rule, welcome ? welcomeFooter : turnFooter].join(reset + '\r\n') +
    reset + `\x1b[${rows.length + 2};${cursor + 1}H`;
}

beforeEach(() => { vi.useFakeTimers({ now: 60_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); });

async function settle<T>(operation: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(2000);
  return operation;
}

it.each([
  [112, true, 1], [112, false, 1], [80, true, 1], [80, false, 3], [160, true, 3], [160, false, 3],
] as const)('delivers one notice at %i columns (welcome %j, %i messages) before and after widening', async (cols, welcome, count) => {
  const f = recordedSession('hermes', { cols, rows: 26 });
  const mail = recordedMailbox(f.session, Date.now);
  const name = 'synthetic-hermes-mailbox-sender1';
  const sender = mail.mailbox.claim(name);
  let lastId = 3245;
  mail.mailbox.useIdAllocator(() => 'm' + String(++lastId));
  let width = cols - 1;
  const draw = (body?: string) => f.bytes(paint(width, welcome, body));
  f.observed.write = data => draw(data === '\r' ? undefined : data);
  for (const originalWidth of [true, false]) {
    const ids = Array.from({ length: count }, () => mail.send(sender.claimId));
    const full = buildNudge(mail.mailbox.inbox(f.session.id, { markRead: false }).filter(m => m.state === 'waiting'));
    if (!originalWidth) {
      width = stringWidth('❯ ' + full);
      await f.session.resize(width + 1, 26);
    }
    draw();
    await settle(f.settle());
    expect(stringWidth('❯ ' + full) > width).toBe(originalWidth);
    if (cols === 112 && originalWidth) expect(stringWidth('❯ ' + full)).toBe(116);
    const before = f.writes.length;
    await settle(mail.tick());
    await settle(mail.tick());
    expect(f.writes.slice(before)).toEqual([full, '\r']);
    expect(mail.deliveryOutcomes.at(-1)).toEqual({ action: 'nudge', meta: { messageIds: ids, count } });
    expect(mail.mailbox.inbox(f.session.id, { markRead: false }).every(m => m.state === 'nudged')).toBe(true);
  }
  expect(mail.deliveryOutcomes.map(entry => entry.action)).toEqual(['nudge', 'nudge']);
});

it.each([128, 126, 105])('delivers notice ids in a mixed batch at %i columns', async cols => {
  const expected = '[ShellPuppet] 1 message m1 (sender); 3 notices: m2 (child1, prompt), m3 (child2, prompt), ' +
    'and 1 more. Read them with the session_inbox tool.';
  const f = recordedSession('hermes', { cols, rows: 26 });
  const mail = recordedMailbox(f.session, Date.now);
  mail.send();
  // One live notice per child: three different children give three notices.
  for (const episode of [1, 2, 3]) {
    mail.mailbox.register({ kind: 'session', id: `child${episode}`, name: `child${episode}` });
    mail.mailbox.send(`child${episode}`, 'recipient', 'private notice body', Date.now(), {
      recipient: f.session.id, notice: { kind: 'prompt', phase: 'first', episode, parentRevision: 1 },
    });
  }
  const draw = (body?: string) => f.bytes(paint(cols - 1, true, body));
  f.observed.write = data => draw(data === '\r' ? undefined : data);
  draw();
  await settle(f.settle());
  await settle(mail.tick());
  expect(f.writes).toEqual([expected, '\r']);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false }).map(m => m.state))
    .toEqual(['nudged', 'nudged', 'nudged', 'waiting']);
});

it('delivers a notice at the first-row boundary', async () => {
  const batch = buildNudgeBatch([{ id: 'm1', from: { id: 's3', name: 'child' }, notice: { kind: 'permission', phase: 'first' } }]);
  expect(stringWidth(batch.line)).toBe(83);
  const f = recordedSession('hermes', { cols: 86, rows: 26 });
  const draw = (body: string) => f.bytes(paint(85, true, body));
  f.observed.write = data => draw(data === '\r' ? '' : data);
  draw('');
  await settle(f.settle());
  expect(await settle(f.session.deliverMailNudge(batch, Date.now))).toMatchObject({ outcome: 'sent', ids: ['m1'] });
  expect(f.writes).toEqual([batch.line, '\r']);
});

it.each([
  { words: 'session_inbox tool.', submits: true },
  { words: 'Read it', submits: false },
])('checks a draft missing the space in "$words" at 82 columns', async ({ words, submits }) => {
  const cols = 82;
  const width = cols - 1;
  const f = recordedSession('hermes', { cols, rows: 26 });
  const mail = recordedMailbox(f.session, Date.now);
  const id = mail.send();
  const line = buildNudge(mail.mailbox.inbox(f.session.id, { markRead: false }));
  const edited = line.replace(words, words.replace(' ', ''));
  expect(edited).toHaveLength(line.length - 1);

  // Hermes omits the space before a wrapped word. Only at that boundary can
  // the edited line hard-wrap to the same rows and cursor as the daemon's line.
  const echo = paint(width, true, edited, hardRows);
  expect(echo === paint(width, true, line)).toBe(submits);
  const empty = paint(width, true);
  f.observed.write = data => f.bytes(data === '\r' ? empty : echo);
  f.bytes(empty);
  await settle(f.settle());
  await settle(mail.tick());
  expect(f.writes).toEqual(submits ? [line, '\r'] : [line]);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false }))
    .toMatchObject([{ id, state: submits ? 'nudged' : 'waiting' }]);
});

it.each([
  { name: 'worker', cols: 80, width: 79, ids: ['m1000000', 'm1000001', 'm1000002'] },
  { name: 'worker-node', cols: 80, width: 79, ids: ['m1000000', 'm1000001', 'm1000002'] },
  { name: 'X', cols: 96, width: 53, ids: ['m1'] },
])('submits the full notice wording for $name across a $width-cell rule', async ({ name, cols, width, ids }) => {
  const f = recordedSession('hermes', { cols, rows: 26 });
  const entries = ids.map(id => ({ id, from: { id: 's3', name },
    notice: { kind: 'permission', phase: 'first' } as const }));
  const batch = buildNudgeBatch(entries);
  expect(hardRows(width, batch.line).length).toBeGreaterThan(1);
  const draw = (body: string) => f.bytes(paint(width, true, body, hardRows));
  f.observed.write = data => draw(data === '\r' ? '' : data);
  draw('');
  await settle(f.settle());
  const result = await settle(f.session.deliverMailNudge(batch, Date.now));
  expect(result).toMatchObject({ outcome: 'sent', ids });
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('waits for a recognisable composer in a 30-column pane and delivers the full notice when it grows', async () => {
  const f = recordedSession('hermes', { cols: 30, rows: 26 });
  const mail = recordedMailbox(f.session, Date.now);
  const ids = [mail.send(), mail.send()];
  f.bytes(paint(29, true));
  await settle(f.session.snapshot());
  for (let i = 0; i < 3; i++) await settle(mail.tick());
  expect(f.writes).toEqual([]);
  const held = ids.map(id => ({ action: 'nudge-held', meta: { messageIds: [id], count: 1, reason: 'input-box-not-found' } }));
  expect(mail.audits).toEqual(held);

  const full = buildNudge(mail.mailbox.inbox(f.session.id, { markRead: false }));
  await f.session.resize(160, 26);
  f.observed.write = data => f.bytes(paint(159, true, data === '\r' ? undefined : data));
  f.bytes(paint(159, true));
  await settle(f.settle());
  await settle(mail.tick());
  await settle(mail.tick());
  expect(f.writes).toEqual([full, '\r']);
  expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: ids, count: 2 } }]);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false }).map(m => m.state)).toEqual(['nudged', 'nudged']);
});

it.each([
  { scenario: 'one ID after widening', start: 80, cols: 160, painted: 79, editor: 159, seq: 0, count: 1 },
  { scenario: 'three IDs after widening', start: 80, cols: 160, painted: 79, editor: 159, seq: 999999, count: 3 },
  { scenario: 'a hard split at a 53-cell rule', start: 96, cols: 96, painted: 53, editor: 53, seq: 0, count: 1 },
  { scenario: 'a pane too narrow for either body', start: 80, cols: 80, painted: 79, editor: 79, seq: 999999, count: 3 },
])('delivers the exact full notice for $scenario', async ({ start, cols, painted, editor, seq, count }) => {
  const f = recordedSession('hermes', { cols: start, rows: 26 });
  const mail = recordedMailbox(f.session, Date.now);
  let lastId = seq;
  mail.mailbox.useIdAllocator(() => 'm' + String(++lastId));
  const ids = Array.from({ length: count }, () => mail.send());
  const full = buildNudge(mail.mailbox.inbox(f.session.id, { markRead: false }));
  f.bytes(paint(painted, true));
  await settle(f.settle());
  if (start !== cols) await f.session.resize(cols, 26);
  const view = f.session['nudgeView']();
  expect(view.viewportCols).toBe(cols);
  expect(view.rows[view.cursor.y + 1]).toBe('─'.repeat(painted));
  expect(hardRows(editor, full)).toHaveLength(start === cols ? 2 : 1);
  f.observed.write = data => f.bytes(paint(editor, true, data === '\r' ? '' : data, hardRows));
  for (let i = 0; i < 4; i++) await settle(mail.tick());
  expect(f.writes).toEqual([full, '\r']);
  expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: ids, count } }]);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false }).map(m => m.state)).toEqual(ids.map(() => 'nudged'));
});

it('uses the live width when a smaller viewport still shows the old rule', async () => {
  const f = recordedSession('hermes', { cols: 88, rows: 26 });
  const mail = recordedMailbox(f.session, Date.now);
  const id = mail.send();
  f.bytes(paint(87, true));
  await settle(f.settle());
  f.observed.write = data => f.bytes(paint(86, true, data === '\r' ? undefined : data));
  const full = buildNudge(mail.mailbox.inbox(f.session.id, { markRead: false }));
  const scan = mail.tick();
  await f.session.resize(87, 26);
  await settle(scan);
  await settle(mail.tick());
  expect(f.writes).toEqual([full, '\r']);
  expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [id], count: 1 } }]);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('nudged');
});
