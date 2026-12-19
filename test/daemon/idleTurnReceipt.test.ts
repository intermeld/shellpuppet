import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildNudgeBatch } from '../../src/core/mailbox.js';
import { UNCONFIRMED_OWN_LINE } from '../../src/core/session.js';
import { claudeTurn } from '../integration/nudge-frame.js';
import { batch, recordedMailbox, recordedSession } from '../integration/recorded-nudge.js';

beforeEach(() => vi.useFakeTimers({ now: 60_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }));
afterEach(() => vi.useRealTimers());

const cols = 112;
function frame(turns: string[], draft = '', busy = false, width = cols) {
  const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(width - 1) + '\x1b[0m';
  const rows = [...turns, busy ? '✻ Thinking… (5s)' : '● Finished',
    rule, '❯\u00a0' + draft, rule, '  Opus 5.5 medium █░░░░░░░░░ 6%', '  ? for shortcuts'];
  return '\x1b[?25h\x1b[2J\x1b[H' + rows.join('\r\n') + `\x1b[${turns.length + 3};${draft.length + 3}H`;
}
async function advance<T>(operation: Promise<T>) {
  await vi.advanceTimersByTimeAsync(2000);
  return operation;
}
async function station(width = cols) {
  const f = recordedSession('claude', { cols: width, rows: 26 });
  f.bytes(frame(['❯ earlier request'], '', false, width));
  await advance(f.settle());
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  return { ...f, mail, id, frame: (turns: string[], draft = '', busy = false) => frame(turns, draft, busy, width), scan: async () => {
    await vi.advanceTimersByTimeAsync(1);
    if (f.session.hasRestoredMail) mail.queue();
    return advance(mail.tick());
  },
    waiting: () => mail.mailbox.waitingNudges(f.session.id, 'typed').map(entry => entry.id) };
}

it('sends one idle Enter when the clear and inbox receipt arrive late', async () => {
  const f = await station();
  const turns = ['❯ earlier request'];
  let draft = '';
  f.observed.write = data => {
    if (data !== '\r') {
      draft = data;
      f.bytes(frame(turns, draft));
    } else if (draft) {
      turns.push(claudeTurn(draft));
      draft = ''; // The programme consumed Enter. Its output and inbox request are delayed.
      setTimeout(() => { f.bytes(frame(turns)); f.mail.peekInbox(); }, 900);
    }
  };
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(f.mail.audits.filter(a => a.action === 'nudge-retried')).toEqual([]);
  await f.scan();
  expect(f.waiting()).toEqual([]);
  expect(f.mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [f.id], count: 1 } }]);
});

it('does not count a wait read as the inbox receipt for an idle batch with mail still waiting', async () => {
  const f = await station(240);
  const sibling = f.mail.send();
  const original = buildNudgeBatch(f.mail.mailbox.waitingNudges(f.session.id, 'typed')).line;
  f.observed.write = data => f.bytes(f.frame([], data === '\r' ? original : data));
  await f.scan();
  expect(f.writes).toEqual([original, '\r']);

  const read = await f.mail.mailbox.waitForMessage(f.session.id);
  expect(read).toMatchObject({ id: f.id, state: 'read' });
  f.session.noteInboxRead([f.id], undefined, 'wait');
  expect(f.session['inboxReceipt']).toBeUndefined();
  expect(f.waiting()).toEqual([sibling]);
  await f.scan();
  expect(f.writes).toEqual([original, '\r']);
  expect(f.mail.deliveryOutcomes.filter(outcome => outcome.action === 'nudge')).toEqual([]);
});

