import { expect, it, onTestFinished, vi } from 'vitest';
import { UNCONFIRMED_OWN_LINE } from '../../src/core/session.js';
import { claudeTurn } from '../integration/nudge-frame.js';
import { recordedMailbox, recordedSession } from '../integration/recorded-nudge.js';

// Synthetic Claude Code frames. The PTY can repaint a partial paste and finish
// its turn without accepting a submit key or receiving any client input.
function station(messaging: { nudgeWhenBusy?: 'queue' | 'hold'; nudgeIntervalMs?: number } = {}, cols = 200,
  wordWrap = false) {
  const f = recordedSession('claude', { cols, rows: cols === 105 ? 24 : 12 });
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const mail = recordedMailbox(f.session, Date.now, messaging);
  const paint = (busy: boolean, draft = '', status = '  ? for shortcuts', submitted?: string, hideCursor = false,
    paintedCaret = false) => {
    const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(cols) + '\x1b[0m';
    const cursor = 2 + draft.replace(/\p{Default_Ignorable_Code_Point}/gu, '').length;
    const cut = wordWrap && draft.length > cols - 4 ? draft.lastIndexOf(' ', cols - 4) : -1;
    const editor = cut > 0 ? ['❯\u00a0' + draft.slice(0, cut), '  ' + draft.slice(cut + 1)] : ['❯\u00a0' + draft];
    const cursorY = cut > 0 ? 5 : 4 + Math.floor(cursor / cols);
    const cursorX = cut > 0 ? editor[1]!.length + 1 : 1 + cursor % cols;
    f.bytes('\x1b[2J\x1b[H' + [submitted ? claudeTurn(submitted) : '❯ earlier request', busy ? '✻ Thinking… (5s)' : '● Finished',
      rule, ...editor, rule, '  Opus 5.5 medium █░░░░░░░░░ 6%', status].join('\r\n') +
      // A reverse-video caret past the body proves focus without proving its submit position.
      `\x1b[${cursorY};${cursorX + Number(paintedCaret)}H` + (paintedCaret ? '\x1b[7m \x1b[0m\x1b[?25l\x1b[1;1H' :
        `\x1b[?25${hideCursor ? 'l' : 'h'}`));
  };
  const tick = async () => {
    const scan = mail.tick();
    await vi.advanceTimersByTimeAsync(2000);
    await scan;
  };
  const settle = async (busy: boolean, draft = '', status = '  ? for shortcuts', owned = false) => {
    paint(busy, draft, status);
    const drained = f.session.snapshot();
    await vi.advanceTimersByTimeAsync(1);
    await drained;
    f.session.nudgeState(Date.now(), undefined, true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.session.nudgeState(Date.now(), undefined, true)).toMatchObject(
      draft ? { ready: false, reason: owned ? 'occupied-own-line' : 'draft' } : { ready: true, queued: busy });
  };
  const notice = (child: string, kind: 'permission' | 'prompt' = 'permission', phase: 'first' | 'reminder' = 'first') => {
    mail.mailbox.register({ kind: 'session', id: child, name: child });
    const { id } = mail.mailbox.send(child, 'recipient', 'private body', undefined, {
      recipient: f.session.id, notice: { episode: 1, parentRevision: 1, kind, phase },
    });
    mail.queue();
    return id;
  };
  const accepts = (busy: boolean, status?: string) => {
    let body = '';
    f.observed.write = data => {
      if (data === '\r') {
        if (!busy) mail.peekInbox();
        paint(busy, '', status, body);
      }
      else { body = data === '\x15' ? '' : data; paint(busy, body, status); }
    };
  };
  const state = (id: string) => mail.mailbox.log().find(m => m.id === id)?.state;
  return { ...f, ...mail, paint, settle, tick, notice, accepts, state };
}

