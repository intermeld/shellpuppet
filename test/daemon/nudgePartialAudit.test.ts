import { expect, it } from 'vitest';
import { MailNudgeWriteError, SessionInputFailedError } from '../../src/core/session.js';
import type { Session } from '../../src/core/session.js';
import { Daemon } from '../../src/daemon/server.js';

function failingDelivery(error: Error): { daemon: Daemon; session: Session;
  audit: { action: string; meta: Record<string, unknown> }[] } {
  const audit: { action: string; meta: Record<string, unknown> }[] = [];
  const session = {
    id: 's1',
    exited: false,
    pendingSchedule: () => undefined,
    deliverMailNudge: () => Promise.reject(new MailNudgeWriteError(1_024, error)),
  } as unknown as Session;
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { manager: { get: () => session }, mailbox: {
    participant: () => ({ kind: 'session' }),
    observeNudgeHold: () => [],
    nudgeBatchFinished: () => () => false,
    nudgeBatchLeftWithoutRead: () => () => false,
    waitingNudges: () => [{ id: 'm1', state: 'waiting', from: { name: 'sender' } }],
  }, audit: { record: (_actor: string, action: string, _id: string,
    meta: Record<string, unknown>) => { audit.push({ action, meta }); } } });
  return { daemon, session, audit };
}

it('audits the accepted prefix before returning an input-pipe failure', async () => {
  const { daemon, audit } = failingDelivery(new SessionInputFailedError('s1', new Error('pipe closed')));
  const result = await daemon['deliverNudge']('s1');
  expect(result).toBe('wait');
  expect(audit).toEqual([{ action: 'nudge-aborted', meta: {
    messageIds: ['m1'], count: 1, reason: 'input-failed',
    pendingBody: true, typedChars: 1_024, submitSent: false,
  } }]);
});

it('audits the accepted prefix before propagating another write failure', async () => {
  const { daemon, audit } = failingDelivery(new Error('write failed'));
  await expect(daemon['deliverNudge']('s1'))
    .rejects.toThrow('write failed');
  expect(audit).toEqual([{ action: 'nudge-aborted', meta: {
    messageIds: ['m1'], count: 1, reason: 'write-failed',
    pendingBody: true, typedChars: 1_024, submitSent: false,
  } }]);
});
