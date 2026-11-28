import { buildNudge, Mailbox } from '../../src/core/mailbox.js';
import { Daemon } from '../../src/daemon/server.js';

export function mailboxDelivery(deliverMailNudge: (batch: { line: string; ids: string[] }) => unknown) {
  const mailbox = new Mailbox({ enabled: true, policy: () => true });
  mailbox.register({ kind: 'session', id: 'recipient', name: 'recipient' });
  const sender = mailbox.claim('sender');
  const lines: string[] = [];
  const session = { exited: false, pendingSchedule: () => undefined, hasUnconfirmedMail: false,
    deliverMailNudge(batch: { line: string; ids: string[] }) {
      lines.push(batch.line);
      return deliverMailNudge(batch);
    } };
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, manager: { get: () => session }, nudges: { queue() {} },
    audit: { record() {} } });
  const send = () => mailbox.send(sender.claimId, 'recipient', 'private text').id;
  const line = (id: string) => buildNudge([{ id, from: { id: sender.claimId, name: 'sender' } }]);
  return { deliver: () => daemon['deliverNudge']('recipient'), lines, send, line,
    entries: () => mailbox.inbox('recipient', { markRead: false }), session };
}
