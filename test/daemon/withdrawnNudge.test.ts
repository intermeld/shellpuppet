import { expect, it } from 'vitest';
import { recordedMailbox, recordedSession } from '../integration/recorded-nudge.js';

it.each([false, true])('cancels a withdrawn nudge during typing, with an unrelated draft %s', async otherDraft => {
  const f = recordedSession();
  await f.prepare();
  const mail = recordedMailbox(f.session);
  mail.mailbox.register({ kind: 'session', id: 'child', name: 'child' });
  const notice = mail.mailbox.send('child', 'recipient', 'private command', undefined, {
    recipient: f.session.id, notice: { episode: 1, parentRevision: 1, kind: 'permission', phase: 'first' },
  });
  // Wake the scheduler just as a normal mailbox message event would.
  f.observed.write = data => {
    if (data.startsWith('[ShellPuppet]')) {
      f.line(otherDraft ? 'my unfinished draft' : data);
      mail.mailbox.end('child');
    } else if (data === '\x15') {
      f.paint('reasoning/claude-answered');
    }
  };
  mail.queue();
  await mail.tick();
  await mail.tick();
  expect(f.writes[0]).toContain(notice.id);
  expect(f.writes.join('')).not.toContain('private command');
  expect(f.writes).not.toContain('\r');
  expect(f.writes.includes('\x15')).toBe(!otherDraft);
  expect(mail.audits.filter(a => a.action === 'nudge')).toEqual([]);
  expect(f.session.hasUnconfirmedMail).toBe(false);
});
