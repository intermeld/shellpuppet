import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_NUDGE_INTERVAL_MS } from '../../src/daemon/config.js';
import { frame, modules, type Module } from './nudge-frame.js';
import { recordedMailbox, recordedSession } from './recorded-nudge.js';

beforeEach(() => { vi.useFakeTimers({ now: 60_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); });

function voice(draft: string) {
  const body = draft ? '\x1b[38;2;204;211;219m'
    : '\x1b[38;2;103;108;116mStart a message with ! to run a shell command yourself';
  return frame('muse', 80, 'word', draft)
    .replace('Voice input (Alt+V to start)', '\x1b[0;38;2;138;144;152mVoice input (Alt+V to start)\x1b[2;38;2;103;108;116m')
    .replace('❯ ', '\x1b[38;2;90;160;255m❯ ' + body);
}

function approval(line: string) {
  return voice(line) + '\x1b7\x1b[6;1H' + ['── Voice input (Alt+V to start) ──',
    'Would you like to run the following command?', '  inspect sample.txt', '⟩ 1. Yes, proceed (y)',
    '  2. No, and tell Muse Code what to do differently (esc)'].join('\r\n') + '\x1b8';
}

async function delivery(agent: Module = 'muse') {
  const f = recordedSession(agent, { cols: 80, rows: 24 });
  const draw = (draft: string) => agent === 'muse' ? voice(draft) : frame(agent, 80, 'word', draft);
  f.bytes(draw(''));
  await Promise.all([f.settle(), vi.advanceTimersByTimeAsync(2000)]);
  const mail = recordedMailbox(f.session, Date.now, { nudgeIntervalMs: DEFAULT_NUDGE_INTERVAL_MS });
  const id = mail.send();
  const start = Date.now();
  const keys: number[] = [];
  let line = '';
  let complete = false;
  const paint = (draft: string) => {
    complete = draft === line;
    f.bytes(draw(draft));
  };
  f.observed.write = data => {
    if (data === '\r') {
      keys.push(Date.now() - start);
      if (complete) {
        if (agent === 'claude') f.readInbox([id]);
        paint('');
      }
    } else if (!line) line = data;
  };
  const tick = mail.tick();
  await vi.advanceTimersByTimeAsync(1);
  expect(line).toContain('[ShellPuppet]');
  expect(line.length).toBeGreaterThan(78);
  const first = line.slice(0, line.lastIndexOf(' ', 78));
  // Use the normal five-second daemon scans through expiry. A late first
  // key must beat the next eligible scan without a second body or key.
  const until = (ms: number) => vi.advanceTimersByTimeAsync(start + ms - Date.now());
  const scans = async (beforeExpiry?: () => void) => {
    await until(5000);
    await tick;
    for (let ms = 5000; ms <= 35_000; ms += 5000) {
      await until(ms);
      if (ms === DEFAULT_NUDGE_INTERVAL_MS) beforeExpiry?.();
      await Promise.all([mail.tick(), vi.advanceTimersByTimeAsync(3000)]);
    }
  };
  return { ...f, mail, id, line, first, keys, paint, until, scans };
}

for (const agent of modules.filter(name => name !== 'codex')) {
  const delays = agent === 'muse' ? [300, 450, 600, 800, 1500, 5000] : [5000];
  for (const split of [false, true]) {
    it.each(delays)('submits ' + agent + ' mail ' + (split ? 'in two parts' : 'in one paint') + ' at %i ms', async delay => {
      const f = await delivery(agent);
      if (split) {
        await f.until(100);
        f.paint(f.first);
      }
      await f.until(delay);
      if (delay > 700) expect(f.session.pendingMailReason).toBe('pending-submit');
      f.paint(f.line);
      await f.scans();
      expect(f.keys).toHaveLength(1);
      expect(f.keys[0]).toBeGreaterThanOrEqual(Math.max(400, delay));
      expect(f.keys[0]).toBeLessThanOrEqual(delay + 1500);
      expect(f.writes).toEqual([f.line, '\r']);
      expect(f.mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [f.id], count: 1 } }]);
      expect(f.mail.audits.some(entry => entry.action === 'nudge-expired')).toBe(false);
    });
  }
}

