import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordedMailbox, recordedSession } from '../integration/recorded-nudge.js';

afterEach(() => { vi.useRealTimers(); });

async function finish(operation: Promise<unknown>) {
  let done = false;
  const result = operation.finally(() => { done = true; });
  for (let i = 0; i < 500 && !done; i++) await vi.advanceTimersByTimeAsync(20);
  if (!done) throw new Error('The session did not settle in ten seconds');
  await result;
}

it.each([false, true])('holds mail for a survey and submits once the editor returns (earlier prompt %s)', async earlier => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const f = recordedSession('agy', { cols: 129, rows: 32 });
  const mail = recordedMailbox(f.session, Date.now);
  const paint = (rows: string[]) => f.bytes('\x1b[2J\x1b[H' + rows.join('\r\n'));
  const rule = '─'.repeat(129);
  const history = earlier ? [rule, '> Plot a route', ''] : [];
  paint([...history, '  Done', '', '  Was the route useful? Choose a rating:', '',
    '  [1] Very  [2] Partly  [3] Hardly  [0] Pass', '', '? for shortcuts']);
  await finish(f.session.snapshot());
  const id = mail.send();
  for (const delay of [2000, 30_000]) {
    await vi.advanceTimersByTimeAsync(delay);
    expect.soft(await f.deliver()).toEqual({ outcome: 'wait', reason: 'prompt' });
    await finish(mail.tick());
    expect(f.writes).toEqual([]);
    expect(mail.mailbox.waitingNudges(f.session.id, 'typed').map(entry => entry.id)).toEqual([id]);
  }

  const editor = (body: string) => {
    paint([...history, '  Done', rule, '> ' + body, rule, '? for shortcuts']);
    f.bytes('\x1b[' + (history.length + 3) + ';' + (body.length + 3) + 'H');
  };
  editor('');
  await finish(f.session.snapshot());
  f.observed.write = data => editor(data === '\r' ? '' : data);
  await vi.advanceTimersByTimeAsync(6000);
  await finish(mail.tick());
  await vi.advanceTimersByTimeAsync(30_000);
  await finish(mail.tick());
  expect(f.writes).toEqual([expect.stringContaining(id), '\r']);
  expect(mail.audits.filter(entry => entry.action === 'nudge-submitted')).toHaveLength(1);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('nudged');
});

interface Example {
  name: string;
  busy?: boolean;
  batch?: boolean;
  width?: number;
  reject?: boolean;
  expired?: boolean;
  peek?: boolean;
  before?: 'empty' | 'wrong row' | 'changed' | 'hold';
  response?: 'slow' | 'resize' | 'approval' | 'slow approval' | 'turn' | 'still' | 'early receipt' | 'receipt' | 'late receipt';
}

const examples: Example[] = [
  { name: 'slow queue', busy: true, response: 'slow' },
  { name: 'slow idle', response: 'slow' },
  { name: 'rejection and slow queue', busy: true, reject: true, response: 'slow' },
  { name: 'resize with the same draft after Enter', response: 'resize' },
  { name: 'expired wrapped draft with slow feedback', batch: true, expired: true, response: 'slow' },
  { name: 'slow second approval', busy: true, response: 'slow approval' },
  { name: 'immediate queue', busy: true },
  { name: 'immediate idle' },
  { name: 'wrapped idle draft', batch: true },
  { name: 'wrapped draft followed by a turn', batch: true, response: 'turn' },
  { name: 'wrapped draft followed by an inbox peek', batch: true, peek: true },
  { name: 'narrower wrapped draft', batch: true, width: 95 },
  { name: 'batch on one row', batch: true, width: 190 },
  { name: 'wrapped draft followed by another approval', batch: true, response: 'approval' },
  { name: 'queue receipt between scans', busy: true, response: 'receipt' },
  { name: 'queue receipt and inbox peek', busy: true, response: 'receipt', peek: true },
  { name: 'early queue receipt', busy: true, response: 'early receipt' },
  { name: 'late receipt still visible', busy: true, response: 'late receipt' },
  { name: 'second approval while busy', busy: true, response: 'approval' },
  { name: 'unchanged busy editor', busy: true, response: 'still' },
  { name: 'unchanged wrapped idle editor', batch: true, response: 'still' },
  { name: 'an empty repaint before the draft returns', before: 'empty' },
  { name: 'a misplaced caret before the draft returns', batch: true, before: 'wrong row' },
  { name: 'a changed character before the draft returns', batch: true, before: 'changed' },
  { name: 'a switch to idle delivery during the approval', batch: true, before: 'hold' },
];

