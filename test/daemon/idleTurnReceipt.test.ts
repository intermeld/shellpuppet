import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { claudeTurn } from '../integration/nudge-frame.js';
import { batch, recordedMailbox, recordedSession } from '../integration/recorded-nudge.js';

beforeEach(() => vi.useFakeTimers({ now: 60_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }));
afterEach(() => vi.useRealTimers());

const cols = 112;
const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(cols - 1) + '\x1b[0m';
function frame(turns: string[], draft = '', busy = false) {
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
  f.bytes(frame(['❯ earlier request']));
  await advance(f.settle());
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  return { ...f, mail, id, scan: async () => {
    await vi.advanceTimersByTimeAsync(1);
    if (f.session.hasRestoredMail) mail.queue();
    return advance(mail.tick());
  },
    waiting: () => mail.mailbox.waitingNudges(f.session.id, 'typed').map(entry => entry.id) };
}

// Start with an expired attempt and an exact retained line. Each scan advances
// the fake clock by two seconds. The clear itself must precede a new paste.
async function recover(f: Awaited<ReturnType<typeof station>>, accept: () => void) {
  f.observed.write = data => {
    if (data === '\r') accept();
    else f.bytes(frame([], data === '\x15' ? '' : data));
  };
  await f.scan();
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r']);
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r', '\x15']);
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r', '\x15', batch.line, '\r']);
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
    meta: { messageIds: [f.id], count: 1, reason: 'confirmation-timeout' } });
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

it('gives a running turn the same receipt window after a checked recovery Enter', async () => {
  const f = await station();
  f.observed.write = data => { if (data !== '\r') f.bytes(frame([], data)); };
  await f.scan();
  await vi.advanceTimersByTimeAsync(31_000);
  await f.scan();
  expect(f.session.hasOwnedExpiredMail).toBe(true);
  f.bytes(frame([], batch.line));
  await recover(f, () => f.bytes(frame([], '', true)));
  await vi.advanceTimersByTimeAsync(45_000);
  await f.scan();
  expect(f.session.hasUnconfirmedMail).toBe(true);
  expect(f.session.hasOwnedExpiredMail).toBe(false);
  f.mail.peekInbox();
  await f.scan();
  expect(f.mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [f.id], count: 1 } }]);
  expect(f.writes).toEqual([batch.line, '\r', '\x15', batch.line, '\r']);
});

it.each(['pending', 'expired'])('requires a fresh editor before retrying idle mail (%s)', async phase => {
  const f = await station();
  f.observed.write = data => { if (data === batch.line) f.bytes(frame([], data)); };
  await f.scan();
  if (phase === 'expired') await vi.advanceTimersByTimeAsync(31_000);
  // Update the status line and restore the cursor. The draft still looks exact.
  f.bytes('\x1b7\x1b[1;1H● Finished.\x1b8');
  await f.scan();
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(f.waiting()).toEqual([f.id]);

  if (phase === 'pending') {
    await vi.advanceTimersByTimeAsync(31_000);
    await f.scan();
  }
  f.bytes(frame([], batch.line));
  await recover(f, () => f.mail.peekInbox());
  await f.scan();
  expect(f.waiting()).toEqual([]);
});

it('recovers a dropped idle Enter only after expiry and two separated idle scans (#392)', async () => {
  const f = await station();
  const enters: number[] = [];
  f.observed.write = data => {
    if (data !== '\r') f.bytes(frame([], data));
    else {
      enters.push(performance.now());
      if (enters.length === 1) setTimeout(() => f.bytes(frame([], batch.line)), 20);
    }
  };
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r']);
  await vi.advanceTimersByTimeAsync(enters[0]! + 29_990 - performance.now());
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r']);
  await f.scan();
  expect(f.session.hasOwnedExpiredMail).toBe(true);
  await recover(f, () => f.mail.peekInbox());
  expect(f.waiting()).toEqual([]);
});

it.each(['running turn', 'moved caret', 'personal draft', 'PTY write'])(
  'discards the first idle observation after a %s', async kind => {
    const f = await station();
    f.observed.write = data => {
      if (data === batch.line || data === '\r') f.bytes(frame([], batch.line));
    };
    await f.scan();
    await vi.advanceTimersByTimeAsync(31_000);
    await f.scan();
    await f.scan();
    const report = '\x1b[I';
    if (kind === 'PTY write') await f.session.writeBinary(Buffer.from(report), { terminalReport: true });
    else if (kind === 'moved caret') f.bytes('\x1b[1D');
    else f.bytes(frame([], kind === 'personal draft' ? 'my text' : batch.line, kind === 'running turn'));
    await f.scan();
    f.bytes(frame([], batch.line));
    if (kind === 'PTY write') {
      await vi.advanceTimersByTimeAsync(5_000);
      await f.scan();
      expect(f.writes).toEqual([batch.line, '\r', report]);
    } else await recover(f, () => f.mail.peekInbox());
  });

it.each(['between scans', 'after the clear', 'during the fresh paste'])(
  'ends recovery on a late non-marking inbox read %s', async phase => {
    const f = await station();
    f.observed.write = data => f.bytes(frame([], data === '\x15' ? '' : batch.line));
    await f.scan();
    await vi.advanceTimersByTimeAsync(31_000);
    await f.scan(); // Expire, then take the first observation.
    await f.scan();
    if (phase !== 'between scans') {
      await vi.advanceTimersByTimeAsync(3_000);
      await f.scan();
      expect(f.writes.at(-1)).toBe('\x15');
    }
    if (phase === 'during the fresh paste') {
      f.observed.write = data => {
        f.bytes(frame([], data === '\x15' ? '' : data));
        if (data === batch.line) f.mail.peekInbox();
      };
      await f.scan();
    } else f.mail.peekInbox();
    await f.scan();
    await f.scan();
    expect(f.waiting()).toEqual([]);
    expect(f.writes.filter(key => key === '\r')).toHaveLength(1);
    expect(f.writes.filter(key => key === batch.line)).toHaveLength(phase === 'during the fresh paste' ? 2 : 1);
  });