it.each([true, false])('offers the unread sibling after an inbox read during the paste (markRead %s)', async markRead => {
  const f = await station(240);
  const sibling = f.mail.send();
  const original = buildNudgeBatch(f.mail.mailbox.waitingNudges(f.session.id, 'typed')).line;
  const siblingLine = batch.line.replace('m1', sibling);
  let readBeforePending = false;
  f.observed.write = data => {
    f.bytes(f.frame([], data === '\r' ? '' : data));
    if (data === original) queueMicrotask(() => {
      readBeforePending = !f.session.hasUnconfirmedMail;
      const entries = f.mail.mailbox.inbox(f.session.id, { limit: 1, markRead });
      expect(entries.map(entry => entry.id)).toEqual([f.id]);
      f.session.noteInboxRead(entries.map(entry => entry.id));
    });
    if (data === '\r' && f.writes.includes(siblingLine)) f.mail.peekInbox();
  };
  await f.scan();
  expect(readBeforePending).toBe(true);
  expect(f.writes).toEqual([original, '\r']);
  expect(f.waiting()).toEqual([sibling]);
  expect(f.session.hasPendingMailOperation).toBe(false);
  await f.scan();
  expect(f.writes).toEqual([original, '\r', siblingLine, '\r']);
  expect(f.waiting()).toEqual([]);
  expect(f.mail.deliveryOutcomes).toEqual((markRead ? [sibling] : [f.id, sibling]).map(id => ({
    action: 'nudge', meta: { messageIds: [id], count: 1 },
  })));
});

it.each(['first input slot', 'expired scan'])('keeps a delayed permission prompt free of input (%s)', async phase => {
  const f = await station();
  const prompt = '\x1b[2J\x1b[H? Allow this action? (Use arrow keys)\r\n> Allow\r\n  Cancel';
  let consumed = false;
  let dialogOpen = false;
  const dialogInput: string[] = [];
  f.observed.write = data => {
    if (dialogOpen) dialogInput.push(data);
    else if (data === batch.line) f.bytes(frame([], data));
    else if (data === '\r' && !consumed) {
      consumed = true;
      if (phase === 'first input slot') {
        setTimeout(() => f.bytes(frame([], batch.line)), 20);
        setTimeout(() => { dialogOpen = true; }, 200);
        setTimeout(() => f.bytes(prompt), 900);
      }
    }
  };
  await f.scan(); // The recorder accepts the first Enter without an inbox read.
  if (phase === 'expired scan') {
    await vi.advanceTimersByTimeAsync(31_000);
    await f.scan();
    expect(f.session.hasOwnedExpiredMail).toBe(true);
    f.bytes(frame([], batch.line));
    dialogOpen = true;
    setTimeout(() => f.bytes(prompt), 900);
  }
  await f.scan();
  expect(f.session.answerablePrompt((await f.session.snapshot()).screen)?.options).toEqual(['Allow', 'Cancel']);
  await vi.advanceTimersByTimeAsync(31_000);
  await f.scan();
  await f.scan();
  expect(consumed).toBe(true);
  expect(dialogInput).toEqual([]);
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(f.waiting()).toEqual([f.id]);
});

it.each([45_000, 90_000])('confirms a running turn on its inbox read %i ms after Enter', async delay => {
  const f = await station();
  let enteredAt = 0;
  f.observed.write = data => {
    if (data === '\r') enteredAt = performance.now();
    f.bytes(data === '\r' ? frame([claudeTurn(batch.line)], '', true) : frame([], data));
  };
  await f.scan();
  await vi.advanceTimersByTimeAsync(31_000);
  await f.scan();
  expect(f.session.hasUnconfirmedMail).toBe(true);
  expect(f.session.hasOwnedExpiredMail).toBe(false);
  await vi.advanceTimersByTimeAsync(enteredAt + delay - performance.now());
  const entries = f.mail.mailbox.inbox(f.session.id);
  f.session.noteInboxRead(entries.map(entry => entry.id));
  await f.scan();
  expect(f.mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [f.id], count: 1 } }]);
  expect(f.mail.audits.filter(a => a.action === 'nudge-expired' || a.action === 'nudge-held')).toEqual([]);
  expect(f.session.hasPendingMailOperation).toBe(false);
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('expires a slow turn when it returns to idle without a read', async () => {
  const f = await station();
  f.observed.write = data => f.bytes(data === '\r' ? frame([], '', true) : frame([], data));
  await f.scan();
  await vi.advanceTimersByTimeAsync(45_000);
  await f.scan();
  expect(f.session.hasUnconfirmedMail).toBe(true);
  f.bytes(frame([]));
  await f.scan();
  expect(f.mail.audits).toContainEqual({ action: 'nudge-expired',
    meta: { messageIds: [f.id], count: 1, reason: UNCONFIRMED_OWN_LINE } });
  expect(f.session.hasOwnedExpiredMail).toBe(true);
  expect(f.waiting()).toEqual([f.id]);
});

