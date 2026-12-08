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
  if (otherDraft) await f.session.write('!', { humanInput: true });
  expect(f.session.hasUnconfirmedMail).toBe(false);
});

it.each([false, true])('retains a cancelled partial echo across scans, with a subsequent human edit %s', async edited => {
  const f = recordedSession();
  await f.prepare();
  const mail = recordedMailbox(f.session);
  mail.mailbox.register({ id: 'child', name: 'child', kind: 'session' });
  mail.mailbox.send('child', 'recipient', 'notice', undefined, {
    recipient: f.session.id, notice: { phase: 'first', kind: 'permission', parentRevision: 1 },
  });
  let line = '';
  f.observed.write = data => {
    if (data.startsWith('[ShellPuppet]')) {
      line = data;
      f.line(data.slice(0, 20));
      mail.mailbox.end('child');
    }
  };
  mail.queue();
  await mail.tick();
  expect(f.writes).toEqual([line]);
  const retainedAfterPartial = f.session.hasUnconfirmedMail;
  if (edited) {
    await f.session.write('my draft', { humanInput: true });
    f.line('my draft');
    await mail.tick();
    // Even an exact copy later typed by the person belongs to that person.
    f.line(line);
    await mail.tick();
    expect(f.writes).toEqual([line, 'my draft']);
  } else {
    f.line(line);
    await mail.tick();
    expect(f.writes).toEqual([line, '\x15']);
    expect(f.session.hasUnconfirmedMail).toBe(true);
    await mail.tick();
    expect(f.writes).toEqual([line, '\x15']);
    f.paint('reasoning/claude-answered');
    await mail.tick();
  }
  expect(f.session.hasUnconfirmedMail).toBe(false);
  expect(retainedAfterPartial).toBe(true);
  expect(mail.deliveryOutcomes).toEqual([]);
});
