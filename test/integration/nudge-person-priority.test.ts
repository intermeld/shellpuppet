import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildNudgeBatch } from '../../src/core/mailbox.js';
import { submitOutcome } from '../../src/core/session.js';
import { frame, modules } from './nudge-frame.js';
import { batch, recordedMailbox, recordedSession } from './recorded-nudge.js';

beforeEach(() => { vi.useFakeTimers({ now: 60_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); });

describe.each(modules)('%s mailbox', agent => {
  it.each([
    ['text', 'x'], ['bracketed paste', '\x1b[200~two\rrows\x1b[201~'], ['raw paste', 'first\nsecond'],
    ['Enter', '\r'], ['Escape', '\x1b'], ['Ctrl+C', '\x03'],
  ])('yields its exact body to %s and retries on a later scan', async (_label, first) => {
    const f = recordedSession(agent, { cols: 128, rows: 24 });
    const paint = (body: string) => f.bytes(frame(agent, 128, 'word', body));
    const mail = recordedMailbox(f.session);
    const id = mail.send();
    paint('');
    await Promise.all([f.settle(), vi.advanceTimersByTimeAsync(2000)]);
    let interrupt = true;
    let viewer: Promise<unknown> | undefined;
    f.observed.write = data => {
      if (data === batch.line) {
        paint(data);
        if (interrupt) {
          viewer = f.session['renderer'].flush().then(() => Promise.all([
            f.session.writeBinary(Buffer.from(first)), f.session.write('next', { humanInput: true }),
          ]));
        }
      } else if (data === '\r') {
        if (!interrupt && agent === 'claude') mail.peekInbox();
        f.bytes(frame(agent, 128, 'word', '', batch.line));
      }
      else if (data === '\x15') paint('');
    };
    const firstScan = mail.tick();
    await vi.advanceTimersByTimeAsync(3000);
    await firstScan;
    await viewer;
    expect(f.writes).toEqual([batch.line, '\x15', first, 'next']);
    expect(mail.audits).toContainEqual({ action: 'nudge-held', meta: {
      reason: 'other-input-arrived', messageIds: [id], count: 1, acceptedChars: batch.line.length,
    } });
    expect(mail.audits.some(row => row.action === 'nudge-submitted')).toBe(false);
    expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'waiting' }]);

    interrupt = false;
    paint('');
    await vi.advanceTimersByTimeAsync(12_000);
    const retry = mail.tick();
    await vi.advanceTimersByTimeAsync(3000);
    await retry;
    expect(f.writes).toEqual([batch.line, '\x15', first, 'next', batch.line, '\r']);
    expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'nudged' }]);
  });
});

it.each(['exact', 'edited', 'moved caret', 'missing'])('checks a late Hermes mail echo on the first viewer key (%s)', async state => {
  const f = recordedSession('hermes', { cols: 128, rows: 24 });
  const paint = (body: string) => f.bytes(frame('hermes', 128, 'word', body));
  paint('');
  await Promise.all([f.settle(), vi.advanceTimersByTimeAsync(2000)]);
  // A partial repaint leaves the mail unsubmitted when the echo wait ends.
  f.observed.write = data => { if (data === batch.line) paint(data.slice(0, 4)); };
  const delivery = f.deliver();
  await vi.advanceTimersByTimeAsync(5000);
  expect(await delivery).toMatchObject({ outcome: 'wait' });
  expect(f.writes).toEqual([batch.line]);
  if (state !== 'missing') paint(batch.line + (state === 'edited' ? '!' : ''));
  if (state === 'moved caret') f.bytes('\x1b[D');
  await Promise.all([f.session.snapshot(), vi.advanceTimersByTimeAsync(10)]);
  await f.session.writeBinary(Buffer.from('hello'));
  await f.session.write(' world', { humanInput: true });
  expect(f.writes).toEqual([batch.line, ...(state === 'exact' ? ['\x15'] : []), 'hello', ' world']);
});

it('rechecks Hermes mail echoed between interruption and the first viewer write', async () => {
  const f = recordedSession('hermes', { cols: 128, rows: 24 });
  f.bytes(frame('hermes', 128, 'word', ''));
  await Promise.all([f.settle(), vi.advanceTimersByTimeAsync(2000)]);
  const delivery = f.deliver();
  await vi.advanceTimersByTimeAsync(45);
  expect(f.writes).toEqual([batch.line]);
  // Put the delayed repaint in the queue ahead of the viewer. The viewer
  // interrupts the paste before the repaint has even started.
  const echo = f.session['queueInput'](async () => {
    f.bytes(frame('hermes', 128, 'word', batch.line));
    await f.session.snapshot();
  });
  const viewer = f.session.write('hello', { humanInput: true });
  await vi.advanceTimersByTimeAsync(10);
  await Promise.all([echo, viewer]);
  expect(await delivery).toMatchObject({ outcome: 'wait', reason: 'other-input-arrived' });
  expect(f.writes).toEqual([batch.line, '\x15', 'hello']);
});

