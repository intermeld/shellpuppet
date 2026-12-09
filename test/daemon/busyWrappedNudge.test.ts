import { expect, it, onTestFinished, vi } from 'vitest';
import { recordedMailbox, recordedSession } from '../integration/recorded-nudge.js';

function station(wrap: 'terminal' | 'hard' | 'word' = 'terminal') {
  const f = recordedSession('claude', { cols: 120, rows: 16 });
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const mail = recordedMailbox(f.session, Date.now);
  const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(119) + '\x1b[0m';
  const paint = (draft = '', busy = true) => {
    const editor = ['❯\u00a0' + draft];
    if (draft.length > 118 && wrap !== 'terminal') {
      const cut = wrap === 'word' ? draft.lastIndexOf(' ', 118) : 118;
      editor.splice(0, 1, '❯\u00a0' + draft.slice(0, cut), '  ' + draft.slice(cut + Number(wrap === 'word')));
    }
    // A busy repaint can show the wrapped editor before its model footer is visible.
    const rows = ['❯ earlier request', busy ? '✻ Thinking… (5s)' : '● Finished', rule, ...editor,
      rule, ...(draft.length > 118 ? [] : ['  Opus 5.5 medium █░░░░░░░░░ 6%', '  ? for shortcuts'])];
    const x = wrap === 'terminal' ? (draft.length + 2) % 120 : editor.at(-1)!.length;
    const y = wrap === 'terminal' ? 4 + Math.floor((draft.length + 2) / 120) : 3 + editor.length;
    f.bytes('\x1b[2J\x1b[H' + rows.join('\r\n') +
      `\x1b[${y};${x + 1}H`);
  };
  const tick = async () => {
    const pending = mail.tick();
    await vi.advanceTimersByTimeAsync(3000);
    await pending;
  };
  const settle = async () => {
    paint();
    const pending = f.session.snapshot();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    f.session.nudgeState(Date.now(), undefined, true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.session.nudgeState(Date.now(), undefined, true)).toMatchObject({ ready: true, queued: true });
  };
  return { ...f, ...mail, paint, tick, settle };
}

it.each(['terminal', 'hard', 'word'] as const)('submits an exact two-message %s wrapped draft while Claude Code is busy', async wrap => {
  const s = station(wrap);
  await s.settle();
  const sender = s.mailbox.claim('example-long-sender-name').claimId;
  const ids = [s.send(sender), s.send(sender)];
  let draft = '';
  const repaint = setInterval(() => s.paint(draft), 20);
  onTestFinished(() => clearInterval(repaint));
  s.observed.write = data => {
    if (data === '\r') draft = '';
    else draft = data;
    s.paint(draft);
  };
  await s.tick();
  expect(s.writes[0]!.length).toBeGreaterThan(120);
  expect(s.writes).toEqual([expect.stringContaining(ids[0]!), '\r']);
  expect(ids.map(id => s.mailbox.log().find(m => m.id === id)?.state)).toEqual(['nudged', 'nudged']);
});

it('withholds Enter when the wrapped busy draft contains extra text', async () => {
  const s = station();
  await s.settle();
  const sender = s.mailbox.claim('example-long-sender-name').claimId;
  const ids = [s.send(sender), s.send(sender)];
  s.observed.write = data => s.paint(data + '!');
  await s.tick();
  expect(s.writes).toHaveLength(1);
  expect(ids.map(id => s.mailbox.log().find(m => m.id === id)?.state)).toEqual(['waiting', 'waiting']);
});

it('clears its exact untouched line after an unconfirmed attempt expires, then delivers later mail', async () => {
  const s = station();
  await s.settle();
  const sender = s.mailbox.claim('example-long-sender-name').claimId;
  const first = s.send(sender);
  const second = s.send(sender);
  let draft = '';
  let accepting = false;
  s.observed.write = data => {
    if (data === '\x15') { accepting = true; return; }
    else if (data === '\r' && accepting) draft = '';
    else if (data !== '\r') draft = data;
    s.paint(draft);
  };
  await s.tick();
  expect(s.writes[0]!.length).toBeGreaterThan(120);
  expect(s.session.hasUnconfirmedMail).toBe(true);
  s.session['expireMail']('confirmation-timeout');
  expect(s.session.hasUnconfirmedMail).toBe(false);
  const later = s.send(sender);
  await s.tick();
  expect(s.writes).toContain('\x15');
  const beforeRepaint = [...s.writes];
  await s.tick();
  expect(s.writes).toEqual(beforeRepaint);
  draft = '';
  s.paint();
  await s.tick();
  await s.tick();
  expect(draft).toBe('');
  expect([first, second, later].map(id => s.mailbox.log().find(m => m.id === id)?.state))
    .toEqual(['nudged', 'nudged', 'nudged']);
});

it('leaves an edited expired line with the person and preserves their input order', async () => {
  const s = station();
  await s.settle();
  const sender = s.mailbox.claim('example-long-sender-name').claimId;
  s.send(sender);
  s.send(sender);
  let draft = '';
  s.observed.write = data => {
    if (data === '\x15') draft = '';
    else if (data !== '\r') draft += data;
    s.paint(draft);
  };
  await s.tick();
  s.session['expireMail']('confirmation-timeout');
  const before = [...s.writes];
  await s.session.write(' personal edit', { humanInput: true });
  const later = s.send(sender);
  await vi.advanceTimersByTimeAsync(11_000);
  await s.tick();
  expect(s.writes).toEqual([...before, ' personal edit']);
  expect(s.mailbox.log().find(m => m.id === later)?.state).toBe('waiting');
});
