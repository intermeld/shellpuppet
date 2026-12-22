import { afterEach, expect, it, vi } from 'vitest';
import { batch, recordedMailbox, recordedSession } from './recorded-nudge.js';

const clear = '\x1b[2J\x1b[H';
const placeholder = '› \x1b[2mAsk Codex to do anything\x1b[0m';
const footer = '  GPT-example high · Context 90% left · weekly 75% left';
const working = '• Working (4s • esc to interrupt)';
const done = '\x1b[2m  Worked for 4s • 11:23\x1b[0m';
const edit = '    shift+← edit last queued message';
const reply = 'my own reply';
const reminder = 'scheduled reminder';

function screen(ruled: boolean, busy: boolean, body = '', receipt: string[] = [], cols = 170, rows = 40) {
  const rule = ruled ? '\x1b[38;2;128;128;128m' + '─'.repeat(cols) + '\x1b[0m' : '';
  const history = ['› A request', busy ? working : done];
  if (receipt.length) history.push('• Queued follow-up inputs', ...receipt, edit);
  const draft = body ? ('› ' + body).split('\n') : [placeholder];
  const lines = [...history, rule, ...draft, rule, footer, busy && body ? '  tab to queue message' : '  ? for shortcuts'];
  const caret = body ? draft.at(-1)!.length : 2;
  return clear + lines.join('\r\n') + '\x1b[' + (Math.min(rows, lines.length) - 3) + ';' + (caret + 1) + 'H';
}

async function start(ruled: boolean, busy = false, interval = 1, cols = 170) {
  const f = recordedSession('codex', { cols, rows: 40 });
  const paint = (active: boolean, body = '', receipt?: string[]) => f.bytes(screen(ruled, active, body, receipt, cols));
  paint(busy);
  await f.session.snapshot();
  f.session.nudgeState(0, 'queue', true);
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const mail = recordedMailbox(f.session, undefined, { nudgeIntervalMs: interval });
  return { ...f, mail, paint };
}

async function run<T>(delivery: Promise<T>, ms = 3_000) {
  await vi.advanceTimersByTimeAsync(ms);
  return delivery;
}

afterEach(() => vi.useRealTimers());