const secondSeat = 'c2-readleaftests-grok';
for (const [label, sequence] of [
  ['c4_fixpin2_read2_glmb', 1881],
  [secondSeat.slice(0, 20), 2047],
  [secondSeat, 2047],
  [secondSeat + 'x', 2047],
] as const) {
  it.each([
    ['permission', 'first'], ['prompt', 'first'], ['permission', 'reminder'], ['prompt', 'reminder'],
  ] as const)(`submits a 105-column idle %s notice in %s phase from ${label}`, async (kind, phase) => {
    const s = station({}, 105, true);
    await s.settle(false);
    s.mailbox.useIdAllocator(() => 'm' + String(sequence + 1));
    const id = s.notice(label, kind, phase);
    s.accepts(false);
    await s.tick();
    const action = kind === 'permission' ? 'needs approval' : 'asks a question';
    const status = phase === 'reminder' ? 'still ' + action : action;
    expect(s.writes).toEqual([`[ShellPuppet] Notice ${id}: ${label} ${status}. Read it with the session_inbox tool.`, '\r']);
    expect(s.state(id)).toBe('nudged');
  });
}

it.each([1_000, 30_000])('reselects an unfinished busy paste at an idle prompt with a %i ms interval', async interval => {
  const s = station({ nudgeIntervalMs: interval });
  await s.settle(true);
  const first = s.send();
  let typedAt = 0;
  s.observed.write = data => { typedAt = Date.now(); s.paint(true, data.slice(0, 20)); };
  await s.tick();
  expect(s.writes).toHaveLength(1);
  expect(s.writes[0]).toContain(first);
  expect(s.session.hasUnconfirmedMail).toBe(true);
  expect(s.audits.find(a => a.action === 'nudge-pending')?.meta).toMatchObject({ messageIds: [first], reason: 'pending-submit' });
  await s.settle(false);
  const later = s.send();
  s.accepts(false);
  if (Date.now() < typedAt + interval) {
    await s.tick();
    expect(s.audits).toContainEqual({ action: 'nudge-held', meta: { reason: 'nudge-interval', messageIds: [later], count: 1 } });
    await vi.advanceTimersByTimeAsync(typedAt + interval - Date.now());
  }
  await s.tick();
  expect(s.state(later)).toBe('nudged');
  expect(s.state(first)).toBe('nudged');
  expect(s.audits.find(a => a.action === 'nudge-expired')?.meta).toMatchObject({ messageIds: [first], reason: 'empty-composer' });
  expect(s.writes.slice(1)).toEqual([expect.stringContaining(later), '\r']);
});

it('does not paste the same busy batch after its unproved queue hint disappears', async () => {
  const s = station({ nudgeIntervalMs: 1_000 }, 170);
  await s.settle(true);
  const first = s.send();
  s.observed.write = data => {
    if (data === '\r') s.paint(true, 'Press up to edit queued messages');
    else s.paint(true, data);
  };
  await s.tick();
  const body = s.writes[0]!;
  expect(s.writes).toEqual([expect.stringContaining(first), '\r']);
  expect(s.audits).toContainEqual({ action: 'nudge-pending', meta: {
    messageIds: [first], count: 1, queued: true, reason: 'pending-confirmation',
  } });

  await vi.advanceTimersByTimeAsync(31_000);
  await s.tick();
  await s.settle(true);
  s.observed.write = data => s.paint(true, data, undefined, body);
  await s.tick();
  expect(s.writes).toEqual([body, '\r']);
  expect(s.state(first)).toBe('waiting');

  const later = s.send();
  s.accepts(true);
  await s.tick();
  expect(s.writes).toEqual([body, '\r', expect.stringContaining(later), '\r']);
  expect(s.writes[2]).not.toContain(first);
  expect(s.state(later)).toBe('nudged');
});

