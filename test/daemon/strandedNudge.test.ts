import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildNudgeBatch } from '../../src/core/mailbox.js';
import { claudeTurn } from '../integration/nudge-frame.js';
import { recordedMailbox, recordedSession } from '../integration/recorded-nudge.js';

beforeEach(() => vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }));
afterEach(() => vi.useRealTimers());

const mouseReport = '\x1b[M !!'; // Six-byte X10 mouse press from the viewer.

async function stranded(suffix: string, options: {
  onBackspace?: () => void; restoredPeer?: 'idle' | 'busy'; readWhilePending?: boolean; cols?: number;
  paintedCaret?: 'end' | 'selection' | 'missing' | 'two';
} = {}) {
  const cols = options.cols ?? 80;
  const f = recordedSession('claude', { cols, rows: 16 });
  const m = recordedMailbox(f.session, Date.now);
  const grey = (text: string) => '\x1b[38;2;136;136;136m' + text + '\x1b[0m';
  const rule = grey('─'.repeat(cols));
  let draft = '';
  let submitted = '';
  let busy = options.restoredPeer !== 'idle';
  const wrap = (line: string) => {
    const rows: string[] = [];
    while (line.trimEnd().length > cols - 4) {
      const cut = line.lastIndexOf(' ', cols - 4);
      expect(cut).toBeGreaterThan(0); // Each synthetic word fits in a row.
      rows.push(line.slice(0, cut));
      line = line.slice(cut + 1);
    }
    return [...rows, line];
  };
  const paint = () => {
    const rows = draft.split('\n').flatMap(wrap);
    const editor = rows.map((row, i) => (i ? '  ' : '❯\u00a0') + row);
    const x = 2 + rows.at(-1)!.replace(/\u200b/gu, '').length;
    if (options.paintedCaret && draft) {
      // The initial busy submit is proved. Vary the caret in the retained editor.
      const caret = busy ? 'end' : options.paintedCaret;
      const block = '\x1b[7m \x1b[27m';
      if (caret === 'two') editor[0] += block;
      if (caret !== 'missing') editor[editor.length - 1] +=
        caret === 'selection' ? '\x1b[7m  \x1b[27m' : block;
    }
    const turn = submitted ? claudeTurn(wrap(submitted).join('\r\n  ')).split('\r\n') : ['❯ an earlier task'];
    f.bytes('\x1b[2J\x1b[H' + [...turn, busy ? '✻ Thinking… (5s)' : '● Finished',
      grey('─'.repeat(cols - 13) + ' demo title ─'), ...editor, rule,
      '  Opus 5.5 medium █░░░░░░░░░ 6%', '  ? for shortcuts'].join('\r\n') +
      (options.paintedCaret && draft ? '\x1b[?25l\x1b[4;3H' : `\x1b[?25h\x1b[${turn.length + 2 + rows.length};${1 + x}H`));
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
  const { id } = m.mailbox.send(child, 'recipient', 'notice', undefined, options.restoredPeer || options.readWhilePending ? undefined : { recipient: 'recipient',
    notice: { phase: 'first', kind: 'permission', episode: 1, parentRevision: 1 } });
  m.queue();
  const original = buildNudgeBatch(m.mailbox.waitingNudges('recipient', 'typed')).line;
  f.observed.write = data => {
    if (data === mouseReport) return; // The PTY receives the click without repainting.
    if (data === '\r') {
      if (busy && !options.restoredPeer) draft += suffix;
      else {
        submitted = draft;
        draft = '';
        if (!busy) m.peekInbox();
      }
    }
    else if (data === '\x7f') { draft = draft.slice(0, -1); options.onBackspace?.(); }
    else if (data === '\x15'.repeat(data.length)) {
      for (let i = 0; i < data.length; i++) {
        const lastRow = wrap(draft.split('\n').at(-1)!).at(-1)!;
        draft = draft.slice(0, draft.length - lastRow.length);
      }
    } else draft += data;
    paint();
  };
  await tick();
  expect(f.writes).toEqual([original, '\r']);
  if (options.restoredPeer) {
    expect(m.mailbox.log().find(entry => entry.id === id)?.state).toBe('nudged');
    m.mailbox.inbox(f.session.id);
    draft = original;
  } else {
    expect(m.audits).toContainEqual({ action: 'nudge-submitted', meta: { messageIds: [id], count: 1, queued: true } });
    expect(f.session.hasUnconfirmedMail).toBe(true);
    if (options.readWhilePending) m.mailbox.inbox(f.session.id);
    else m.mailbox.end(child);
  }
  busy = false;
  submitted = '';
  paint();
  await vi.advanceTimersByTimeAsync(31_000);
  const later = options.readWhilePending ? undefined : m.send();
  const fresh = buildNudgeBatch(m.mailbox.waitingNudges('recipient', 'typed')).line;
  const prefix = original.slice(0, original.lastIndexOf(' ', cols - 4) + 1);
  return { ...f, ...m, tick, original, later, fresh, prefix, draft: () => draft,
    show: (text: string) => { draft = text; paint(); } };
}

it.each([['trailing newline', '\n'], ['trailing invisible character', '\u200b']] as const)(
  'starts a clear after proving the owned body with a %s', async (_name, suffix) => {
    const s = await stranded(suffix);
    await s.tick();
    expect(s.writes).toEqual([s.original, '\r', '\x7f']);
  });

it.each(['\n', ''] as const)('clears a read peer nudge without new mail or another Enter, suffix %j', async remaining => {
  const s = await stranded('\n', { readWhilePending: true });
  await s.tick(); // Confirmation expires after the inbox read and the turn ends.
  s.show(s.original + remaining);
  for (let i = 0; i < 5; i++) await s.tick();
  expect(s.draft()).toBe('');
  expect(s.writes).toEqual([s.original, '\r', ...(remaining ? ['\x7f'] : []), '\x15', '\x15']);
  expect(s.session.hasPendingMailOperation).toBe(false);
});

it('releases an unproved read peer draft on time without waiting for later mail', async () => {
  const s = await stranded('\npersonal row', { readWhilePending: true });
  await s.tick();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  await s.tick();
  expect(s.audits.find(a => a.action === 'nudge-released')?.meta).toMatchObject({ reason: 'expired-line-timeout' });
  const later = s.send();
  await s.tick();
  expect(s.audits.at(-1)?.meta).toMatchObject({ reason: 'draft', messageIds: [later] });
  expect(s.writes).toEqual([s.original, '\r']);
});

it.each([['newline', '\n', 1], ['trailing zero-width space', '\u200b', 1],
  ['zero-width space on the cursor row', '\n\u200b', 2]] as const)(
  'clears a withdrawn wrapped notice with a %s, then delivers fresh mail', async (_shape, suffix, backspaces) => {
    const s = await stranded(suffix);
    expect(s.original.length).toBeGreaterThan(80);
    for (let i = 0; i < 7; i++) await s.tick();
    expect(s.writes).toEqual([s.original, '\r', ...Array<string>(backspaces).fill('\x7f'), '\x15', '\x15', s.fresh, '\r']);
    expect(s.draft()).toBe('');
    expect(s.mailbox.log().find(m => m.id === s.later)?.state).toBe('nudged');
    expect(s.audits.filter(a => a.action === 'nudge-retried')).toEqual([]);
  });

it.each(['end', 'selection', 'missing', 'two'] as const)('checks Claude’s painted caret before each clear (%s)', async paintedCaret => {
  const s = await stranded('\n', { paintedCaret });
  for (let i = 0; i < 6; i++) await s.tick();
  if (paintedCaret === 'end') {
    expect(s.writes).toEqual([s.original, '\r', '\x7f', '\x15', '\x15', s.fresh, '\r']);
    expect(s.draft()).toBe('');
  } else {
    expect(s.writes).toEqual([s.original, '\r']);
    expect(s.draft()).toBe(s.original + '\n');
  }
});

it('yields between the editing keys when the person starts typing', async () => {
  let viewer: Promise<string> | undefined;
  const s = await stranded('\n', { onBackspace: () => { viewer = s.session.write('my edit', { humanInput: true }); } });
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
    (a.meta as { reason: string }).reason === 'expired-line-ownership-unproved');
  expect(held).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  await s.tick();
  expect(s.session.hasOwnedExpiredMail).toBe(false);
  expect(s.session.hasPendingMailOperation).toBe(false);
  expect(s.writes).toEqual([s.original, '\r']);
  expect(s.draft()).toBe(s.original + '\nmy draft');
  expect(s.mailbox.log().find(m => m.id === s.later)?.state).toBe('waiting');
  s.show('');
  for (let i = 0; i < 3; i++) await s.tick();
  expect(s.writes).toEqual([s.original, '\r', s.fresh, '\r']);
  expect(s.mailbox.log().find(m => m.id === s.later)?.state).toBe('nudged');
});