for (const ruled of [true, false]) {
  const layout = ruled ? 'ruled' : 'unruled';

  it.each(['held mail', 'skipped reminder', 'late mail', 'late reminder'])(
    'separates a later reply from unsent %s on ' + layout + ' Codex', async kind => {
      const f = await start(ruled);
      const mail = kind === 'held mail' ? recordedMailbox(f.session, undefined, { nudgeWhenBusy: 'hold' }) : f.mail;
      const scheduled = kind.endsWith('reminder');
      const late = kind.startsWith('late');
      const line = scheduled ? reminder : batch.line;
      let editor = '';
      const submitted: string[] = [];
      f.observed.write = data => {
        if (data === '\r') submitted.push(editor);
        editor = data === '\x15' || data === '\r' ? '' : editor + data;
        if (data === line) {
          if (!late) f.paint(false, editor);
          setTimeout(() => f.paint(!late, editor), late ? (scheduled ? 3650 : 2350) : 600);
        } else f.paint(false, editor);
      };
      if (scheduled) expect(await run(mail.due('skip'), 3500)).toMatchObject({ outcome: 'aborted' });
      else {
        mail.send();
        await run(mail.tick(), 2200);
      }
      expect(f.writes).toEqual(late ? [line] : [line, '\x15']);
      await vi.advanceTimersByTimeAsync(4000 - performance.now());
      await run(f.session.write(reply, { humanInput: true }), 10);
      await run(f.session.writeEnter(), 10);
      expect(f.writes).toEqual([line, '\x15', reply, '\r']);
      expect(submitted).toEqual([reply]);
      expect(f.session.nudgePendingLine()).toBeNull();
      expect(f.session.hasPendingMailOperation).toBe(false);
      if (!scheduled) {
        expect(mail.mailbox.waitingNudges(f.session.id, 'typed')).toMatchObject([{ id: 'm1', state: 'waiting' }]);
        await vi.advanceTimersByTimeAsync(12_000);
        f.observed.write = data => f.paint(false, data === '\r' ? '' : data);
        await run(mail.tick());
        expect(f.writes).toEqual([line, '\x15', reply, '\r', line, '\r']);
        expect(mail.mailbox.log()[0]?.state).toBe('nudged');
      }
    });

  it('clears a late unsent echo before a viewer paste after expiry on ' + layout + ' Codex', async () => {
    const f = await start(ruled);
    f.mail.send();
    await run(f.mail.tick());
    // A redraw hides the editor until the next scan has moved the
    // unsubmitted paste into recovery.
    f.bytes(clear);
    await vi.advanceTimersByTimeAsync(30_000);
    await run(f.session.deliverMailNudge(null, Date.now));
    expect(f.session.hasOwnedExpiredMail).toBe(true);
    f.paint(false, batch.line);
    await run(f.session.snapshot(), 10);
    await run(f.session.writeBinary(Buffer.from(reply)), 10);
    expect(f.writes).toEqual([batch.line, '\x15', reply]);
    expect(f.mail.mailbox.waitingNudges(f.session.id, 'typed')).toMatchObject([{ id: 'm1' }]);
  });

  for (const kind of ['mail', 'reminder']) {
    it.each(['edit', 'caret', 'prompt'])('leaves unsent ' + kind + ' alone after a change to the %s on ' + layout + ' Codex',
      async change => {
        const f = await start(ruled);
        const mail = recordedMailbox(f.session, undefined, { nudgeWhenBusy: 'hold' });
        const line = kind === 'mail' ? batch.line : reminder;
        f.observed.write = data => {
          if (data !== line) return;
          f.paint(true, line + (change === 'edit' ? '!' : ''));
          if (change === 'caret') f.bytes('\x1b[D');
          if (change === 'prompt') f.bytes('\x1b7\x1b[10;1H  Press enter to confirm\x1b8');
        };
        if (kind === 'mail') {
          mail.send();
          await run(mail.tick(), 4000);
        } else expect(await run(mail.due('skip'), 4000)).toMatchObject({ outcome: 'aborted' });
        await run(f.session.writeBinary(Buffer.from(reply)), 10);
        expect(f.writes).toEqual([line, reply]);
      });

    it.each(['pending output', 'an intervening write'])('preserves a late ' + kind + ' echo with %s on ' + layout + ' Codex',
      async change => {
        const f = await start(ruled);
        const line = kind === 'mail' ? batch.line : reminder;
        if (kind === 'mail') {
          f.mail.send();
          await run(f.mail.tick());
        } else expect(await run(f.mail.due('skip'), 3500)).toMatchObject({ outcome: 'aborted' });
        f.paint(false, line);
        await run(f.session.snapshot(), 10);
        const report = '\x1b[4;12R';
        if (change === 'pending output') {
          f.paint(false, line + '!');
          expect(f.session['renderer'].hasPendingWrites).toBe(true);
        } else await f.session.writeBinary(Buffer.from(report), { terminalReport: true });
        await run(f.session.writeBinary(Buffer.from(reply)), 10);
        expect(f.writes).toEqual(change === 'pending output' ? [line, reply] : [line, report, reply]);
      });
  }

  it('keeps the first Tab when an idle paste meets a turn that finishes on ' + layout + ' Codex', async () => {
    const f = await start(ruled);
    f.mail.send();
    f.observed.write = data => f.paint(data === batch.line, data === '\r' || data === '\x15' ? '' : batch.line);
    await run(f.mail.tick());
    await run(f.mail.tick());
    expect(f.writes).toEqual([batch.line, '\t']);
    expect(f.mail.mailbox.log()[0]?.state).toBe('waiting');
    expect(f.mail.audits.map(a => a.action)).not.toContain('nudge-retried');
  });

  it.each([200, 1_100])('separates a reply %i ms after the switch to Tab on ' + layout + ' Codex', async delay => {
    const f = await start(ruled);
    const id = f.mail.send();
    let person: Promise<string> | undefined;
    f.observed.write = data => {
      if (data === '\t') {
        f.paint(false, batch.line);
        setTimeout(() => { person = f.session.write(reply, { humanInput: true }); }, delay);
      } else f.paint(data === batch.line, data === '\x15' ? '' : data);
    };
    await run(f.mail.tick());
    await person;
    expect(f.writes).toEqual([batch.line, '\t', '\x15', reply]);
    f.paint(true, reply, ['  ↳ ' + batch.line]);
    await run(f.mail.tick());
    expect(f.mail.audits).toContainEqual({ action: 'nudge', meta: { messageIds: [id], count: 1, queued: true } });
  });

  it.each([true, false])('waits for a delayed queue receipt (%s) after one Tab on ' + layout + ' Codex', async receipt => {
    const f = await start(ruled, true);
    f.mail.send();
    f.observed.write = data => {
      if (data === '\x15') return f.paint(true);
      f.paint(true, batch.line);
      if (receipt && data === '\t') setTimeout(() => f.paint(true, '', ['  ↳ ' + batch.line]), 1_000);
    };
    await run(f.mail.tick());
    await run(f.mail.tick());
    expect(f.writes).toEqual([batch.line, '\t']);
    expect(f.mail.mailbox.log()[0]?.state).toBe(receipt ? 'nudged' : 'waiting');
    if (!receipt) {
      await vi.advanceTimersByTimeAsync(31_000);
      await run(f.mail.tick());
      expect(f.writes).toEqual([batch.line, '\t', '\x15']);
      expect(f.session.hasPendingMailOperation).toBe(false);
    }
  });

  it('still observes the Tab receipt when a viewer starts in an empty ' + layout + ' Codex editor', async () => {
    const f = await start(ruled, true);
    f.mail.send();
    f.observed.write = data => f.paint(true, data === '\t' ? '' : data);
    await run(f.mail.tick());
    await run(f.session.write(reply, { humanInput: true }));
    f.paint(true, reply, ['  ↳ ' + batch.line]);
    await run(f.mail.tick());
    expect(f.writes).toEqual([batch.line, '\t', reply]);
    expect(f.mail.mailbox.log()[0]?.state).toBe('nudged');
  });

  it('ends a withdrawn notice on the deadline scan on ' + layout + ' Codex', async () => {
    const f = await start(ruled);
    let current = true;
    const deliver = () => f.session.deliverMailNudge({ ...batch, current: () => current }, () => f.session.lastChangeAt() + 2000);
    f.observed.write = data => f.paint(false, data === '\x15' ? '' : batch.line);
    await run(deliver());
    current = false;
    await vi.advanceTimersByTimeAsync(31_000);
    await run(deliver());
    expect(f.writes).toEqual([batch.line, '\r', '\x15']);
    expect(f.session.hasPendingMailOperation).toBe(false);
  });

  it.each([true, false])('clears an interrupted reminder that started busy (%s) on ' + layout + ' Codex', async busy => {
    const f = await start(ruled, busy);
    let person: Promise<string> | undefined;
    f.observed.write = data => {
      if (data !== reminder) return;
      f.paint(busy, reminder);
      setTimeout(() => f.paint(!busy, reminder), 224);
      setTimeout(() => { person = f.session.write(reply, { humanInput: true }); }, 388);
    };
    await run(f.mail.due('queue'));
    await person;
    expect(f.writes).toEqual([reminder, '\x15', reply]);
    expect(f.session.nudgePendingLine()).toBeNull();
  });

  it.each(['eligible', 'limited', 'schedule'])('releases retained mail during %s checks on ' + layout + ' Codex', async scan => {
    const f = await start(ruled, false, scan === 'limited' ? 60_000 : 30_000);
    f.mail.send();
    f.observed.write = data => f.paint(false, data === '\x15' ? '' : batch.line);
    await run(f.mail.tick());
    const next = f.mail.send();
    await vi.advanceTimersByTimeAsync(31_000);
    f.observed.write = data => f.paint(false, data === '\r' || data === '\x15' ? '' : data);
    if (scan === 'schedule') await run(f.mail.due());
    else await run(f.mail.tick());
    expect(f.writes.slice(0, 3)).toEqual([batch.line, '\r', '\x15']);
    expect(f.session.hasPendingMailOperation).toBe(false);
    expect(f.mail.mailbox.log().map(m => m.state)).toEqual(['waiting', 'waiting']);
    expect(f.mail.audits.map(a => a.action)).toEqual(expect.arrayContaining(['nudge-unconfirmed', 'nudge-released']));
    if (!f.writes.includes(reminder)) expect(await run(f.mail.due())).toMatchObject({ outcome: 'sent' });
    await vi.advanceTimersByTimeAsync(60_000);
    await run(f.mail.tick());
    expect(f.writes).toEqual([batch.line, '\r', '\x15', reminder, '\r', expect.stringContaining(next), '\r']);
    expect(f.mail.mailbox.log().map(m => m.state)).toEqual(['nudged', 'nudged']);
  });

  it.each([30_000, 60_000])('confirms a late repaint with a %i ms interval on ' + layout + ' Codex', async interval => {
    const f = await start(ruled, false, interval);
    f.mail.send();
    f.observed.write = data => {
      if (data === batch.line) f.paint(false, data);
      else setTimeout(() => f.paint(false), 1_050);
    };
    await run(f.mail.tick());
    await vi.advanceTimersByTimeAsync(31_000);
    await run(f.mail.tick());
    expect(f.writes).toEqual([batch.line, '\r']);
    expect(f.mail.mailbox.log()[0]?.state).toBe('nudged');
  });

  it.each(['edit', 'caret', 'prompt'])('releases mail without clearing after a change to the %s on ' + layout + ' Codex', async change => {
    const f = await start(ruled);
    f.mail.send();
    f.observed.write = () => f.paint(false, batch.line);
    await run(f.mail.tick());
    f.paint(false, batch.line + (change === 'edit' ? '!' : ''));
    if (change === 'caret') f.bytes('\x1b[D');
    if (change === 'prompt') f.bytes('\x1b7\x1b[10;1H  Press enter to confirm\x1b8');
    await vi.advanceTimersByTimeAsync(31_000);
    await run(f.mail.tick());
    expect(f.writes).toEqual([batch.line, '\r']);
    expect(f.session.hasPendingMailOperation).toBe(false);
    expect(f.mail.mailbox.log()[0]?.state).toBe('waiting');
  });
}