it('releases a stranded busy line ten minutes from its first hold and delivers later mail when the box clears', async () => {
  const s = station({ nudgeIntervalMs: 1_000 }, 170);
  await s.settle(true);
  const first = s.send();
  s.observed.write = data => s.paint(true, data, undefined, undefined, true, true);
  await s.tick();
  expect(s.writes).toEqual([expect.stringContaining(first)]);
  expect(s.audits).toContainEqual({ action: 'nudge-pending', meta: {
    messageIds: [first], count: 1, queued: true, reason: 'pending-submit',
  } });
  await vi.advanceTimersByTimeAsync(31_000);
  await s.tick();
  // Settle the mailbox entry independently of a receipt from the recipient.
  s.mailbox.inbox(s.session.id);
  const later = s.send();
  s.paint(false, s.writes[0], undefined, undefined, true, true);
  await s.tick();
  expect(s.audits).toContainEqual({ action: 'nudge-held', meta: { messageIds: [later], count: 1, reason: 'occupied-own-line' } });

  await vi.advanceTimersByTimeAsync(600_000);
  s.paint(false, s.writes[0]); // A now-provable end caret cannot reclaim the released line.
  await s.tick();
  expect(s.audits.filter(a => a.action === 'nudge-released' &&
    (a.meta as { reason?: string }).reason === 'occupied-own-line')).toHaveLength(1);
  await s.tick();
  expect(s.audits.at(-1)).toEqual({ action: 'nudge-held', meta: { messageIds: [later], count: 1, reason: 'input-occupied' } });
  expect(s.writes).toHaveLength(1);

  await s.settle(true);
  s.accepts(true);
  await s.tick();
  expect(s.writes).toEqual([expect.stringContaining(first), expect.stringContaining(later), '\r']);
  expect(s.state(later)).toBe('nudged');
});

it('never writes after occupied release precedes the expired recovery deadline', async () => {
  const s = station({ nudgeIntervalMs: 1_000 }, 170);
  await s.settle(true);
  const first = s.send();
  s.observed.write = data => s.paint(true, data, undefined, undefined, true, true);
  await s.tick();
  const body = s.writes[0]!;
  expect(s.writes).toEqual([body]);
  s.paint(false, body, undefined, undefined, true, true);
  const painted = s.session.snapshot();
  await vi.advanceTimersByTimeAsync(1);
  await painted;
  expect(s.session.checkMailDeadline()).toBe('occupied-own-line');
  const heldSince = s.session['lastMailBody']!.heldSince!;
  await vi.advanceTimersByTimeAsync(31_000);
  await s.tick();
  const expired = s.session['expiredMail']!;
  expect(expired.releaseAt).toBeGreaterThan(heldSince + 600_000);
  await vi.advanceTimersByTimeAsync(heldSince + 600_000 - performance.now());
  s.paint(false, body);
  await s.tick();
  expect(s.session['mailComposer'](expired).exact).toBe(true);
  for (let scan = 0; scan < 5; scan++) await s.tick();
  expect(performance.now()).toBeLessThan(expired.releaseAt);
  expect(s.writes).toEqual([body]);
  expect(s.session['expiredMail']).toBeUndefined();
  expect(s.session['lastMailBody']).toBeUndefined();
  expect(s.session.hasPendingMailOperation).toBe(false);
  expect(s.audits.filter(a => a.action === 'nudge-released')).toEqual([
    { action: 'nudge-released', meta: { messageIds: [first], count: 1, queued: true, reason: 'occupied-own-line' } },
  ]);
});

it('retires the line when the expired recovery deadline precedes occupied release', async () => {
  const s = station({ nudgeIntervalMs: 1_000 }, 170);
  await s.settle(true);
  const first = s.send();
  s.observed.write = data => s.paint(true, data.slice(0, 20));
  await s.tick();
  const body = s.writes[0]!;
  await vi.advanceTimersByTimeAsync(31_000);
  await s.tick();
  const expired = s.session['expiredMail']!;
  expect(s.session['lastMailBody']?.heldSince).toBeUndefined();

  await vi.advanceTimersByTimeAsync(30_000);
  s.paint(false, body, undefined, undefined, true, true);
  await s.tick();
  const occupiedReleaseAt = s.session['lastMailBody']!.heldSince! + 600_000;
  expect(expired.releaseAt).toBeLessThan(occupiedReleaseAt);

  const later = s.send();
  await vi.advanceTimersByTimeAsync(expired.releaseAt - performance.now());
  s.paint(false, body);
  for (let scan = 0; scan < 5; scan++) await s.tick();
  expect(performance.now()).toBeLessThan(occupiedReleaseAt);
  expect(s.session['mailComposer'](expired).exact).toBe(true);
  expect(s.session.nudgeState(Date.now(), undefined, true).reason).toBe('input-occupied');
  expect(s.writes).toEqual([body]);

  await vi.advanceTimersByTimeAsync(occupiedReleaseAt - performance.now());
  await s.tick();
  expect(s.audits.filter(a => a.action === 'nudge-released')).toEqual([
    { action: 'nudge-released', meta: { messageIds: [first], count: 1, queued: true, reason: 'expired-line-timeout' } },
  ]);
  expect(s.writes).toEqual([body]);
  expect(s.mailbox.waitingNudges(s.session.id, 'typed').map(entry => entry.id)).toEqual([later]);
  expect(s.state(first)).toBe('waiting');

  await s.settle(true);
  s.accepts(true);
  await s.tick();
  expect(s.writes).toEqual([body, expect.stringContaining(later), '\r']);
  expect(s.writes[1]).not.toContain(first);
  expect(s.state(later)).toBe('nudged');
});