it('passes viewer keys immediately when Hermes has not echoed the mail', async () => {
  const f = recordedSession('hermes', { cols: 128, rows: 24 });
  f.bytes(frame('hermes', 128, 'word', ''));
  await Promise.all([f.settle(), vi.advanceTimersByTimeAsync(2000)]);
  const delivery = f.deliver();
  await vi.advanceTimersByTimeAsync(45);
  expect(f.writes).toEqual([batch.line]);
  await f.session.writeBinary(Buffer.from('hello'));
  expect(await delivery).toMatchObject({ outcome: 'wait', reason: 'other-input-arrived' });
  f.bytes(frame('hermes', 128, 'word', batch.line));
  await Promise.all([f.session.snapshot(), vi.advanceTimersByTimeAsync(10)]);
  await f.session.writeBinary(Buffer.from('!'));
  expect(f.writes).toEqual([batch.line, 'hello', '!']);
});

describe.each(['mail', 'scheduled reminder'])('a late Qoder echo of unsent %s', source => {
  it.each(['exact', 'edited', 'moved caret'])('protects the viewer reply when the line is %s', async state => {
    const f = recordedSession('qoder', { cols: 128, rows: 24 });
    const paint = (body: string) => f.bytes(frame('qoder', 128, 'word', body));
    const mail = recordedMailbox(f.session);
    paint('');
    await Promise.all([f.settle(), vi.advanceTimersByTimeAsync(2000)]);
    const line = source === 'mail' ? batch.line : source;
    if (source === 'mail') mail.send();
    const delivery = source === 'mail' ? mail.tick() : mail.due();
    await vi.advanceTimersByTimeAsync(5000);
    await delivery;
    expect(f.writes).toEqual([line]);
    paint(line + (state === 'edited' ? '!' : ''));
    if (state === 'moved caret') f.bytes('\x1b[D');
    await Promise.all([f.session.snapshot(), vi.advanceTimersByTimeAsync(10)]);
    if (source === 'mail') await f.session.writeBinary(Buffer.from('reply'));
    else await f.session.write('reply', { humanInput: true });
    expect(f.writes).toEqual(state === 'exact' ? [line, '\x15', 'reply'] : [line, 'reply']);
    if (source === 'mail') expect(mail.mailbox.waitingNudges(f.session.id, 'typed')).toMatchObject([{ state: 'waiting' }]);
    else if (state === 'exact') expect(f.session.nudgePendingLine()).toBeNull();
  });
});

