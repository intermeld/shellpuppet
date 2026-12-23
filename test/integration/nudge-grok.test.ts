import { expect, it } from 'vitest';
import { batch, recordedMailbox, recordedSession } from './recorded-nudge.js';
import { eventually } from './helpers.js';
import { besidePanel, sideTurn } from '../fixtures/grokPanel.js';

it('delivers one nudge beside a changing Grok panel after seeing the exact draft', async () => {
  const f = recordedSession('grok', { cols: 160, rows: 14 });
  const paint = (draft: string) => {
    const rows = besidePanel(sideTurn(120, draft), 40, draft ? 'New activity' : 'Idle');
    f.bytes('\x1b[2J\x1b[H' + rows.join('\r\n') + '\x1b[10;' + (47 + draft.length) + 'H');
  };
  paint('');
  await f.settle();
  f.observed.write = data => paint(data === '\r' ? '' : data);
  await f.expectSent();
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('delivers mail through the empty unified-channel Grok composer', async () => {
  const cols = 112;
  const f = recordedSession('grok', { cols, rows: 14 });
  const paint = (draft: string) => {
    const label = ' Grok sample · review ─┘';
    const keys = draft
      ? '  Enter:send  │  Alt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+x:shortcuts'
      : '  Shift+Tab:mode  │  Ctrl+x:shortcuts';
    const footer = keys.padEnd(cols - '[unified]'.length) + '[unified]';
    const rows = ['     A sample answer.', '', '     Worked for 2s', '',
      `  ┌${'─'.repeat(cols - 4)}┐`, `  │ > ${draft}`.padEnd(cols - 1) + '│',
      `  └${'─'.repeat(cols - 3 - label.length)}${label}`, '', footer];
    f.bytes('\x1b[2J\x1b[H' + rows.map((row, index) =>
      row.length === cols && rows[index + 1] !== '' ? row : row + '\r\n').join('') +
      `\x1b[6;${7 + draft.length}H`);
  };
  paint('');
  await f.settle();
  const mail = recordedMailbox(f.session);
  mail.send();
  f.observed.write = data => paint(data === '\r' ? '' : data);
  await eventually(async () => {
    await mail.tick();
    return mail.deliveryOutcomes.length > 0;
  });
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: batch.ids, count: 1 } }]);
});

it('records the queued audit flag when Grok paints the occupied busy composer', async () => {
  const f = recordedSession('grok');
  const paint = (draft: string) => {
    const cols = 187;
    const label = ' Grok 4.7 (xhigh) · auto-review ─┘';
    const hints = draft
      ? '  Enter:queue  │  Alt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+Enter:send now  │  Ctrl+x:shortcuts'
      : '  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts';
    const rows = ['   / Thinking… 3s', '  ┌' + '─'.repeat(cols - 4) + '┐',
      ('  │ > ' + draft).padEnd(cols - 1) + '│', '  └' + '─'.repeat(cols - 3 - label.length) + label,
      '  Grok 4.7 xhigh █░░░░░░░░░ 12%', hints];
    f.bytes('\x1b[2J\x1b[H' + rows.map(row => row.length === cols ? row : row + '\r\n').join('') +
      `\x1b[3;${7 + draft.length}H`);
  };
  paint('');
  await f.settle();
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000).queued).toBe(true);
  const mail = recordedMailbox(f.session);
  mail.send();
  f.observed.write = data => paint(data === '\r' ? '' : data);
  await eventually(async () => {
    await mail.tick();
    return mail.deliveryOutcomes.length > 0;
  });
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: batch.ids, count: 1, queued: true } }]);
});