it('leaves the editor untouched after an inbox read releases an expired paste', async () => {
  const s = station({ nudgeIntervalMs: 1_000 }, 170);
  await s.settle(true);
  const first = s.send();
  s.observed.write = data => s.paint(true, data, undefined, undefined, true);
  await s.tick();
  const body = s.writes[0]!;
  await vi.advanceTimersByTimeAsync(31_000);
  await s.tick();
  expect(s.session['expiredMail']?.ids).toEqual([first]);

  s.peekInbox();
  const later = s.send();
  s.paint(false, body);
  for (let scan = 0; scan < 5; scan++) await s.tick();
  expect(s.audits.filter(a => a.action === 'nudge-released')).toEqual([
    { action: 'nudge-released', meta: { messageIds: [first], count: 1, queued: true, reason: 'inbox-read' } },
  ]);
  expect(s.state(first)).toBe('nudged');
  expect(s.writes).toEqual([body]);

  await s.settle(true);
  s.accepts(true);
  await s.tick();
  expect(s.writes).toEqual([body, expect.stringContaining(later), '\r']);
});

it('retires the waiting IDs of a submitted busy batch when its notice is withdrawn', async () => {
  const s = station({ nudgeIntervalMs: 1_000 });
  await s.settle(true);
  const first = s.send();
  const noticeId = s.notice('child');
  s.observed.write = data => s.paint(true, data === '\r' ? 'Press up to edit queued messages' : data);
  await s.tick();
  const [body] = s.writes;
  expect(body).toContain(first);
  expect(body).toContain(noticeId);
  expect(s.writes).toEqual([body, '\r']);

  s.mailbox.end('child');
  await s.settle(true);
  const later = s.send();
  s.accepts(true);
  await s.tick();
  await s.tick();
  expect(s.writes).toEqual([body, '\r', expect.stringContaining(later), '\r']);
  expect(s.writes[2]).not.toContain(first);
  expect([first, noticeId, later].map(s.state)).toEqual(['waiting', 'withdrawn', 'nudged']);
});

it.each(['  2 background tasks', '  ⏵⏵ auto mode on · 2 background tasks'])(
  'submits an idle nudge with the background-task status %s', async status => {
    const s = station();
    await s.settle(false, '', status);
    const id = s.send();
    s.accepts(false, status);
    await s.tick();
    expect(s.writes).toEqual([expect.stringContaining(id), '\r']);
    expect(s.state(id)).toBe('nudged');
  });

it('audits idle expiry and release even when the nudge interval exceeds both deadlines', async () => {
  const s = station({ nudgeIntervalMs: 900_000 });
  await s.settle(false);
  const first = s.send();
  s.observed.write = () => s.paint(false, s.writes[0]);
  await s.tick();
  const later = s.send();
  await vi.advanceTimersByTimeAsync(31_000);
  await s.tick();
  for (const id of [first, later]) expect(s.audits).toContainEqual({
    action: 'nudge-held', meta: { messageIds: [id], count: 1, reason: UNCONFIRMED_OWN_LINE },
  });
  await vi.advanceTimersByTimeAsync(600_000);
  await s.tick();
  expect(s.audits.filter(a => a.action === 'nudge-released')).toEqual([
    { action: 'nudge-released', meta: { messageIds: [first], count: 1, reason: UNCONFIRMED_OWN_LINE } },
  ]);
  expect(s.mailbox.waitingNudges(s.session.id, 'typed').map(entry => entry.id)).toEqual([later]);
  expect([first, later].map(s.state)).toEqual(['waiting', 'waiting']);
  expect(s.writes).toEqual([expect.stringContaining(first), '\r']);
});