it('reports a delivery hold only for later mail while a submitted ID awaits its read', async () => {
  const f = await station();
  f.observed.write = data => f.bytes(data === '\r' ? frame([], '', true) : frame([], data));
  await f.scan();
  const later = f.mail.send();
  await vi.advanceTimersByTimeAsync(45_000);
  await f.scan();
  expect(f.mail.audits.filter(a => a.action === 'nudge-held')).toEqual([{ action: 'nudge-held',
    meta: { reason: 'pending-confirmation', messageIds: [later], count: 1 } }]);
  expect(f.waiting()).toEqual([f.id, later]);
  expect(f.writes).toEqual([batch.line, '\r']);
});

it.each([true, false])('uses the painted editor when a read beats the next scan, running %s', async running => {
  const f = await station();
  f.observed.write = data => f.bytes(data === '\r' ? frame([], '', !running) : frame([], data));
  await f.scan();
  await vi.advanceTimersByTimeAsync(45_000);
  f.bytes(frame([], '', running));
  await advance(f.session.snapshot());
  f.mail.peekInbox();
  await f.scan();
  const action = running ? 'nudge' : 'nudge-released';
  expect(f.mail.audits.filter(a => a.action === action)).toHaveLength(1);
  expect(f.waiting()).toEqual([]);
  expect(f.writes).toEqual([batch.line, '\r']);
});

function expiredReason(audits: { action: string; meta: unknown }[], reason: string) {
  return audits.find(entry => entry.action === 'nudge-expired' &&
    (entry.meta as { reason?: string }).reason === reason);
}