it.each(['running turn', 'different draft'])('withholds the fresh Enter when recovery encounters a %s', async changed => {
  const f = await station();
  f.observed.write = () => f.bytes(frame([], batch.line));
  await f.scan();
  await vi.advanceTimersByTimeAsync(31_000);
  await f.scan();
  await f.scan();
  await vi.advanceTimersByTimeAsync(3_000);
  f.observed.write = data => {
    if (data === '\x15') f.bytes(frame([]));
    if (data === batch.line) f.bytes(frame([], changed === 'different draft' ? 'my draft' : data, changed === 'running turn'));
  };
  await f.scan();
  await f.scan();
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r', '\x15', batch.line]);
  await vi.advanceTimersByTimeAsync(31_000);
  await f.scan();
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r', '\x15', batch.line]);
  expect(f.waiting()).toEqual([f.id]);
});

it.each(['review probe', 'captured scheduled turn', 'past confirmation timeout', 'already finished'] as const)(
  'retries the original waiting ID when an unrelated turn restores the idle draft (%s)', async kind => {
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
    const accepted = frame(['❯ scheduled reminder', '', claudeTurn(batch.line), '']);
    await recover(f, () => f.bytes(kind === 'past confirmation timeout' ? frame(['❯ another reminder'], '', true) : accepted));
    if (kind === 'past confirmation timeout') {
      await f.scan();
      expect(f.waiting()).toEqual([f.id]);
      expect(f.mail.deliveryOutcomes).toEqual([]);
      f.bytes(accepted);
    }
    expect(f.waiting()).toEqual([f.id]);
    expect(f.mail.deliveryOutcomes).toEqual([]);
    f.mail.peekInbox();
    await f.scan();
    expect(f.writes).toEqual([batch.line, '\r', '\x15', batch.line, '\r']);
    expect(f.waiting()).toEqual([]);
    expect(f.session.hasPendingMailOperation).toBe(false);
    expect(f.mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [f.id], count: 1 } }]);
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
  f.observed.write = data => f.bytes(data === '\r' ? frame(['❯ scheduled task'], '', true) : frame([], data));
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

it('cleans a partially read batch on restoration and types only its remaining ID', async () => {
  const f = await station(240);
  const second = f.mail.send();
  const scheduled = ['❯ scheduled task'];
  f.observed.write = data => f.bytes(data === '\r' ? frame(scheduled, '', true) : frame([], data));
  await f.scan();
  const body = f.writes[0]!;
  await vi.advanceTimersByTimeAsync(31_000);
  const entries = f.mail.mailbox.inbox(f.session.id, { limit: 1 });
  expect(entries.map(entry => entry.id)).toEqual([f.id]);
  f.session.noteInboxRead([f.id]);
  await f.scan();
  f.bytes(frame(scheduled, body));
  f.observed.write = data => {
    if (data === '\r') f.mail.peekInbox();
    f.bytes(frame(scheduled, data.startsWith('[ShellPuppet]') ? data : ''));
  };
  await f.scan();
  await f.scan();
  await f.scan();
  expect(f.writes).toEqual([body, '\r', '\x15', batch.line.replace('m1', second), '\r']);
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

it('requires the retained line even after the recovery hold times out', async () => {
  const f = await station();
  f.observed.write = data => f.bytes(data === '\r' ? frame(['❯ scheduled reminder'], '', true) :
    frame(['❯ earlier request'], data));
  await f.scan();
  await vi.advanceTimersByTimeAsync(180_000);
  await f.scan();
  expect(f.session.hasOwnedExpiredMail).toBe(true);
  await vi.advanceTimersByTimeAsync(600_000);
  await f.scan();
  expect(f.waiting()).toEqual([f.id]);
  expect(f.writes).toEqual([batch.line, '\r']);
  f.bytes(frame(['❯ scheduled reminder']));
  await f.scan();
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(f.waiting()).toEqual([f.id]);
});

it('releases an expired line immediately on a matching late read and cleans it if restored', async () => {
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
  expect(f.writes).toEqual([batch.line, '\r', '\x15']);
  expect(f.mail.deliveryOutcomes).toEqual([]);
  expect(f.session.hasPendingMailOperation).toBe(false);
});

it('offers the unread sibling on the next scan after a partial late read', async () => {
  const f = await station(240);
  const second = f.mail.send();
  f.observed.write = data => f.bytes(data === '\r' ? frame([]) : frame([], data));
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
    f.bytes(frame([], data === '\r' ? '' : data));
  };
  await f.scan();
  expect(f.writes.slice(2)).toEqual([batch.line.replace('m1', second), '\r']);
  expect(f.mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [second], count: 1 } }]);
});

it('cleans up a confirmed line that reappears after the scheduler settled', async () => {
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
  expect(f.writes).toEqual([batch.line, '\r', '\x15']);
  expect(f.waiting()).toEqual([]);
  expect(f.mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [f.id], count: 1 } }]);
});
