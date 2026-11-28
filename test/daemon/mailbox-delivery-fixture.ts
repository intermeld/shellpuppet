import { buildNudge, Mailbox } from '../../src/core/mailbox.js';
import type { Session } from '../../src/core/session.js';
import { Daemon } from '../../src/daemon/server.js';

type Result = Awaited<ReturnType<Session['deliverMailNudge']>>;
export function mailboxDelivery(deliverMailNudge: (batch: { line: string; ids: string[] }) => Result | Promise<Result>) {
  const mailbox = new Mailbox({ enabled: true, policy: () => true });
  mailbox.register({ kind: 'session', id: 'recipient', name: 'recipient' });
  const sender = mailbox.claim('sender');
  const lines: string[] = [];
  const session = { exited: false, pendingSchedule: () => undefined, hasUnconfirmedMail: false,
    async deliverMailNudge(batch: { line: string; ids: string[] }, _now: () => number, _onWrite: (() => void) | undefined,
      onConfirmed: (ids: string[], queued: boolean) => void) {
      lines.push(batch.line);
      const result = await deliverMailNudge(batch);
      if (result.outcome === 'sent') onConfirmed(result.ids, result.queued);
      return result;
    } };
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, manager: { get: () => session }, nudges: { queue() {} },
    audit: { record() {} } });
  const send = () => mailbox.send(sender.claimId, 'recipient', 'private text').id;
  const line = (id: string) => buildNudge([{ id, from: { id: sender.claimId, name: 'sender' } }]);
  return { deliver: () => daemon['deliverNudge']('recipient'), lines, send, line,
    entries: () => mailbox.inbox('recipient', { markRead: false }), session };
}
