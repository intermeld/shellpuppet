import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildNudgeBatch } from '../../src/core/mailbox.js';
import { recordedMailbox, recordedSession } from '../integration/recorded-nudge.js';

beforeEach(() => vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }));
afterEach(() => vi.useRealTimers());

async function stranded(suffix: string, onBackspace?: () => void) {
  const cols = 80;
  const f = recordedSession('claude', { cols, rows: 16 });
  const m = recordedMailbox(f.session, Date.now);
  const grey = (text: string) => '\x1b[38;2;136;136;136m' + text + '\x1b[0m';
  const rule = grey('─'.repeat(cols));
  let draft = '';
  let busy = true;
  const paint = () => {
    const parts = draft.split('\n');
    const first = parts.shift()!;
    const cut = first.length > cols - 4 ? first.lastIndexOf(' ', cols - 4) : -1;
    const rows = cut < 0 ? [first] : [first.slice(0, cut), first.slice(cut + 1)];
    rows.push(...parts);
    const editor = rows.map((row, i) => (i ? '  ' : '❯\u00a0') + row);
    const x = 2 + rows.at(-1)!.replace(/\u200b/gu, '').length;
    f.bytes('\x1b[2J\x1b[H' + ['❯ an earlier task', busy ? '✻ Thinking… (5s)' : '● Finished',
      grey('─'.repeat(cols - 13) + ' demo title ─'), ...editor, rule,
      '  Opus 5.5 medium █░░░░░░░░░ 6%', '  ? for shortcuts'].join('\r\n') +
      `\x1b[${3 + rows.length};${1 + x}H`);
  };
  const tick = async () => {
    const pending = m.tick();
    await vi.advanceTimersByTimeAsync(2000);
    await pending;
  };
  paint();
  await vi.advanceTimersByTimeAsync(10);
  f.session.nudgeState(Date.now(), undefined, true);
  await vi.advanceTimersByTimeAsync(2000);
  const child = 'example-child-reviewer';
  m.mailbox.register({ kind: 'session', id: child, name: child });
  const { id } = m.mailbox.send(child, 'recipient', 'notice', undefined, { recipient: 'recipient',
    notice: { phase: 'first', kind: 'permission', episode: 1, parentRevision: 1 } });
  m.queue();
  const original = buildNudgeBatch(m.mailbox.waitingNudges('recipient', 'typed')).line;
  expect(original.length).toBeGreaterThan(cols);
  f.observed.write = data => {
    if (data === '\r') draft = busy ? draft + suffix : '';
    else if (data === '\x7f') { draft = draft.slice(0, -1); onBackspace?.(); }
    else if (data === '\x15'.repeat(data.length)) {
      for (let i = 0; i < data.length; i++) {
        const cut = draft.lastIndexOf('\n');
        if (cut >= 0) draft = draft.slice(0, cut + 1);
        else if (draft.trimEnd().length > cols - 4) draft = draft.slice(0, draft.lastIndexOf(' ', cols - 4) + 1);
        else draft = '';
      }
    } else draft += data;
    paint();
  };
  await tick();
  expect(f.writes).toEqual([original, '\r']);
  expect(m.audits).toContainEqual({ action: 'nudge-submitted', meta: { messageIds: [id], count: 1, queued: true } });
  expect(f.session.hasUnconfirmedMail).toBe(true);
  m.mailbox.end(child);
  busy = false;
  paint();
  await vi.advanceTimersByTimeAsync(31_000);
  const later = m.send();
  const fresh = buildNudgeBatch(m.mailbox.waitingNudges('recipient', 'typed')).line;
  return { ...f, ...m, tick, original, later, fresh, draft: () => draft,
    empty: () => { draft = ''; paint(); } };
}

it.each([['newline', '\n', 1], ['trailing zero-width space', '\u200b', 1],
  ['zero-width space on the cursor row', '\n\u200b', 2]] as const)(
  'clears a withdrawn wrapped notice with a %s, then delivers fresh mail', async (_shape, suffix, backspaces) => {
    const s = await stranded(suffix);
    for (let i = 0; i < 7; i++) await s.tick();
    expect(s.writes).toEqual([s.original, '\r', ...Array<string>(backspaces).fill('\x7f'), '\x15\x15', s.fresh, '\r']);
    expect(s.draft()).toBe('');
    expect(s.mailbox.log().find(m => m.id === s.later)?.state).toBe('nudged');
    expect(s.audits.filter(a => a.action === 'nudge-retried')).toEqual([]);
  });

it('yields between the editing keys when the person starts typing', async () => {
  let viewer: Promise<string> | undefined;
  const s = await stranded('\n', () => { viewer = s.session.write('my edit', { humanInput: true }); });
  for (let i = 0; i < 4; i++) await s.tick();
  await viewer;
  expect(s.writes).toEqual([s.original, '\r', '\x7f', 'my edit']);
  expect(s.draft()).toBe(s.original + 'my edit');
  expect(s.mailbox.log().find(m => m.id === s.later)?.state).toBe('waiting');
});

it('reports a continuing hold, relinquishes the unproved draft, and delivers at the next empty editor', async () => {
  const s = await stranded('\nmy draft');
  await s.tick();
  await s.tick();
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  await s.tick();
  const held = s.audits.filter(a => a.action === 'nudge-held' &&
    (a.meta as { reason: string }).reason === 'expired-line');
  expect(held).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  await s.tick();
  expect(s.session.hasOwnedExpiredMail).toBe(false);
  expect(s.session.hasPendingMailOperation).toBe(false);
  expect(s.writes).toEqual([s.original, '\r']);
  expect(s.draft()).toBe(s.original + '\nmy draft');
  expect(s.mailbox.log().find(m => m.id === s.later)?.state).toBe('waiting');
  s.empty();
  for (let i = 0; i < 3; i++) await s.tick();
  expect(s.writes).toEqual([s.original, '\r', s.fresh, '\r']);
  expect(s.mailbox.log().find(m => m.id === s.later)?.state).toBe('nudged');
});