describe.each([5000, 30_000])('Antigravity viewer approval with a %i ms mail interval', nudgeIntervalMs => {
  it.each(['empty', 'focus out', 'focus back', 'hold', 'hold early', 'changed', 'observation', 'rate limit'])(
    'keeps unsent mail eligible after %s', async scenario => {
      vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
      const f = recordedSession('agy', { cols: 129, rows: 32 });
      const { session } = f;
      const messaging: { nudgeIntervalMs: number; nudgeWhenBusy?: 'hold' } = { nudgeIntervalMs };
      const mail = recordedMailbox(session, Date.now, messaging);
      const selectable = () => mail.mailbox.waitingNudges(session.id, 'typed').map(entry => entry.id);
      const tick = () => finish(mail.tick());
      const flush = () => finish(session.snapshot());
      const rule = '─'.repeat(129);
      function paint(body: string, busy = false, menu = false) {
        const rows = [busy ? '⣻  Working...' : '  Done', rule, '> ' + body, rule,
          busy ? 'esc to cancel    auto · Example · high' : '? for shortcuts'];
        if (menu) rows.push(' Allow this command to run?', '  ❯ 1. Allow once', '    2. Reject', ' Enter to confirm');
        f.bytes('\x1b[2J\x1b[H' + rows.join('\r\n') + '\x1b[3;' + (body.length + 3) + 'H');
      }
      paint('', true);
      await flush();
      session.nudgeState(Date.now(), undefined, true);
      const first = mail.send();
      await vi.advanceTimersByTimeAsync(2000);
      const start = performance.now();
      const at = (ms: number) => vi.advanceTimersByTimeAsync(Math.max(0, start + ms - performance.now()));
      f.observed.write = () => paint('', true, true);
      await tick();
      await flush();
      const [line] = f.writes;
      expect(f.writes).toEqual([expect.stringContaining(first)]);
      const hold = scenario.startsWith('hold');
      if (hold) messaging.nudgeWhenBusy = 'hold';
      const answer = scenario === 'hold' ? nudgeIntervalMs - 1500 : 3000;
      for (let t = 5000; t < answer; t += 5000) {
        await at(t);
        await tick();
      }
      await at(answer);
      f.observed.write = () => paint(scenario === 'empty' ? '' : scenario === 'changed' ? 'personal' : line!, hold);
      await finish(session.write('\r', { humanInput: true }));
      await flush();
      const automated: string[] = [];
      f.observed.write = data => {
        if (data.startsWith('\x1b[')) return;
        automated.push(data);
        paint(data === '\r' ? '' : data);
      };
      const focus = scenario.startsWith('focus');
      if (focus) {
        await at(answer + 500);
        await finish(session.write('\x1b[O', { terminalReport: true }));
        if (scenario === 'focus back') {
          await at(answer + 1200);
          await finish(session.write('\x1b[I', { terminalReport: true }));
        }
      }
      const scan = async () => {
        if (scenario === 'observation') await finish(session.deliverMailNudge(null, Date.now));
        else if (scenario === 'rate limit') session.checkMailDeadline();
        else await tick();
      };
      for (let t = Math.ceil(answer / 5000) * 5000; t < answer + 30_000; t += 5000) {
        await at(t);
        await scan();
      }
      if (focus || scenario === 'empty') {
        expect(automated).toEqual(focus ? ['\r'] : [line, '\r']);
        expect(selectable()).toEqual([]);
      } else {
        expect(automated).toEqual([]);
        expect(session.hasPendingMailOperation).toBe(true);
        await at(answer + 30_000);
        await scan();
        expect.soft(session.hasPendingMailOperation).toBe(false);
        expect.soft(session.mailHoldTiming).toBeUndefined();
        const held = new Set<string>();
        session.collectMailIds(held);
        expect.soft([...held]).toEqual([]);
        paint(line!);
        await flush();
        await at(60_000);
        await tick();
        const second = mail.send();
        await at(705_000);
        await tick();
        expect.soft(automated).toEqual([]);
        expect.soft(selectable()).toEqual([first, second]);
        expect.soft(mail.mailbox.inbox(session.id, { markRead: false }).map(e => e.state)).toEqual(['waiting', 'waiting']);
        paint('');
        await flush();
        await at(715_000);
        await tick();
        expect(automated).toEqual([expect.stringContaining(first), '\r']);
        expect(automated[0]).toContain(second);
      }
      expect(mail.mailbox.inbox(session.id, { markRead: false }).every(e => e.state === 'nudged')).toBe(true);
      expect(session.hasPendingMailOperation).toBe(false);
    });

  it.each(examples)('submits the original paste once with $name', async example => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    let cols = 120;
    const f = recordedSession('agy', { cols, rows: 32 });
    const { session } = f;
    const messaging: { nudgeIntervalMs: number; nudgeWhenBusy?: 'hold' } = { nudgeIntervalMs };
    const mail = recordedMailbox(session, () => Math.max(Date.now(), session.lastChangeAt() + 2000), messaging);
    const sender = mail.mailbox.claim('Sender' + 'x'.repeat(15));
    const shorter = mail.mailbox.claim('Sender' + 'x'.repeat(14));
    const ids = example.batch ? [mail.send(sender.claimId), mail.send(sender.claimId), mail.send(shorter.claimId)] : [mail.send()];
    const tick = () => finish(mail.tick());
    const flush = () => finish(session.snapshot());
    const busy = example.busy ?? false;
    let line = '';
    let menu = false;
    function paint(body: string, working: boolean, receipt = false, choice = 0) {
      menu = choice !== 0;
      const rule = '─'.repeat(cols);
      const pieces = body.match(new RegExp(`.{1,${cols - 2}}`, 'gu')) ?? [''];
      const above = [working ? '⣻  Working...' : '  Done', ...(receipt ? ['▸ ' + line + ' (alt+m to send immediately)'] : []), rule];
      const rows = [...above, ...pieces.map((piece, i) => (i ? '  ' : '> ') + piece), rule,
        working ? (receipt ? '  Press up to edit queued messages' : 'esc to cancel') + '    auto · Example · high' : '? for shortcuts'];
      if (menu) rows.push(' Allow this command to run?', (choice === 1 ? '  ❯ ' : '    ') + '1. Allow once',
        (choice === 2 ? '  ❯ ' : '    ') + '2. Reject and type something', ' Enter to confirm');
      f.bytes('\x1b[2J\x1b[H' + rows.join('\r\n') + `\x1b[${above.length + pieces.length};${3 + pieces.at(-1)!.length}H`);
    }
    paint('', true);
    await flush();
    session.nudgeState(session.lastChangeAt(), undefined, true);
    f.observed.write = data => {
      line = data;
      paint('', true, false, 1);
    };
    await tick();
    await flush();
    expect(f.writes).toEqual([line]);
    expect(line).toHaveLength(example.batch ? 168 : 85);
    expect(mail.audits.find(a => a.action === 'nudge-aborted')?.meta).toMatchObject({
      reason: 'cleanup-timeout', submitSent: false, messageIds: ids });
    if (example.expired) {
      await vi.advanceTimersByTimeAsync(31_000);
      await tick();
      expect(f.writes).toEqual([line]);
    }
    const answer = async (key: string, redraw: () => void) => {
      expect(menu).toBe(true);
      f.observed.write = redraw;
      await finish(session.write(key, { humanInput: true }));
      await flush();
    };
    if (example.width) {
      cols = example.width;
      await session.resize(cols, 32);
      paint('', true, false, 1);
      await flush();
    }
    if (example.reject) await answer('\x1b[B', () => paint('', true, false, 2));
    await answer('\r', () => {
      switch (example.before) {
        case 'empty': return paint('', false);
        case 'wrong row':
          paint(line, false);
          return f.bytes('\x1b[3;53H');
        case 'changed': return paint(line.slice(0, -1) + '!', false);
        case 'hold':
          messaging.nudgeWhenBusy = 'hold';
          return paint(line, true);
        default: paint(line, busy);
      }
    });
    if (example.before) {
      f.observed.write = () => {};
      // Observe the obstruction at the next scan, inside the confirmation window.
      await vi.advanceTimersByTimeAsync(5000);
      await tick();
      expect(f.writes).toEqual([line, '\r']);
      expect(mail.mailbox.waitingNudges(session.id, 'typed').map(entry => entry.id)).toEqual(ids);
      paint(line, busy);
      await flush();
    }

    const automated = [line];
    const states = () => mail.mailbox.inbox(session.id, { markRead: false }).map(entry => [entry.id, entry.state]);
    let atSubmit: ReturnType<typeof states> | undefined;
    const respond = (data: string) => {
      expect(menu).toBe(false);
      automated.push(data);
      if (data !== '\r') return paint(data === '\x15' ? '' : data, false);
      if (automated.filter(key => key === '\r').length > 1) return paint('', false);
      // Sample the inbox before a delayed repaint or the next scheduler scan.
      setTimeout(() => { atSubmit = states(); }, 0);
      switch (example.response) {
        case 'still': return;
        case 'resize':
          cols = 100;
          void session.resize(cols, 32);
          paint(line, false);
          setTimeout(() => paint('', false), 450);
          return;
        case 'slow': setTimeout(() => paint('', busy, busy), 450); return;
        case 'slow approval': setTimeout(() => paint('', true, false, 1), 450); return;
        case 'approval': return paint('', busy, false, 1);
        case 'turn':
          paint('', true);
          setTimeout(() => paint('', false), 3000);
          return;
        case 'early receipt':
        case 'receipt':
        case 'late receipt':
          paint('', true);
          setTimeout(() => paint('', true, true), example.response === 'early receipt' ? 150 : 500);
          if (example.response !== 'late receipt') setTimeout(() => paint('', false), 2250);
          return;
        default: paint('', busy, busy);
      }
    };
    f.observed.write = respond;
    let peeked = false;
    const selectable = new Set<string>();
    for (let i = 0; i < 71; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      if (example.peek && atSubmit && !peeked) {
        mail.peekInbox();
        await Promise.resolve();
        peeked = true;
      }
      await tick();
      if (menu) {
        await answer('\r', () => paint('', true));
        f.observed.write = respond;
      }
      if (atSubmit) for (const entry of mail.mailbox.waitingNudges(session.id, 'typed')) selectable.add(entry.id);
    }
    const nudged = ids.map(id => [id, 'nudged']);
    expect.soft(automated).toEqual([line, '\r']);
    expect.soft(atSubmit).toEqual(nudged);
    expect.soft(states()).toEqual(nudged);
    expect.soft([...selectable]).toEqual([]);
    expect.soft(session.hasPendingMailOperation).toBe(false);
    const held = new Set<string>();
    session.collectMailIds(held);
    expect.soft([...held]).toEqual([]);
    const submitted = mail.audits.filter(a => a.action === 'nudge-submitted');
    expect(submitted).toHaveLength(1);
    const meta = submitted[0]!.meta as { messageIds: string[]; queued?: boolean };
    expect(meta.messageIds).toEqual(ids);
    expect(meta.queued ?? false).toBe(busy);
    expect(mail.deliveryOutcomes.filter(a => a.action === 'nudge')).toHaveLength(1);
  });
});