it('confirms a batch read during the confirmation window when the box is empty', async () => {
  const f = await station();
  f.observed.write = data => f.bytes(data === '\r' ? frame([]) : frame([], data));
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r']);
  await vi.advanceTimersByTimeAsync(5_000);
  const read = f.mail.mailbox.inbox(f.session.id);
  expect(read.map(entry => entry.id)).toEqual([f.id]);
  // The messages are already read. A delivery scan can see that before the receipt is noted.
  await f.scan();
  f.session.noteInboxRead(read.map(entry => entry.id));
  await f.scan();
  expect(expiredReason(f.mail.audits, 'stale-line-gone')).toBeUndefined();
  expect(f.mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [f.id], count: 1 } }]);
  expect(f.waiting()).toEqual([]);
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('releases an empty-box read at the end of the confirmation window as inbox-read', async () => {
  const f = await station();
  f.observed.write = data => f.bytes(data === '\r' ? frame([]) : frame([], data));
  await f.scan();
  await vi.advanceTimersByTimeAsync(31_000);
  const read = f.mail.mailbox.inbox(f.session.id);
  f.session.noteInboxRead(read.map(entry => entry.id));
  expect(f.session.hasPendingMailOperation).toBe(false);
  await f.scan();
  expect(f.mail.audits).toContainEqual({ action: 'nudge-released',
    meta: { messageIds: [f.id], count: 1, reason: 'inbox-read' } });
  expect(expiredReason(f.mail.audits, 'stale-line-gone')).toBeUndefined();
  expect(f.mail.deliveryOutcomes).toEqual([]);
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('releases a mixed read and withdrawn batch as an inbox read', async () => {
  const f = await station(240);
  f.mail.mailbox.register({ kind: 'session', id: 'alpha', name: 'alpha' });
  const notice = f.mail.mailbox.send('alpha', 'recipient', 'private body', undefined, {
    recipient: f.session.id, notice: { episode: 1, parentRevision: 1, kind: 'permission', phase: 'first' },
  }).id;
  f.observed.write = data => f.bytes(data === '\r' ? f.frame([]) : f.frame([], data));
  await f.scan();
  expect(f.writes[0]).toContain(f.id);
  expect(f.writes[0]).toContain(notice);
  expect(f.writes).toEqual([expect.any(String), '\r']);
  f.mail.mailbox.end('alpha');
  await vi.advanceTimersByTimeAsync(31_000);
  const read = f.mail.mailbox.inbox(f.session.id);
  expect(read.map(entry => entry.id)).toEqual([f.id]);
  f.session.noteInboxRead(read.map(entry => entry.id));
  await f.scan();
  // One read is enough to keep the ordinary confirmation. The withdrawn sibling does not make this a no-hold withdrawal.
  expect(f.mail.audits).toContainEqual({ action: 'nudge-released',
    meta: { messageIds: [f.id, notice], count: 2, reason: 'inbox-read' } });
  expect(expiredReason(f.mail.audits, 'stale-line-gone')).toBeUndefined();
  expect(f.writes.some(line => line.includes('\x15'))).toBe(false);
  const later = f.mail.send();
  f.observed.write = data => {
    if (data === '\r') f.mail.peekInbox();
    else f.bytes(f.frame([], data));
  };
  await f.scan();
  expect(f.writes.some(line => line.includes(later))).toBe(true);
  expect(f.mail.mailbox.log().find(entry => entry.id === later)?.state).toBe('nudged');
});

it('applies the hard limit even when a read beats the next delivery scan', async () => {
  const f = await station();
  f.observed.write = data => f.bytes(data === '\r' ? frame([], '', true) : frame([], data));
  await f.scan();
  await vi.advanceTimersByTimeAsync(180_000);
  const read = f.mail.mailbox.inbox(f.session.id);
  f.session.noteInboxRead(read.map(entry => entry.id));
  expect(f.session.hasPendingMailOperation).toBe(false);
  await f.scan();
  expect(f.mail.audits).toContainEqual({ action: 'nudge-released',
    meta: { messageIds: [f.id], count: 1, reason: 'inbox-read' } });
  expect(f.mail.deliveryOutcomes).toEqual([]);
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('holds all waiting mail from the idle deadline until release, across input and new arrivals', async () => {
  const f = await station();
  let enteredAt = 0;
  f.observed.write = data => {
    if (data === '\r') enteredAt = performance.now();
    else if (data !== '!') f.bytes(frame([], data));
  };
  await f.scan();
  const later = f.mail.send();
  await f.session.write('!', { humanInput: true });
  f.bytes(frame([]));
  await vi.advanceTimersByTimeAsync(enteredAt + 29_999 - performance.now());
  await advance(f.mail.tick());
  expect(f.session.hasOwnedExpiredMail).toBe(false);
  const heldAt = performance.now();
  await advance(f.mail.tick());
  expect(f.session.hasOwnedExpiredMail).toBe(true);
  const held = f.mail.audits.filter(entry => entry.action === 'nudge-held');
  for (const id of [f.id, later]) expect(held).toContainEqual({
    action: 'nudge-held', meta: { reason: UNCONFIRMED_OWN_LINE, messageIds: [id], count: 1 },
  });
  await vi.advanceTimersByTimeAsync(heldAt + 599_999 - performance.now());
  await advance(f.mail.tick());
  expect(f.mail.audits.filter(a => a.action === 'nudge-released')).toHaveLength(0);
  await f.scan();
  expect(f.session.hasOwnedExpiredMail).toBe(false);
  expect(f.mail.audits.filter(a => a.action === 'nudge-released')).toHaveLength(1);
  expect(f.writes).toEqual([batch.line, '\r', '!']);
  expect(f.waiting()).toEqual([later]);
  f.observed.write = data => {
    if (data === '\r') f.mail.peekInbox();
    else f.bytes(frame([], data));
  };
  await f.scan();
  expect(f.writes.slice(3)).toEqual([batch.line.replace(f.id, later), '\r']);
  expect(f.mail.mailbox.log().find(entry => entry.id === f.id)?.state).toBe('waiting');
});

it('waits for its first idle Enter when the paste finishes painting after expiry', async () => {
  const f = await station();
  f.observed.write = data => {
    if (data === batch.line) f.bytes(frame([], data.slice(0, 12)));
    else if (data === '\r') f.bytes(frame([], batch.line));
  };
  await f.scan();
  await vi.advanceTimersByTimeAsync(31_000);
  await f.scan();
  expect(f.writes).toEqual([batch.line]);
  f.bytes(frame([], batch.line));
  await f.scan();
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r']);
  await vi.advanceTimersByTimeAsync(31_000);
  for (let i = 0; i < 5; i++) await f.scan();
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(f.mail.audits).toContainEqual({ action: 'nudge-held',
    meta: { reason: UNCONFIRMED_OWN_LINE, messageIds: [f.id], count: 1 } });
});

it.each(['review probe', 'captured scheduled turn', 'past confirmation timeout', 'already finished'] as const)(
  'holds the original waiting ID when an unrelated turn restores the idle draft (%s)', async kind => {
    const f = await station();
    // Claude Code 2.1.346, 112×26. The private scheduler's queued reminder
    // has started its own turn. The fixture starts at that user-prompt row.
    const unrelated = kind === 'review probe' || kind === 'already finished' ?
      frame(['❯ scheduled reminder'], '', kind === 'review probe') :
      '\x1bc' + readFileSync(new URL('../fixtures/nudge/claude-scheduled-turn.ansi', import.meta.url), 'utf8');
    f.observed.write = data => f.bytes(data === '\r' ? unrelated : frame(['❯ earlier request'], data));
    await f.scan();
    expect(f.writes).toEqual([batch.line, '\r']);
    expect(f.waiting()).toEqual([f.id]);
    expect(f.session.hasPendingMailOperation).toBe(true);
    expect(f.mail.deliveryOutcomes).toEqual([]);
    if (kind === 'past confirmation timeout' || kind === 'already finished') await vi.advanceTimersByTimeAsync(31_000);
    await f.scan();
    await f.scan();
    f.bytes(frame(['❯ scheduled reminder'])); // An empty idle repaint precedes the restored line.
    await f.scan();
    expect(f.waiting()).toEqual([f.id]);
    expect(f.writes).toEqual([batch.line, '\r']);
    await vi.advanceTimersByTimeAsync(31_000);
    await f.scan();
    f.bytes(frame(['❯ scheduled reminder'], batch.line));
    for (let i = 0; i < 4; i++) await f.scan();
    expect(f.waiting()).toEqual([f.id]);
    expect(f.session.hasOwnedExpiredMail).toBe(true);
    f.mail.peekInbox();
    await f.scan();
    expect(f.writes).toEqual([batch.line, '\r']);
    expect(f.waiting()).toEqual([]);
    expect(f.session.hasPendingMailOperation).toBe(false);
    expect(f.mail.audits.filter(a => a.action === 'nudge-released')).toHaveLength(1);
  });

it.each(['styled quote in an answer', 'older identical prompt scrolled into view'])(
  'keeps the ID waiting when the ignored Enter reveals a %s', async kind => {
    const f = await station();
    const rows = kind.startsWith('styled') ? ['● Answer quoting another session:'] : [];
    rows.push(claudeTurn(batch.line), '');
    f.observed.write = data => f.bytes(data === '\r' ? frame(rows, '', true) : frame(['❯ earlier request'], data));
    await f.scan();
    await f.scan();
    expect(f.waiting()).toEqual([f.id]);
    expect(f.mail.deliveryOutcomes).toEqual([]);
    expect(f.session.hasPendingMailOperation).toBe(true);
    expect(f.writes).toEqual([batch.line, '\r']);
  });

it('confirms only the returned IDs even if the next scan misses the receipt deadline', async () => {
  const f = await station(240); // Keep the two-message draft on one row.
  const second = f.mail.send();
  f.observed.write = data => f.bytes(data === '\r' ? f.frame(['❯ scheduled task'], '', true) : f.frame([], data));
  await f.scan();
  expect(f.writes.at(-1)).toBe('\r');
  f.session.noteInboxRead(['other-id']);
  await f.scan();
  expect(f.mail.deliveryOutcomes).toEqual([]);
  await vi.advanceTimersByTimeAsync(24_000);
  const entries = f.mail.mailbox.inbox(f.session.id, { limit: 1 });
  f.session.noteInboxRead(entries.map(entry => entry.id));
  await vi.advanceTimersByTimeAsync(10_000);
  await f.scan();
  await f.scan();
  expect(f.mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [f.id], count: 1 } }]);
  expect(f.waiting()).toEqual([second]);
  expect(f.mail.mailbox.log().find(entry => entry.id === f.id)?.state).toBe('read');
});

it('leaves a partially read batch untouched on restoration and offers its sibling once the editor clears', async () => {
  const f = await station(240);
  const second = f.mail.send();
  const scheduled = ['❯ scheduled task'];
  f.observed.write = data => f.bytes(data === '\r' ? f.frame(scheduled, '', true) : f.frame([], data));
  await f.scan();
  const body = f.writes[0]!;
  await vi.advanceTimersByTimeAsync(31_000);
  const entries = f.mail.mailbox.inbox(f.session.id, { limit: 1 });
  expect(entries.map(entry => entry.id)).toEqual([f.id]);
  f.session.noteInboxRead([f.id]);
  await f.scan();
  f.bytes(f.frame(scheduled, body));
  f.observed.write = data => {
    if (data === '\r') f.mail.peekInbox();
    f.bytes(f.frame(scheduled, data.startsWith('[ShellPuppet]') ? data : ''));
  };
  await f.scan();
  await f.scan();
  await f.scan();
  expect(f.writes).toEqual([body, '\r']);
  f.bytes(f.frame(scheduled));
  await f.scan();
  expect(f.writes).toEqual([body, '\r', batch.line.replace('m1', second), '\r']);
  expect(f.mail.deliveryOutcomes).toEqual([f.id, second].map(id =>
    ({ action: 'nudge', meta: { messageIds: [id], count: 1 } })));
});

it('accepts the original receipt when the draft returns just before expiry', async () => {
  const f = await station();
  f.observed.write = data => f.bytes(data === '\r' ? frame(['❯ other task'], '', true) : frame([], data));
  await f.scan();
  await vi.advanceTimersByTimeAsync(25_000);
  f.bytes(frame([], batch.line));
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r']);
  f.mail.peekInbox();
  await f.scan();
  expect(f.mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [f.id], count: 1 } }]);
});