it('keeps a late Codex echo available for the viewer to clear', async () => {
  const f = await delivery('codex');
  await f.until(5000);
  f.paint(f.line);
  await f.until(7000);
  expect(f.writes).toEqual([f.line]);
  await Promise.all([f.session.write('x', { humanInput: true }), vi.advanceTimersByTimeAsync(100)]);
  expect(f.writes).toEqual([f.line, '\x15', 'x']);
  expect(f.mail.deliveryOutcomes).toEqual([]);
});

it.each(['first row', 'different text', 'question', 'viewer', 'moved caret', 'no echo'])('holds the late Muse key for %s', async kind => {
  const f = await delivery();
  await f.until(100);
  if (kind !== 'no echo') f.paint(f.first);
  await f.until(1000);
  if (kind === 'different text') f.paint(f.line + '!');
  if (kind === 'question') f.bytes(approval(f.line));
  if (kind === 'viewer') {
    await Promise.all([f.session.write('x', { humanInput: true }), vi.advanceTimersByTimeAsync(100)]);
    f.paint(f.line);
  }
  if (kind === 'moved caret') f.bytes(voice(f.line) + '\x1b[2;5H');
  const expected = kind === 'viewer' ? [f.line, 'x'] : [f.line];
  await f.scans(() => expect(f.writes).toEqual(expected));
  if (kind === 'question') expect(f.session.answerablePrompt((await f.session.snapshot()).screen)).toBeTruthy();
  // After expiry an entirely empty editor admits a fresh paste. Neither
  // attempt may send Enter without seeing the line.
  expect(f.writes).toEqual(kind === 'no echo' ? [f.line, f.line] : expected);
  expect(f.mail.deliveryOutcomes).toEqual([]);
});

it('finishes a complete late draft when the first parser drain runs out of time', async () => {
  const f = await delivery();
  await f.until(1000);
  f.paint(f.line);
  const renderer = f.session['renderer'];
  vi.spyOn(renderer, 'flush').mockReturnValueOnce(new Promise(resolve => setTimeout(resolve, 400)));
  await f.until(3000);
  expect(f.writes).toEqual([f.line, '\r']);
  expect(f.mail.deliveryOutcomes).toHaveLength(1);
});

it.each(['question', 'viewer', 'changed line', 'read'])('checks again for %s inside the late submit slot', async kind => {
  const f = await delivery();
  await f.until(1000);
  expect(f.session.pendingMailReason).toBe('pending-submit');
  f.paint(f.line);
  const renderer = f.session['renderer'];
  const flush = renderer.flush.bind(renderer);
  let viewer: Promise<string> | undefined;
  const drain = vi.spyOn(renderer, 'flush').mockImplementationOnce(() => {
    if (kind === 'question') f.bytes(approval(f.line));
    if (kind === 'viewer') viewer = f.session.write('x', { humanInput: true });
    if (kind === 'changed line') f.paint(f.first);
    if (kind === 'read') f.mail.mailbox.inbox(f.session.id, { markRead: true });
    return flush();
  });
  await f.until(3000);
  expect(drain).toHaveBeenCalled();
  if (kind === 'viewer') {
    await viewer;
    expect(f.writes.at(-1)).toBe('x');
  }
  expect(f.keys).toEqual([]);
  expect(f.mail.deliveryOutcomes).toEqual([]);
});

it('keeps later mail behind the interval after finishing a slow first paste', async () => {
  const f = await delivery();
  await f.until(1000);
  const later = f.mail.send();
  f.paint(f.line);
  await f.until(3000);
  await f.mail.tick();
  expect(f.writes).toEqual([f.line, '\r']);
  expect(f.mail.mailbox.waitingNudges(f.session.id, 'typed').map(entry => entry.id)).toEqual([later]);
});
