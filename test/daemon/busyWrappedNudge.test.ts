import { expect, it, onTestFinished, vi } from 'vitest';
import { claudeTurn } from '../integration/nudge-frame.js';
import { recordedMailbox, recordedSession } from '../integration/recorded-nudge.js';

function station(wrap: 'terminal' | 'hard' | 'word' = 'terminal', size = { cols: 120, rows: 16 }) {
  const { cols, rows: height } = size;
  const f = recordedSession('claude', { cols, rows: height });
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const mail = recordedMailbox(f.session, Date.now);
  const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(cols - 1) + '\x1b[0m';
  const paint = (draft = '', busy = true, limited = false, submitted?: string) => {
    if (!busy && submitted) mail.peekInbox();
    const editor = ['❯\u00a0' + draft];
    if (draft.length > cols - 2 && wrap !== 'terminal') {
      const cut = wrap === 'word' ? draft.lastIndexOf(' ', cols - 2) : cols - 2;
      editor.splice(0, 1, '❯\u00a0' + draft.slice(0, cut), '  ' + draft.slice(cut + Number(wrap === 'word')));
    }
    // A busy repaint can show the wrapped editor before its model footer is visible.
    const rows = [submitted ? claudeTurn(submitted) : '❯ earlier request', busy ? '✻ Thinking… (5s)' : '● Finished', rule, ...editor,
      rule, ...(draft.length > cols - 2 ? [] : ['  Opus 5.5 medium █░░░░░░░░░ 6%', '  ? for shortcuts'])];
    if (limited) rows.push('  Usage limit reached · limit resets 3:45pm',
      '  Continuing automatically at 3:45pm · Esc to cancel');
    const visibleLength = draft.replace(/\p{Default_Ignorable_Code_Point}/gu, '').length;
    const x = wrap === 'terminal' ? (visibleLength + 2) % cols : editor.at(-1)!.length;
    const y = wrap === 'terminal' ? 4 + Math.floor((draft.length + 2) / cols) : 3 + editor.length;
    f.bytes('\x1b[2J\x1b[H' + rows.join('\r\n') +
      `\x1b[${y};${x + 1}H`);
  };
  const tick = async () => {
    const pending = mail.tick();
    await vi.advanceTimersByTimeAsync(3000);
    await pending;
  };
  const settle = async (busy = true) => {
    paint('', busy);
    const pending = f.session.snapshot();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    f.session.nudgeState(Date.now(), undefined, true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.session.nudgeState(Date.now(), undefined, true)).toMatchObject({ ready: true, queued: busy });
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

it.each(['busy', 'expired idle'] as const)('requires a post-settle frame before a %s retry of a busy Enter', async phase => {
  const s = station();
  await s.settle();
  const id = s.send();
  let draft = '';
  let retry = false;
  s.observed.write = data => {
    if (data !== '\r') {
      draft = data;
      s.paint(draft);
    } else if (retry) s.paint('', phase === 'busy', false, draft);
    else setTimeout(() => s.paint(draft, phase === 'busy'), 200);
  };
  await s.tick();
  if (phase === 'expired idle') s.session['expireMail']('confirmation-timeout');
  s.bytes('\x07\x1b[');
  s.bytes('0m');
  await s.tick();
  expect(s.writes).toEqual([draft, '\r']);
  // The reviewer’s replay saves the cursor, updates only the spinner and
  // restores the cursor. The editor is still the pre-settle paint.
  s.bytes('\x1b[s\x1b[2;1H\x1b[2K' + (phase === 'busy' ? '✻ Thinking… (6s)' : '● Finished.') + '\x1b[u');
  await s.tick();
  expect(s.writes).toEqual([draft, '\r']);
  retry = true;
  s.paint(draft, phase === 'busy');
  await s.tick();
  await s.tick();
  expect(s.writes).toEqual([draft, '\r', '\r']);
  expect(s.mailbox.log().find(m => m.id === id)?.state).toBe('nudged');
});

it('still withholds the initial Enter when an invisible character alters the typed draft', async () => {
  const s = station();
  await s.settle(false);
  const id = s.send();
  s.observed.write = data => s.paint(data + '\u200b', false);
  await s.tick();
  expect(s.writes).toHaveLength(1);
  expect(s.mailbox.log().find(m => m.id === id)?.state).toBe('waiting');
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

it('retries one idle Enter after expiry when a finishing Claude turn kept the exact line', async () => {
  const s = station();
  await s.settle();
  const id = s.send();
  let draft = '';
  let accepted = false;
  let finishing = true;
  s.observed.write = data => {
    if (data === '\r') {
      // The first Enter arrives during the turn's completion handoff. Claude
      // leaves the text in its newly idle composer until a later Enter.
      finishing = false;
      if (s.session.hasOwnedExpiredMail) { accepted = true; return s.paint('', false, false, draft); }
    } else draft = data;
    s.paint(draft, finishing);
  };
  await s.tick();
  expect(s.session.hasUnconfirmedMail).toBe(true);
  expect(s.writes).toEqual([draft, '\r']);
  s.session['expireMail']('confirmation-timeout');
  s.paint(draft.slice(0, 12), false);
  const beforeRepaint = [...s.writes];
  await s.tick();
  expect(s.writes).toEqual(beforeRepaint);
  expect(s.audits).toContainEqual({ action: 'nudge-held',
    meta: { reason: 'expired-line', messageIds: [id], count: 1 } });
  s.paint(draft, false);
  await s.tick();
  expect(accepted).toBe(true);
  expect(s.writes.filter(data => data === '\r')).toHaveLength(2);
  expect(s.writes).not.toContain('\x15');
  await s.tick();
  expect(s.mailbox.log().find(m => m.id === id)?.state).toBe('nudged');
});

it.each([['idle', false, false], ['busy', true, true], ['busy to idle', true, false]] as const)(
  'holds an expired Claude line during a usage limit and recovers according to its first Enter (%s)', async (_phase, initiallyBusy, busyAtEnter) => {
  const s = station('terminal', { cols: 170, rows: 84 });
  await s.settle(initiallyBusy);
  const first = s.send();
  let draft = '';
  let limited = false;
  s.observed.write = data => {
    if (data === '\r') {
      if (s.writes.filter(key => key === '\r').length > 1) return s.paint('', false, false, draft);
      else limited = true;
    } else draft = data === '\x15' ? '' : data;
    s.paint(draft, busyAtEnter && s.writes.length === 1, limited);
  };
  await s.tick();
  expect(s.session.hasUnconfirmedMail).toBe(true);
  await vi.advanceTimersByTimeAsync(31_000);
  await s.tick();
  const before = [...s.writes];
  s.send();
  expect(s.session.getStalled()).toBeUndefined();
  expect(s.session['mailComposer'](s.session['expiredMail']!)).toMatchObject({ safe: false, exact: false });
  await s.tick();
  await s.tick();
  expect(s.writes).toEqual(before);
  limited = false;
  s.paint(draft, false);
  const repainted = s.session.snapshot();
  await vi.advanceTimersByTimeAsync(1);
  await repainted;
  expect(s.session['mailComposer'](s.session['expiredMail']!)).toMatchObject({ safe: true, exact: true });
  await s.tick();
  if (!busyAtEnter) {
    expect(s.writes).toEqual(before);
    await s.tick();
    expect(s.writes).toEqual([...before, '\x15']);
    await s.tick();
  }
  expect(s.writes.filter(data => data === '\r')).toHaveLength(before.filter(data => data === '\r').length + 1);
  await s.tick();
  expect(s.mailbox.log().find(m => m.id === first)?.state).toBe('nudged');
});

it('clears only the exact expired idle line once the usage limit lifts', async () => {
  const s = station('terminal', { cols: 170, rows: 84 });
  await s.settle(false);
  s.send();
  let draft = '';
  let limited = false;
  s.observed.write = data => {
    if (data === '\r' && !s.session.hasOwnedExpiredMail) limited = true;
    else if (data === '\x15') draft = '';
    else if (data !== '\r') draft = data;
    s.paint(draft, false, limited);
  };
  await s.tick();
  await vi.advanceTimersByTimeAsync(31_000);
  await s.tick();
  s.send();
  await s.tick();
  expect(s.writes).not.toContain('\x15');
  limited = false;
  s.paint(draft, false);
  const before = s.writes.filter(data => data === '\r').length;
  await s.tick();
  expect(s.writes.filter(data => data === '\r')).toHaveLength(before);
  expect(s.writes).not.toContain('\x15');
  await s.tick();
  expect(s.writes.filter(data => data === '\x15')).toHaveLength(1);
  expect(s.writes.filter(data => data === '\r')).toHaveLength(before);
  expect(draft).toBe('');
});

it('ignores a past usage-limit notice above the current Claude composer', async () => {
  const s = station();
  const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(119) + '\x1b[0m';
  s.bytes('\x1b[2J\x1b[H' + ['  Usage limit reached · limit resets 3:45pm', '● Finished',
    rule, '❯', rule, '  Opus 5.5 medium █░░░░░░░░░ 6%', '  ? for shortcuts'].join('\r\n'));
  const painted = s.session.snapshot();
  await vi.advanceTimersByTimeAsync(1);
  await painted;
  expect(s.session.nudgeState(s.session.lastChangeAt() + 2000, undefined, true)).toMatchObject({ ready: true });
});

it('does not treat a Claude queued line above an empty busy composer as an idle draft', async () => {
  const s = station();
  await s.settle();
  s.send();
  let line = '';
  s.observed.write = data => {
    if (data !== '\r') line = data;
    s.paint(line);
  };
  await s.tick();
  s.session['expireMail']('confirmation-timeout');
  const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(119) + '\x1b[0m';
  s.bytes('\x1b[2J\x1b[H' + ['❯ earlier request', '✻ Thinking… (5s)', `❯ ${line}`,
    rule, '❯', rule, '  Opus 5.5 medium █░░░░░░░░░ 6%', '  ? for shortcuts'].join('\r\n') + '\x1b[5;2H');
  const before = [...s.writes];
  await s.tick();
  expect(s.writes).toEqual(before);
});

it('withholds idle recovery after intervening mouse and focus reports', async () => {
  const s = station();
  await s.settle(false);
  const first = s.send();
  let draft = '';
  s.observed.write = data => {
    if (data !== '\r' && !data.startsWith('\x1b')) draft = data;
    s.paint(draft, false);
  };
  await s.tick();
  await vi.advanceTimersByTimeAsync(31_000);
  await s.tick();
  await s.session.write('\x1b[<35;12;7M', { terminalReport: true });
  await s.session.write('\x1b[I', { terminalReport: true });
  expect(s.session.hasOwnedExpiredMail).toBe(true);
  const later = s.send();
  for (let i = 0; i < 4; i++) await s.tick();
  expect(s.writes).toEqual([draft, '\r', '\x1b[<35;12;7M', '\x1b[I']);
  expect([first, later].map(id => s.mailbox.log().find(m => m.id === id)?.state)).toEqual(['waiting', 'waiting']);
});

it.each(['typed', 'paste', 'Enter', 'Escape', 'Ctrl+C'] as const)(
  'releases an expired line to a person’s %s in input order', async kind => {
    const s = station();
    await s.settle(false);
    s.send();
    let draft = '';
    s.observed.write = data => { if (data !== '\r') draft += data; s.paint(draft, false); };
    await s.tick();
    s.session['expireMail']('confirmation-timeout');
    const input = { typed: 'x', paste: 'my own text', Enter: '\r', Escape: '\x1b', 'Ctrl+C': '\x03' }[kind];
    const before = [...s.writes];
    await s.session.write(input, { humanInput: true });
    expect(s.session.hasOwnedExpiredMail).toBe(false);
    s.send();
    await s.tick();
    expect(s.writes).toEqual([...before, input]);
  });

it('recovers an expired idle line with a zero-width space beside its own text', async () => {
  const s = station();
  await s.settle(false);
  const id = s.send();
  let draft = '';
  s.observed.write = data => {
    if (data !== '\r' && data !== '\x7f') draft = data;
    s.paint(draft, false);
  };
  await s.tick();
  expect(s.session.hasUnconfirmedMail).toBe(true);
  await vi.advanceTimersByTimeAsync(31_000);
  await s.tick();
  s.paint(draft + '\u200b', false);
  await s.tick();
  await s.tick();
  expect(s.writes.at(-1)).toBe('\x7f');
  s.observed.write = data => {
    if (data === '\r') s.paint('', false, false, draft);
    else { draft = data === '\x15' ? '' : data; s.paint(draft, false); }
  };
  for (let i = 0; i < 4; i++) await s.tick();
  expect(s.mailbox.log().find(m => m.id === id)?.state).toBe('nudged');
});

it('clears the proved body after removing its trailing invisible and redelivers the current batch', async () => {
  const s = station();
  await s.settle(false);
  const first = s.send();
  let draft = '';
  let contaminated = false;
  let accepting = false;
  const paint = () => s.paint(draft + (contaminated ? '\u200b' : ''), false);
  s.observed.write = data => {
    if (data === '\x7f') contaminated = false;
    else if (data === '\x15') { draft = ''; contaminated = false; accepting = true; }
    else if (data === '\r' && accepting) return s.paint('', false, false, draft);
    else if (data !== '\r') draft = data;
    paint();
  };
  await s.tick();
  await vi.advanceTimersByTimeAsync(31_000);
  await s.tick();
  contaminated = true;
  paint();
  const later = s.send();
  await s.tick();
  await s.tick();
  expect(s.writes.at(-1)).toBe('\x7f');
  expect(s.writes.filter(data => data === '\r')).toHaveLength(1);
  await s.tick(); // The repaired line must itself pass two post-expiry scans.
  expect(s.writes).not.toContain('\x15');
  await s.tick();
  expect(s.writes).toContain('\x15');
  for (let i = 0; i < 4; i++) await s.tick();
  expect(s.writes.slice(s.writes.indexOf('\x15') + 1).some(data => data.includes(first))).toBe(true);
  expect([first, later].map(id => s.mailbox.log().find(m => m.id === id)?.state)).toEqual(['nudged', 'nudged']);
});

it('recovers an expired line whose rendered editor retains a stray control byte', async () => {
  const s = station();
  await s.settle(false);
  const id = s.send();
  let draft = '';
  s.observed.write = data => {
    if (data === '\r' && s.session.hasOwnedExpiredMail) draft = '';
    else if (data !== '\r') draft = data;
    s.paint(draft, false);
  };
  await s.tick();
  expect(s.session.hasUnconfirmedMail).toBe(true);
  await vi.advanceTimersByTimeAsync(31_000);
  await s.tick();
  const renderer = s.session['renderer'];
  const styledLines = renderer.styledLines.bind(renderer);
  const styledSpy = vi.spyOn(renderer, 'styledLines').mockImplementation(options => {
    const view = styledLines(options);
    return { ...view, lines: view.lines.map(line => line.text.includes(draft) && draft.length > 0
      ? { ...line, text: line.text.replace(draft, draft + '\x1b'),
        spans: line.spans.map(span => ({ ...span, to: span.to === line.text.length ? span.to + 1 : span.to })) }
      : line) };
  });
  onTestFinished(() => styledSpy.mockRestore());
  s.observed.write = data => {
    if (data === '\x7f') { styledSpy.mockRestore(); s.paint(draft, false); }
    else if (data === '\r') s.paint('', false, false, draft);
    else { draft = data === '\x15' ? '' : data; s.paint(draft, false); }
  };
  s.paint(draft, false);
  await s.tick();
  await s.tick();
  expect(s.writes.at(-1)).toBe('\x7f');
  for (let i = 0; i < 4; i++) await s.tick();
  expect(s.mailbox.log().find(m => m.id === id)?.state).toBe('nudged');
});

it('keeps a visibly edited expired line with the person', async () => {
  const s = station();
  await s.settle(false);
  s.send();
  let draft = '';
  s.observed.write = data => { if (data !== '\r') draft = data; s.paint(draft, false); };
  await s.tick();
  s.session['expireMail']('confirmation-timeout');
  s.paint(draft + '!', false);
  const before = [...s.writes];
  await s.tick();
  expect(s.writes).toEqual(before);
  expect(s.audits.some(entry => entry.action === 'nudge-held' &&
    (entry.meta as { reason?: string }).reason === 'expired-line')).toBe(true);
});

it('waits for the idle body and its end caret across scans before the first Enter', async () => {
  const s = station();
  await s.settle(false);
  const id = s.send();
  await s.tick();
  const [body] = s.writes;
  expect(s.writes).toEqual([expect.stringContaining(id)]);
  await s.tick(); // Still showing the empty pre-paste composer.
  s.paint(body!.slice(0, -1), false);
  await s.tick();
  s.paint(body, false);
  s.bytes('\x1b[4;3H');
  await s.tick();
  s.bytes('\x1b[?25l');
  await s.tick();
  expect(s.writes).toEqual([body]);
  s.paint(body, false);
  s.bytes('\x1b[?25h');
  s.observed.write = () => s.paint('', false, false, body);
  await s.tick();
  expect(s.writes).toEqual([body, '\r']);
  expect(s.mailbox.log().find(entry => entry.id === id)?.state).toBe('nudged');
});

it('keeps the idle ID waiting if a running turn appears over its occupied editor', async () => {
  const s = station();
  await s.settle(false);
  const id = s.send();
  let body = '';
  s.observed.write = data => {
    if (data !== '\r') { body = data; s.paint(body, false); }
    else { s.paint(body, true); s.bytes('\x1b[4;3H'); }
  };
  await s.tick();
  await s.tick();
  expect(s.writes).toEqual([body, '\r']);
  expect(s.mailbox.log().find(entry => entry.id === id)?.state).toBe('waiting');
});

it('removes a retained idle newline before submitting current mail', async () => {
  const s = station('terminal', { cols: 160, rows: 16 });
  await s.settle(false);
  const first = s.send();
  let draft = '';
  let firstKey = true;
  s.observed.write = data => {
    if (data === '\r' && firstKey) {
      firstKey = false;
      s.paint(draft + '\r\n  ', false);
      s.bytes('\x1b[5;3H');
      return;
    }
    if (data === '\r') return s.paint('', false, false, draft);
    if (data === '\x15') draft = '';
    else if (data !== '\x7f') draft = data;
    s.paint(draft, false);
  };
  await s.tick();
  const later = s.send();
  await vi.advanceTimersByTimeAsync(31_000);
  for (let i = 0; i < 8; i++) await s.tick();
  expect(s.writes.slice(0, 3)).toEqual([expect.stringContaining(first), '\r', '\x7f']);
  expect([first, later].map(id => s.mailbox.log().find(entry => entry.id === id)?.state)).toEqual(['nudged', 'nudged']);
});

it.each([false, true])('retains idle ownership evidence past release, intervening person input %s', async person => {
  const s = station();
  await s.settle(false);
  const first = s.send();
  let body = '';
  s.observed.write = data => {
    if (data === '\r') s.paint(body + ' edited', false);
    else { body = data; s.paint(body, false); }
  };
  await s.tick();
  await vi.advanceTimersByTimeAsync(31_000);
  await s.tick();
  await vi.advanceTimersByTimeAsync(600_000);
  const later = s.send();
  await s.tick();
  expect(s.audits.at(-1)?.meta).toMatchObject({ reason: 'expired-line-ownership-unproved', messageIds: [later] });
  const before = [...s.writes];
  if (person) {
    s.observed.write = () => {};
    await s.session.write('x', { humanInput: true });
  }
  // A person can recall precisely the text that used to belong to the daemon.
  s.paint(body, false);
  s.observed.write = data => {
    if (data === '\r') s.paint('', false, false, body);
    else { body = data === '\x15' ? '' : data; s.paint(body, false); }
  };
  for (let i = 0; i < 3; i++) await s.tick();
  expect(s.audits.filter(entry => entry.action === 'nudge-released')).toHaveLength(1);
  if (person) expect(s.writes).toEqual([...before, 'x']);
  else {
    expect(s.writes.slice(before.length)).toEqual(['\x15', expect.stringContaining(later), '\r']);
    expect([first, later].map(id => s.mailbox.log().find(entry => entry.id === id)?.state)).toEqual(['nudged', 'nudged']);
  }
});