it('retires timed-out IDs even after an empty editor reappears', async () => {
  const f = await station();
  f.observed.write = data => f.bytes(data === '\r' ? frame(['❯ scheduled reminder'], '', true) :
    frame(['❯ earlier request'], data));
  await f.scan();
  await vi.advanceTimersByTimeAsync(180_000);
  await f.scan();
  expect(f.session.hasOwnedExpiredMail).toBe(true);
  await vi.advanceTimersByTimeAsync(600_000);
  await f.scan();
  expect(f.waiting()).toEqual([]);
  expect(f.writes).toEqual([batch.line, '\r']);
  f.bytes(frame(['❯ scheduled reminder']));
  await f.scan();
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(f.waiting()).toEqual([]);
});

it('releases the hold immediately on a matching late read and leaves a restored line alone', async () => {
  const f = await station();
  const scheduled = ['❯ scheduled reminder'];
  f.observed.write = data => f.bytes(data === '\r' ? frame(scheduled) : frame(['❯ earlier request'], data));
  await f.scan();
  await vi.advanceTimersByTimeAsync(31_000);
  await f.scan();
  expect(f.session.hasOwnedExpiredMail).toBe(true);
  f.session.noteInboxRead(['unrelated']);
  expect(f.session.hasOwnedExpiredMail).toBe(true);
  const entries = f.mail.mailbox.inbox(f.session.id);
  f.session.noteInboxRead(entries.map(entry => entry.id));
  expect(f.session.hasOwnedExpiredMail).toBe(false);
  await f.scan();
  await f.scan();
  f.bytes(frame(scheduled, batch.line));
  f.observed.write = () => f.bytes(frame(scheduled));
  await f.scan();
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(f.mail.deliveryOutcomes).toEqual([]);
  expect(f.session.hasPendingMailOperation).toBe(false);
});