it.each([
  { path: 'mailbox', afterRelease: false }, { path: 'mailbox', afterRelease: true },
  { path: 'parent notice', afterRelease: false },
] as const)('counts accepted $path bytes when the viewer interrupts after Enter (prior hold released: $afterRelease)', async ({ path, afterRelease }) => {
  const f = recordedSession('claude', { cols: 128, rows: 24 });
  const paint = (body: string) => f.bytes(frame('claude', 128, 'word', body));
  const mail = recordedMailbox(f.session);
  if (path === 'mailbox') mail.send();
  else {
    mail.mailbox.register({ kind: 'session', id: 'child', name: 'child' });
    mail.mailbox.send('child', f.session.id, 'notice', undefined, { recipient: f.session.id,
      notice: { phase: 'first', kind: 'permission', episode: 1, parentRevision: 1 } });
    mail.queue();
  }
  let waiting = buildNudgeBatch(mail.mailbox.waitingNudges(f.session.id, 'typed'));
  const delivery = vi.spyOn(f.session, 'deliverMailNudge');
  paint('');
  const settled = f.settle();
  await vi.advanceTimersByTimeAsync(2000);
  await settled;
  let interrupt = !afterRelease;
  let viewer: Promise<string> | undefined;
  f.observed.write = data => {
    if (data === waiting.line) paint(data);
    else if (data === '\r') {
      if (interrupt) viewer = f.session.write('v', { humanInput: true });
      else paint(waiting.line);
    }
  };
  const tick = async () => {
    const scan = mail.tick();
    await vi.advanceTimersByTimeAsync(5000);
    await scan;
  };
  const prior: string[] = [];
  if (afterRelease) {
    await tick();
    prior.push(waiting.line, '\r');
    mail.send();
    await vi.advanceTimersByTimeAsync(31_000);
    await tick();
    await tick();
    expect(f.session.pendingMailReason).toBe('unconfirmed-own-line');
    expect(f.writes).toEqual(prior);
    const entries = mail.mailbox.inbox(f.session.id, { limit: 1 });
    expect(entries.map(entry => entry.id)).toEqual(waiting.ids);
    f.session.noteInboxRead(entries.map(entry => entry.id));
    expect(f.session.hasOwnedExpiredMail).toBe(false);
    waiting = buildNudgeBatch(mail.mailbox.waitingNudges(f.session.id, 'typed'));
    paint(''); // The programme clears the first editor line after the read.
    await vi.advanceTimersByTimeAsync(2000);
    interrupt = true;
  }
  await tick();
  await viewer;
  expect(f.writes).toEqual([...prior, waiting.line, '\r', 'v']);
  const interrupted = { reason: 'other-input-arrived', acceptedChars: waiting.line.length + 1 };
  expect.soft(await delivery.mock.results.at(-1)!.value).toMatchObject({ outcome: 'wait', ...interrupted });
  expect(mail.audits).toContainEqual({ action: 'nudge-held', meta: { ...interrupted, messageIds: waiting.ids, count: 1 } });
});

it('finishes a scheduled prompt when viewer input follows its accepted Enter', async () => {
  const f = recordedSession('claude', { cols: 128, rows: 24 });
  const paint = (body: string) => f.bytes(frame('claude', 128, 'word', body));
  const mail = recordedMailbox(f.session);
  paint('');
  const settled = f.settle();
  await vi.advanceTimersByTimeAsync(2000);
  await settled;
  let viewer: Promise<string> | undefined;
  f.observed.write = data => {
    if (data === 'scheduled reminder') paint(data);
    if (data === '\r') viewer = f.session.write('v', { humanInput: true });
  };
  const delivery = mail.due();
  await vi.advanceTimersByTimeAsync(3000);
  expect(await delivery).toEqual({ sessionId: f.session.id, outcome: 'sent', route: 'typed' });
  await viewer;
  expect(f.writes).toEqual(['scheduled reminder', '\r', 'v']);
});

it.each(['mailbox', 'parent notice'])('counts the accepted prefix of a partly written %s nudge', async path => {
  const f = recordedSession('claude', { cols: 128, rows: 24 });
  const mail = recordedMailbox(f.session);
  let ids: string[];
  if (path === 'parent notice') {
    mail.mailbox.register({ kind: 'session', id: 'child', name: 'child' });
    const notice = mail.mailbox.send('child', f.session.id, 'notice', undefined, { recipient: f.session.id,
      notice: { phase: 'first', kind: 'permission', episode: 1, parentRevision: 1 } });
    ids = [notice.id];
    mail.queue();
  } else ids = Array.from({ length: 4 }, () => mail.send());
  f.bytes(frame('claude', 128, 'word', ''));
  const settled = f.settle();
  await vi.advanceTimersByTimeAsync(2000);
  await settled;

  // Enlarge the generated reminder to exercise the real chunk writer and hold audit.
  // Its first chunk ends before the surrogate pair at the ordinary 1024-unit boundary.
  const prefix = 'x'.repeat(1023);
  const line = prefix + '🌱rest';
  const deliver = f.session.deliverMailNudge.bind(f.session);
  const delivery = vi.spyOn(f.session, 'deliverMailNudge').mockImplementation((batch, ...args) =>
    deliver(batch && { ...batch, line }, ...args));
  let viewer: Promise<string> | undefined;
  f.observed.write = data => {
    if (data === prefix) viewer = f.session.write('v', { humanInput: true });
  };
  const scan = mail.tick();
  await vi.advanceTimersByTimeAsync(3000);
  await scan;
  await viewer;
  expect(f.writes).toEqual([prefix, 'v']);
  const interrupted = { reason: 'other-input-arrived', acceptedChars: prefix.length };
  expect.soft(await delivery.mock.results[0]!.value).toMatchObject({ outcome: 'wait', ...interrupted });
  const selected = delivery.mock.calls[0]![0]!.ids;
  expect(selected).toEqual(ids.slice(0, 3));
  for (const id of ids) {
    expect(mail.audits).toContainEqual({ action: 'nudge-held', meta: { messageIds: [id], count: 1,
      reason: interrupted.reason, acceptedChars: selected.includes(id) ? prefix.length : 0 } });
  }
});