it('audits missing ownership proof for an expired line after its confirmation window', async () => {
  const s = await stranded('\nmy draft');
  await s.tick();
  expect(s.audits.find(a => a.action === 'nudge-held' &&
    (a.meta as { reason?: string }).reason === 'expired-line-ownership-unproved')?.meta)
    .toMatchObject({ reason: 'expired-line-ownership-unproved', messageIds: [s.later] });
  expect(s.writes).toEqual([s.original, '\r']);
});

it('leaves a confirmed wrapped idle line alone when the program restores it', async () => {
  const s = await stranded('', { restoredPeer: 'idle' });
  for (let i = 0; i < 3; i++) await s.tick();
  expect(s.writes).toEqual([s.original, '\r']);
  expect(s.draft()).toBe(s.original);
  expect(s.mailbox.log().find(m => m.id === s.later)?.state).toBe('waiting');
});

it('rechecks the remaining wrapped prefix of a restored busy peer nudge', async () => {
  const s = await stranded('', { restoredPeer: 'busy' });
  await s.tick();
  expect(s.writes).toEqual([s.original, '\r', '\x15']);
  expect(s.draft()).toBe(s.prefix);
  await s.tick();
  expect(s.writes).toEqual([s.original, '\r', '\x15', '\x15']);
  expect(s.draft()).toBe('');
  await s.tick();
  expect(s.writes).toEqual([s.original, '\r', '\x15', '\x15', s.fresh, '\r']);
  expect(s.mailbox.log().find(m => m.id === s.later)?.state).toBe('nudged');
});