it('offers the unread sibling on the next scan after a partial late read', async () => {
  const f = await station(240);
  const second = f.mail.send();
  f.observed.write = data => f.bytes(data === '\r' ? f.frame([]) : f.frame([], data));
  await f.scan();
  await vi.advanceTimersByTimeAsync(31_000);
  await f.scan();
  expect(f.session.hasOwnedExpiredMail).toBe(true);
  const entries = f.mail.mailbox.inbox(f.session.id, { limit: 1 });
  f.session.noteInboxRead(entries.map(entry => entry.id));
  expect(f.session.hasOwnedExpiredMail).toBe(false);
  expect(f.waiting()).toEqual([second]);
  f.observed.write = data => {
    if (data === '\r') f.mail.peekInbox();
    f.bytes(f.frame([], data === '\r' ? '' : data));
  };
  await f.scan();
  expect(f.writes.slice(2)).toEqual([batch.line.replace('m1', second), '\r']);
  expect(f.mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [second], count: 1 } }]);
});

it('leaves a confirmed line alone when it reappears after the scheduler settled', async () => {
  const f = await station();
  const scheduled = ['❯ scheduled reminder'];
  f.observed.write = data => f.bytes(data === '\r' ? frame(scheduled, '', true) : frame([], data));
  await f.scan();
  const entries = f.mail.mailbox.inbox(f.session.id);
  f.session.noteInboxRead(entries.map(entry => entry.id));
  await f.scan();
  expect(f.session.hasPendingMailOperation).toBe(false);
  await vi.advanceTimersByTimeAsync(610_000);
  f.bytes(frame(scheduled, batch.line));
  f.observed.write = () => f.bytes(frame(scheduled));
  await f.scan();
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(f.waiting()).toEqual([]);
  expect(f.mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [f.id], count: 1 } }]);
});