it('accounts for two arrivals within ten seconds of an unconfirmed submit without client input', async () => {
  const s = station();
  await s.settle(false);
  const first = s.send();
  const firstSentAt = Date.now();
  s.observed.write = () => s.paint(false, s.writes[0]);
  await s.tick();
  expect(s.audits).toContainEqual({ action: 'nudge-unconfirmed', meta: { messageIds: [first], count: 1 } });
  expect(s.session.hasUnconfirmedMail).toBe(true);
  const writes = [...s.writes];

  // The terminal redisplays only part of the unconfirmed body. No client sends a key.
  await s.settle(false, writes[0]!.slice(0, 14));
  const second = s.send();
  await s.tick();
  const third = s.send();
  expect(Date.now() - firstSentAt).toBeLessThan(10_000);
  await s.tick();
  for (const id of [second, third]) {
    expect(s.audits).toContainEqual({ action: 'nudge-held', meta: { messageIds: [id], count: 1, reason: 'draft' } });
  }
  expect(s.session.hasUnconfirmedMail).toBe(true);
  expect(s.writes).toEqual(writes);
  await vi.advanceTimersByTimeAsync(30_000);
  await s.tick();
  expect(s.audits).toContainEqual({ action: 'nudge-expired', meta: { messageIds: [first], count: 1, reason: UNCONFIRMED_OWN_LINE } });
  expect(s.session.hasUnconfirmedMail).toBe(false);
  expect(s.writes).toEqual(writes);

  await s.settle(false);
  s.accepts(false);
  await s.tick();
  expect(s.writes).toEqual(writes);
  s.paint(false, writes[0]);
  for (let i = 0; i < 5; i++) await s.tick();
  expect(s.writes).toEqual(writes);
  expect([first, second, third].map(s.state)).toEqual(['waiting', 'waiting', 'waiting']);
});

it('leaves a submitted idle notice alone after it and two replacements are withdrawn', async () => {
  const s = station({ nudgeIntervalMs: 30_000 });
  await s.settle(false);
  const first = s.notice('alpha');
  s.observed.write = () => s.paint(false, s.writes[0]);
  await s.tick();
  expect(s.audits).toContainEqual({ action: 'nudge-unconfirmed', meta: { messageIds: [first], count: 1 } });
  s.mailbox.end('alpha');
  for (const child of ['beta', 'gamma']) {
    const id = s.notice(child);
    await s.tick();
    expect(s.audits).toContainEqual({ action: 'nudge-held', meta: { messageIds: [id], count: 1, reason: 'nudge-interval' } });
    s.mailbox.end(child);
    expect(s.state(id)).toBe('withdrawn');
  }
  const later = s.send();
  await vi.advanceTimersByTimeAsync(30_000);
  s.accepts(false);
  await s.tick();
  await s.tick();
  expect(s.audits.find(a => a.action === 'nudge-pending-stale')?.meta).toMatchObject({ messageIds: [first] });
  expect(s.writes).toEqual([expect.stringContaining(first), '\r']);
  expect(s.state(later)).toBe('waiting');
});

function paintSubmitted(s: ReturnType<typeof station>, afterEnter: (body: string) => string) {
  s.observed.write = data => {
    if (data === '\r') s.paint(false, afterEnter(s.writes[0] ?? ''));
    else s.paint(false, data);
  };
}

it('types the next mail when a submitted idle notice is withdrawn and the input box is empty', async () => {
  const s = station();
  await s.settle(false);
  const first = s.notice('alpha');
  paintSubmitted(s, () => '');
  await s.tick();
  expect(s.writes).toEqual([expect.stringContaining(first), '\r']);
  expect(s.audits).toContainEqual({ action: 'nudge-pending', meta: {
    messageIds: [first], count: 1, reason: 'pending-confirmation',
  } });
  expect(s.state(first)).toBe('waiting');

  s.mailbox.end('alpha');
  const later = s.send();
  s.accepts(false);
  await s.tick();
  await s.tick();
  expect(s.audits.find(a => a.action === 'nudge-pending-stale')?.meta).toMatchObject({
    messageIds: [first], reason: 'notice-no-longer-waiting',
  });
  expect(s.audits.find(a => a.action === 'nudge-expired' &&
    (a.meta as { reason?: string }).reason === UNCONFIRMED_OWN_LINE)).toBeUndefined();
  expect(s.session.pendingMailReason).not.toBe(UNCONFIRMED_OWN_LINE);
  expect(s.writes.some(line => line.includes('\x15'))).toBe(false);
  expect(s.writes).toEqual([expect.stringContaining(first), '\r', expect.stringContaining(later), '\r']);
  expect(s.state(later)).toBe('nudged');
  expect(s.state(first)).toBe('withdrawn');
});