it('uses the full paste delay and ordinary readings when a resized Codex draft returns after expiry', async () => {
  const f = await start(true);
  const events: string[] = [];
  const deliver = () => f.session.deliverMailNudge({ ...batch, report: event => events.push(event) },
    () => f.session.lastChangeAt() + 2000);
  const wrapped = batch.line.replace(' session_inbox', '\n  session_inbox');
  const resized = (rows: number) => screen(true, false, wrapped, [], 80, rows)
    .replace(done, done + '\r\n' + '  Result\r\n'.repeat(21)) + '\x1b[' + (rows - 3) + ';22H';
  const keys: number[] = [];
  f.observed.write = data => {
    if (data === batch.line) {
      void f.session.resize(80, 4);
      f.bytes(resized(4));
    } else keys.push(performance.now());
  };
  await run(deliver());
  await vi.advanceTimersByTimeAsync(30_000);
  await run(deliver(), 2_500);
  expect(f.session.hasOwnedExpiredMail).toBe(true);
  await f.session.resize(80, 24);
  f.bytes(resized(24));
  const read = f.session['mailComposer'].bind(f.session);
  let readings = 0;
  const restored = performance.now();
  f.session['mailComposer'] = (...args) => {
    const frame = read(...args);
    if (frame.exact && !frame.queued && !keys.length) readings++;
    return frame;
  };
  await run(deliver());
  expect(f.writes).toEqual([batch.line, '\r']);
  expect.soft(readings).toBeGreaterThanOrEqual(2);
  expect.soft(keys[0]! - restored).toBeGreaterThanOrEqual(1_200);
  expect(events).toContain('nudge-submitted');
  expect(events).not.toContain('nudge-retried');
});

it('recognises only the exact wrapped Codex queue entry at 80 columns', async () => {
  const f = await start(true, true, 1, 80);
  f.mail.send();
  const wrapped = batch.line.replace(' session_inbox', '\n  session_inbox');
  const receipt = ('  ↳ ' + batch.line).replace(' session_inbox', '\n    session_inbox').split('\n');
  f.observed.write = data => {
    if (data === batch.line) f.paint(true, wrapped);
    else f.paint(true, '', [receipt[0]!, receipt[1]! + '!']);
  };
  await run(f.mail.tick());
  expect(f.writes).toEqual([batch.line, '\t']);
  expect(f.mail.mailbox.log()[0]?.state).toBe('waiting');
  f.paint(true, '', receipt);
  await run(f.mail.tick());
  expect(f.mail.mailbox.log()[0]?.state).toBe('nudged');
});