it('withholds the separate Enter chunk of a multiline terminal_type and forwards the raw viewer paste', async () => {
  const f = recordedSession('claude', { cols: 128, rows: 24 });
  const body = 'a'.repeat(1022) + '\nb';
  const paste = '\x1b[200~' + 'é'.repeat(1100) + '\r\n\x1b[201~';
  let viewer: Promise<string> | undefined;
  f.observed.write = data => {
    if (data === body) viewer = f.session.write(paste, { humanInput: true });
  };
  const delivery = f.session.writeWithResult(body, { submitMode: 'on' });
  await vi.advanceTimersByTimeAsync(1);
  expect(submitOutcome(await delivery, true)).toEqual({ outcome: 'withheld', reason: 'other-input-arrived' });
  expect((await delivery).inputBytes).toBe(body.length);
  await viewer;
  expect(f.writes).toEqual([body, paste]);
});

describe.each(['mailbox', 'parent notice', 'schedule', 'terminal_type'] as const)('%s with a stalled renderer drain', path => {
  it.each(['exact', 'edited', 'prompt'] as const)('releases the viewer while the frame is %s', async kind => {
    const f = recordedSession('claude', { cols: 128, rows: 24 });
    const paint = (body: string) => f.bytes(frame('claude', 128, 'word', body));
    const mail = recordedMailbox(f.session);
    if (path === 'parent notice') {
      mail.mailbox.register({ kind: 'session', id: 'child', name: 'child' });
      mail.mailbox.send('child', f.session.id, 'notice', undefined, { recipient: f.session.id,
        notice: { phase: 'first', kind: 'permission', episode: 1, parentRevision: 1 } });
      mail.queue();
    } else if (path === 'mailbox') mail.send();
    const isMail = path === 'mailbox' || path === 'parent notice';
    const body = isMail ? buildNudgeBatch(mail.mailbox.waitingNudges(f.session.id, 'typed')).line : 'scheduled reminder';
    paint('');
    const settled = f.settle();
    await vi.advanceTimersByTimeAsync(2000);
    await settled;
    const renderer = f.session['renderer'];
    const flush = renderer.flush.bind(renderer);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let inDrain = false;
    const drain = vi.spyOn(renderer, 'flush').mockImplementation(() => {
      if (!f.writes.length) return flush();
      inDrain = true;
      return blocked;
    });
    f.observed.write = data => {
      if (data !== body) return;
      if (kind === 'prompt') f.bytes(frame('claude', 128, 'word', body) +
        '\x1b[8;1HDo you want to proceed?\r\n ❯ 1. Yes\r\n   2. No\r\n Enter to confirm · Esc to cancel');
      else paint(kind === 'exact' ? body : body + ' my edit');
    };
    const delivery = isMail ? mail.tick() : path === 'schedule' ? mail.due() :
      f.session.writeWithResult(body, { submitMode: 'on' }).then(result => submitOutcome(result, true));
    try {
      await vi.advanceTimersByTimeAsync(155);
      expect(inDrain).toBe(true);
      if (kind === 'prompt') expect(f.session.answerablePrompt(f.session.getScreen())).toBeTruthy();
      const viewer = f.session.write('person', { humanInput: true });
      // The renderer never releases this drain during the assertion.
      await vi.advanceTimersByTimeAsync(1);
      expect(f.writes).toEqual([body, ...(kind === 'exact' ? ['\x15'] : []), 'person']);
      await viewer;
    } finally {
      release();
      drain.mockRestore();
      await vi.advanceTimersByTimeAsync(6000);
      await delivery;
    }
    const result = await delivery;
    if (isMail) {
      const inbox = mail.mailbox.inbox(f.session.id, { markRead: false });
      expect(inbox).toMatchObject([{ state: 'waiting' }]);
      expect(mail.audits).toContainEqual({ action: 'nudge-held', meta: {
        reason: 'other-input-arrived', messageIds: [inbox[0]!.id], count: 1, acceptedChars: body.length,
      } });
    }
    if (path === 'terminal_type') expect(result).toEqual({ outcome: 'withheld', reason: 'other-input-arrived' });
    if (path === 'schedule') expect(result).toMatchObject({ outcome: 'aborted', reason: 'other-input-arrived', acceptedChars: body.length });
  });
});