it('types the next mail after the confirmation deadline when a withdrawn idle notice left an empty box', async () => {
  const s = station({ nudgeIntervalMs: 180_000 });
  await s.settle(false);
  const first = s.notice('alpha');
  paintSubmitted(s, () => '');
  await s.tick();
  s.mailbox.end('alpha');
  const later = s.send();
  await vi.advanceTimersByTimeAsync(31_000);
  await s.tick();
  expect(s.session.pendingMailReason).not.toBe(UNCONFIRMED_OWN_LINE);
  expect(s.audits.find(a => a.action === 'nudge-expired' &&
    (a.meta as { reason?: string }).reason === UNCONFIRMED_OWN_LINE)).toBeUndefined();
  expect(s.writes).toEqual([expect.stringContaining(first), '\r']);

  await vi.advanceTimersByTimeAsync(150_000);
  s.accepts(false);
  await s.tick();
  await s.tick();
  expect(s.writes).toEqual([expect.stringContaining(first), '\r', expect.stringContaining(later), '\r']);
  expect(s.state(later)).toBe('nudged');
  expect(s.writes.some(line => line.includes('\x15'))).toBe(false);
});

it.each(['exact', 'partial'] as const)(
  'keeps the unconfirmed hold when a withdrawn idle notice leaves the %s line in the box', async shape => {
    const s = station({ nudgeIntervalMs: 1_000 });
    await s.settle(false);
    const first = s.notice('alpha');
    paintSubmitted(s, body => shape === 'partial' ? body.slice(0, 40) : body);
    await s.tick();
    expect(s.writes).toEqual([expect.stringContaining(first), '\r']);
    s.mailbox.end('alpha');
    const later = s.send();
    await vi.advanceTimersByTimeAsync(31_000);
    await s.tick();
    await s.tick();
    expect(s.audits).toContainEqual({ action: 'nudge-expired', meta: {
      messageIds: [first], count: 1, reason: UNCONFIRMED_OWN_LINE,
    } });
    expect(s.session.pendingMailReason).toBe(UNCONFIRMED_OWN_LINE);
    expect(s.writes).toEqual([expect.stringContaining(first), '\r']);
    expect(s.writes.some(line => line.includes('\x15'))).toBe(false);
    expect(s.state(later)).toBe('waiting');
    expect(s.state(first)).toBe('withdrawn');
  });

it('still needs an inbox read when a withdrawn notice shares its batch with waiting mail', async () => {
  const s = station({ nudgeIntervalMs: 1_000 });
  await s.settle(false);
  const mail = s.send();
  const notice = s.notice('alpha');
  paintSubmitted(s, () => '');
  await s.tick();
  expect(s.writes[0]).toContain(mail);
  expect(s.writes[0]).toContain(notice);
  expect(s.writes).toEqual([expect.any(String), '\r']);
  expect([mail, notice].map(s.state)).toEqual(['waiting', 'waiting']);

  s.mailbox.end('alpha');
  const later = s.send();
  await vi.advanceTimersByTimeAsync(31_000);
  await s.tick();
  expect(s.audits).toContainEqual({ action: 'nudge-expired', meta: {
    messageIds: [mail, notice], count: 2, reason: UNCONFIRMED_OWN_LINE,
  } });
  expect(s.session.pendingMailReason).toBe(UNCONFIRMED_OWN_LINE);
  expect(s.writes).toEqual([expect.any(String), '\r']);
  expect(s.state(mail)).toBe('waiting');
  expect(s.state(later)).toBe('waiting');

  s.peekInbox();
  await s.tick();
  expect(s.audits.find(a => a.action === 'nudge-released')?.meta).toMatchObject({ reason: 'inbox-read' });
  expect(s.state(mail)).toBe('nudged');
  expect(s.state(notice)).toBe('withdrawn');
});