it('holds when a personal row appears above the remaining body after Ctrl+U', async () => {
  const s = await stranded('\n');
  await s.tick(); // Backspace joins the trailing newline.
  await s.tick(); // Ctrl+U removes the last visual row.
  const personal = 'my own row\n' + s.prefix;
  s.show(personal);
  await s.tick();
  expect(s.writes).toEqual([s.original, '\r', '\x7f', '\x15']);
  expect(s.draft()).toBe(personal);
  expect(s.mailbox.log().find(m => m.id === s.later)?.state).toBe('waiting');
});

it('forwards a person’s keystroke between Ctrl+U scans and ends the clear', async () => {
  const s = await stranded('\n');
  await s.tick();
  await s.tick();
  await s.session.write('x', { humanInput: true });
  await vi.advanceTimersByTimeAsync(15_000);
  await s.tick();
  expect(s.writes).toEqual([s.original, '\r', '\x7f', '\x15', 'x']);
  expect(s.draft()).toBe(s.prefix + 'x');
  expect(s.mailbox.log().find(m => m.id === s.later)?.state).toBe('waiting');
});

it('sends no further key without a repaint before the recovery deadline', async () => {
  const s = await stranded('\n');
  await s.tick();
  s.observed.write = () => {}; // The PTY accepts the clear but its screen never changes.
  await s.tick();
  await s.tick();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  await s.tick();
  expect(s.session.hasOwnedExpiredMail).toBe(false);
  s.show(s.prefix);
  await s.tick();
  expect(s.writes).toEqual([s.original, '\r', '\x7f', '\x15']);
  expect(s.mailbox.log().find(m => m.id === s.later)?.state).toBe('waiting');
});

it('proves the whole remaining prefix when it still spans two rows', async () => {
  const s = await stranded('\n', { cols: 46 });
  await s.tick();
  await s.tick();
  const twoRows = s.draft();
  expect(twoRows.length).toBeGreaterThan(46);
  expect(s.original.startsWith(twoRows)).toBe(true);
  await s.tick();
  expect(s.draft()).toBe(s.prefix);
  await s.tick();
  expect(s.draft()).toBe('');
  await s.tick();
  expect(s.writes).toEqual([s.original, '\r', '\x7f', '\x15', '\x15', '\x15', s.fresh, '\r']);
});

it('withholds another Ctrl+U when a repaint still shows the full body', async () => {
  const s = await stranded('\n');
  await s.tick();
  await s.tick();
  s.show(s.original);
  await s.tick();
  expect(s.writes).toEqual([s.original, '\r', '\x7f', '\x15']);
  expect(s.draft()).toBe(s.original);
});

it.each([
  { previous: 'Backspace', next: 'Ctrl+U', cols: 182, suffix: '\n', edits: ['\x7f'] },
  { previous: 'Backspace', next: 'Backspace', cols: 182, suffix: '\n\u200b', edits: ['\x7f'] },
  { previous: 'Ctrl+U', next: 'Ctrl+U', cols: 80, suffix: '\n', edits: ['\x7f', '\x15'] },
])('withholds $next when a mouse report follows $previous', async ({ previous, cols, suffix, edits }) => {
  const s = await stranded(suffix, { cols });
  for (let i = 0; i < edits.length; i++) await s.tick();
  const remaining = previous === 'Ctrl+U' ? s.prefix : s.original + suffix.slice(0, -1);
  expect(s.draft()).toBe(remaining);
  expect(s.writes).toEqual([s.original, '\r', ...edits]);

  await s.session.writeBinary(Buffer.from(mouseReport, 'latin1'), { terminalReport: true });
  await s.tick();
  const expectedWrites = [s.original, '\r', ...edits, mouseReport];
  expect(s.writes).toEqual(expectedWrites);
  expect(s.session.hasOwnedExpiredMail).toBe(true);

  s.show(remaining);
  await s.tick();
  expect(s.writes).toEqual(expectedWrites);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  await s.tick();
  expect(s.session.hasOwnedExpiredMail).toBe(false);
  expect(s.writes).toEqual(expectedWrites);
  expect(s.draft()).toBe(remaining);
  expect(s.mailbox.log().find(m => m.id === s.later)?.state).toBe('waiting');
});
