import { expect, it } from 'vitest';
import { batch, recordedMailbox, recordedSession } from './recorded-nudge.js';
import { eventually } from './helpers.js';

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
    f.bytes('\x1b[2J\x1b[H' + rows.map(row => row.length === cols ? row : row + '\r\n').join(''));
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
