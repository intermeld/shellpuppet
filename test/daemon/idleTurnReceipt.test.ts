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
async function station() {
  const f = recordedSession('claude', { cols, rows: 26 });
  f.bytes(frame(['❯ earlier request']));
  await advance(f.settle());
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  return { ...f, mail, id, scan: () => advance(mail.tick()),
    waiting: () => mail.mailbox.waitingNudges(f.session.id, 'typed').map(entry => entry.id) };
}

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
    f.bytes(frame(['❯ scheduled reminder'], batch.line));
    const accepted = frame(['❯ scheduled reminder', '', claudeTurn(batch.line), '']);
    f.observed.write = () => f.bytes(kind === 'past confirmation timeout' ? frame(['❯ another reminder'], '', true) : accepted);
    await f.scan();
    if (kind === 'past confirmation timeout') {
      await f.scan();
      expect(f.waiting()).toEqual([f.id]);
      expect(f.mail.deliveryOutcomes).toEqual([]);
      f.bytes(accepted); // Delayed evidence for the expiry retry.
    }
    await f.scan();
    expect(f.writes).toEqual([batch.line, '\r', '\r']);
    expect(f.waiting()).toEqual([]);
    expect(f.session.hasPendingMailOperation).toBe(false);
    expect(f.mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [f.id], count: 1 } }]);
  });

it('requires a fresh, complete user echo for the latest turn', async () => {
  const f = await station();
  f.observed.write = data => f.bytes(data === '\r' ? frame(['❯ scheduled reminder'], '', true) :
    frame(['❯ earlier request'], data));
  await f.scan();
  const own = claudeTurn(batch.line);
  for (const turns of [
    [own, '', '❯ scheduled reminder'], ['❯ ' + batch.line], [own, '  additional text'],
    [own, '', '\x1b[48;2;55;55;55m  more of the user prompt\x1b[0m'], [own, '  ⎿  Queued · ctrl+x ctrl+s to send now'],
    [claudeTurn(batch.line + '!')],
  ]) {
    f.bytes(frame(turns, '', true));
    await f.scan();
    expect(f.waiting()).toEqual([f.id]);
    expect(f.mail.deliveryOutcomes).toEqual([]);
  }
  f.bytes(frame([own, ''], '', true));
  await f.scan();
  expect(f.waiting()).toEqual([]);
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('can reoffer waiting mail at a settled empty editor after the recovery window', async () => {
  const f = await station();
  f.observed.write = data => f.bytes(data === '\r' ? frame(['❯ scheduled reminder'], '', true) :
    frame(['❯ earlier request'], data));
  await f.scan();
  await vi.advanceTimersByTimeAsync(31_000);
  await f.scan();
  await vi.advanceTimersByTimeAsync(600_000);
  await f.scan();
  expect(f.waiting()).toEqual([f.id]);
  expect(f.writes).toEqual([batch.line, '\r']);
  f.bytes(frame(['❯ scheduled reminder']));
  f.observed.write = data => f.bytes(data === '\r' ? frame([claudeTurn(batch.line), '']) :
    frame(['❯ scheduled reminder'], data));
  await f.scan();
  await f.scan();
  expect(f.writes).toEqual([batch.line, '\r', batch.line, '\r']);
  expect(f.waiting()).toEqual([]);
});

it('clears the restored line when the recipient read the mail during the unrelated turn', async () => {
  const f = await station();
  const scheduled = ['❯ scheduled reminder'];
  f.observed.write = data => f.bytes(data === '\r' ? frame(scheduled, '', true) : frame(['❯ earlier request'], data));
  await f.scan();
  f.mail.mailbox.inbox(f.session.id);
  await vi.advanceTimersByTimeAsync(31_000);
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