it.each([false, true])('clears a withdrawn notice after stale cleanup times out, invisible %s', async invisible => {
  const s = station({ nudgeIntervalMs: 1_000 });
  await s.settle(false);
  const first = s.notice('alpha');
  s.observed.write = data => s.paint(false, data.slice(0, 20));
  await s.tick();
  expect(s.writes).toHaveLength(1);
  expect(s.audits.find(a => a.action === 'nudge-pending')?.meta).toMatchObject({
    messageIds: [first], reason: 'pending-submit',
  });
  s.mailbox.end('alpha');
  const later = s.send();
  await vi.advanceTimersByTimeAsync(30_000);
  await s.tick();
  expect(s.audits.find(a => a.action === 'nudge-expired')?.meta).toMatchObject({
    messageIds: [first], reason: 'stale-cleanup-timeout',
  });
  expect(s.writes).toHaveLength(1);
  s.paint(false, s.writes[0]! + (invisible ? '\u200b' : ''));
  s.accepts(false);
  await s.tick();
  if (invisible) {
    // The pre-submit partial paste never proved this suffix came from Enter.
    expect(s.writes).toHaveLength(1);
    s.paint(false, s.writes[0]);
    await s.tick();
  }
  expect(s.writes[1]).toBe('\x15');
  for (let i = 0; i < 4; i++) await s.tick();
  expect(s.writes).toEqual([expect.stringContaining(first), '\x15', expect.stringContaining(later), '\r']);
  expect(s.state(later)).toBe('nudged');
});

it('leaves an expired idle notice untouched if withdrawn before the next scan', async () => {
  const s = station({ nudgeIntervalMs: 1_000 });
  await s.settle(false);
  const first = s.notice('alpha');
  s.observed.write = data => { if (data !== '\r') s.paint(false, data); };
  await s.tick();
  expect(s.session.hasUnconfirmedMail).toBe(true);
  s.session['expireMail']('confirmation-timeout');
  const enters = s.writes.filter(data => data === '\r').length;
  s.mailbox.end('alpha');
  const later = s.send();
  s.accepts(false);
  await vi.advanceTimersByTimeAsync(1_000);
  await s.tick();
  expect(s.writes.filter(data => data === '\r')).toHaveLength(enters);
  for (let i = 0; i < 4; i++) await s.tick();
  expect(s.writes).toEqual([expect.stringContaining(first), '\r']);
  expect(s.state(first)).toBe('withdrawn');
  expect(s.state(later)).toBe('waiting');
});

it.each([false, true])('releases a withdrawn combined notice after the turn, exact echo %s', async exact => {
  const s = station();
  await s.settle(true);
  const ids = [s.notice('alpha'), s.notice('beta')];
  s.observed.write = data => {
    s.paint(true, exact ? data : data.slice(0, 20));
    s.mailbox.end('alpha');
    s.mailbox.end('beta');
  };
  await s.tick();
  expect(s.writes[0]).toContain('notices:');
  for (const id of ids) expect(s.writes[0]).toContain(id);
  expect(ids.map(s.state)).toEqual(['withdrawn', 'withdrawn']);
  await s.settle(false);
  const later = s.notice('gamma');
  s.accepts(false);
  await s.tick();
  await s.tick();
  expect(s.state(later)).toBe('nudged');
  expect(s.audits.find(a => a.action === 'nudge-pending-stale')?.meta).toMatchObject({ messageIds: ids });
});

it.each(['mail', 'notice'])('audits the accepted %s body before any submit key', async kind => {
  const s = station();
  await s.settle(true);
  const id = kind === 'mail' ? s.send() : s.notice('child');
  let recordedAtKey = false;
  s.observed.write = data => {
    if (data === '\r') recordedAtKey = s.audits.some(a => a.action === 'nudge-typed');
    s.paint(true, data === '\r' ? '' : data);
  };
  await s.tick();
  expect(s.writes[0]).toContain(id);
  expect(s.audits.find(a => a.action === 'nudge-typed')?.meta).toMatchObject({ messageIds: [id], queued: true });
  expect(recordedAtKey).toBe(true);
  expect(s.state(id)).toBe('nudged');
});