it('does not write into an active prompt when its output is delayed past two recovery scans', async () => {
  const f = await station();
  let accepted = false;
  let promptActive = false;
  const promptInput: string[] = [];
  f.observed.write = data => {
    if (promptActive) promptInput.push(data);
    else if (data === batch.line) f.bytes(frame([], data));
    else if (data === '\r' && !accepted) {
      accepted = true;
      setTimeout(() => f.bytes(frame([], batch.line)), 20);
      setTimeout(() => { promptActive = true; }, 200);
      setTimeout(() => f.bytes('\x1b[2J\x1b[H? Allow this action?\r\n> Allow\r\n  Cancel'), 45_000);
    }
  };
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r']);
  await vi.advanceTimersByTimeAsync(31_000);
  for (let i = 0; i < 4; i++) await f.scan();
  expect(promptActive).toBe(true);
  expect(promptInput).toEqual([]);
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('bounds repeated clear and redelivery when every Enter is ignored', async () => {
  const f = await station();
  const { mail } = f;
  f.observed.write = data => {
    if (data === batch.line) f.bytes(frame([], data));
    else if (data === '\x15') f.bytes(frame([]));
    else if (data === '\r') setTimeout(() => f.bytes(frame([], batch.line)), 20);
  };
  await f.scan();
  const began = performance.now();
  for (let cycle = 0; cycle < 20; cycle++) {
    await vi.advanceTimersByTimeAsync(31_000);
    for (let step = 0; step < 5; step++) await f.scan();
  }
  const enters = f.writes.filter(value => value === '\r').length;
  const releases = mail.audits.filter(entry => entry.action === 'nudge-released' &&
    (entry.meta as { reason?: string }).reason === UNCONFIRMED_OWN_LINE).length;
  expect(performance.now() - began).toBeGreaterThan(600_000);
  expect({ enters, releases }).toEqual({ enters: 1, releases: 1 });
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(mail.mailbox.log().find(entry => entry.id === f.id)?.state).toBe('waiting');
});