it('holds a running turn in wake-up only mode and delivers once the turn ends', async () => {
  const s = station({ nudgeWhenBusy: 'hold' });
  await s.settle(true);
  const id = s.send();
  await s.tick();
  expect(s.writes).toEqual([]);
  expect(s.audits).toContainEqual({ action: 'nudge-held', meta: { messageIds: [id], count: 1, reason: 'busy' } });
  await s.settle(false);
  s.accepts(false);
  await s.tick();
  expect(s.state(id)).toBe('nudged');
});

it.each([false, true])('handles a withdrawn notice restored after confirmation, intervening input %s', async edited => {
  const s = station();
  await s.settle(true);
  const ids = [s.notice('alpha'), s.notice('beta')];
  s.accepts(true);
  await s.tick();
  expect(ids.map(s.state)).toEqual(['nudged', 'nudged']);
  const restored = s.writes[0]!;
  s.mailbox.end('alpha');
  s.mailbox.end('beta');
  if (edited) {
    await s.session.writeBinary(Buffer.from(restored));
    await vi.advanceTimersByTimeAsync(11_000);
  }
  await s.settle(false, restored, undefined, !edited);
  const later = s.notice('gamma');
  s.accepts(false);
  await s.tick();
  if (edited) {
    expect(s.writes).toEqual([restored, '\r', restored]);
    expect(s.state(later)).toBe('waiting');
    expect(s.audits).toContainEqual({ action: 'nudge-held', meta: { reason: 'draft', count: 1, messageIds: [later] } });
    return;
  }
  await s.tick();
  await s.tick();
  expect(s.writes).toEqual([restored, '\r', '\x15', expect.stringContaining(later), '\r']);
  expect(s.state(later)).toBe('nudged');
});

it('drops a combined notice withdrawn while its write is queued', async () => {
  const s = station();
  await s.settle(false);
  const ids = [s.notice('alpha'), s.notice('beta')];
  let release!: () => void;
  s.session['writeChain'] = new Promise<void>(resolve => { release = resolve; });
  const queued = s.tick();
  s.mailbox.end('alpha');
  s.mailbox.end('beta');
  release();
  await queued;
  expect(s.writes).toEqual([]);
  expect(ids.map(s.state)).toEqual(['withdrawn', 'withdrawn']);
});

it('clears a restored peer nudge once its original batch has been read', async () => {
  const s = station();
  await s.settle(true);
  const first = s.send();
  s.accepts(true);
  await s.tick();
  expect(s.state(first)).toBe('nudged');
  s.mailbox.inbox(s.session.id);
  const restored = s.writes[0]!;
  await s.settle(false, restored, undefined, true);
  const later = s.send();
  s.accepts(false);
  await s.tick();
  await s.tick();
  expect(s.writes).toEqual([restored, '\r', '\x15', expect.stringContaining(later), '\r']);
  expect(s.state(later)).toBe('nudged');
});

it('records a draft hold for each waiting ID and preserves Escape and Ctrl+C', async () => {
  const s = station();
  await s.settle(false, 'unfinished reply');
  const first = s.send();
  await s.tick();
  const later = s.send();
  await s.tick();
  for (const id of [first, later]) {
    expect(s.audits).toContainEqual({ action: 'nudge-held', meta: { reason: 'draft', messageIds: [id], count: 1 } });
  }
  expect(s.writes).toEqual([]);
  await s.session.writeBinary(Buffer.from('\x1b'));
  await s.session.writeBinary(Buffer.from('\x03'));
  expect(s.writes).toEqual(['\x1b', '\x03']);
});

it('expires a scan waiting for its input slot without writing its old batch later', async () => {
  const s = station();
  await s.settle(false);
  let release!: () => void;
  s.session['writeChain'] = new Promise<void>(resolve => { release = resolve; });
  const first = s.send();
  try {
    await s.tick();
    expect(s.audits).toContainEqual({ action: 'nudge-held', meta: { reason: 'input-queue', messageIds: [first], count: 1 } });
  } finally { release(); }
  await s.session['writeChain'];
  expect(s.writes).toEqual([]);
  const later = s.send();
  s.accepts(false);
  await s.tick();
  expect([first, later].map(s.state)).toEqual(['nudged', 'nudged']);
});
