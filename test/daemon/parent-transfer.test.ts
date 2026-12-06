import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { changeParent } from '../../src/client/parentTransfer.js';
import type { Session } from '../../src/core/session.js';
import { NULL_LOGGER } from '../../src/core/types.js';
import type { Auditor } from '../../src/daemon/audit.js';
import { maxParentAuditFailuresPerActor, maxParentReceipts, parentRetryMs } from '../../src/daemon/parentTransfers.js';
import { Daemon } from '../../src/daemon/server.js';

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach(stop => stop()));

function fixture() {
  let now = Date.now();
  const append = vi.fn<Auditor['record']>(), record = vi.fn<Auditor['record']>();
  const daemon = new Daemon({ logger: NULL_LOGGER, home: '.', now: () => now, audit: { captureContent: false, record, recordRequired: append },
    launchProfiles: { profiles: [], problems: [], sessionLaunch: ['chair'] }, messaging: { enabled: true, allow: ['parent-child'] } });
  const box = daemon['mailbox'], manager = daemon['manager'];
  cleanup.push(() => daemon['notices'].stop());
  for (const id of ['s1', 's2', 's3', 's4']) {
    const stub = { id, exited: false, parentRevision: 1, cwd: '.', label: id, agent: null, summary: () => ({ ...stub }) };
    manager['sessions'].set(id, stub as unknown as Session);
    manager['identities'].set(id, { cliPath: '', token: 'proof-' + id, instanceId: daemon['instanceId'] });
    box.register({ id, name: id === 's4' ? 'chair' : id, kind: 'session', role: id === 's4' ? 'chair' : 'delegate' });
  }
  const claim = box.claim('outside');
  const proof = (id: string) => ({ 'x-shellpuppet-session': id, 'x-shellpuppet-session-token': 'proof-' + id });
  const claimProof = { 'x-shellpuppet-claim': claim.claimId, 'x-shellpuppet-claim-secret': claim.secret };
  const call = async (op: 'adopt' | 'reassign', child: string, headers: Record<string, string>, body: Record<string, unknown> = {}, query = '') => {
    const path = '/sessions/' + child + '/' + op;
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', headers }) as IncomingMessage;
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await daemon['handleClientRequest'](req, res as unknown as ServerResponse, new URL(path + query, 'http://localhost'),
      path.slice(1).split('/'), 'client');
    return { status: res.writeHead.mock.calls[0]![0] as number, body: JSON.parse(String(res.end.mock.calls[0]![0])) as Record<string, unknown> };
  };
  return { daemon, box, manager, append, record, proof, claim, claimProof, call, advance: (ms: number) => { now += ms; } };
}

it('requires the original instance and revision before an adapter looks up a caller-supplied request id', async () => {
  const transport = vi.fn(() => Promise.reject(new Error('Unexpected observation lookup.')));
  // An empty private home also models a caller whose old retry records have expired.
  vi.stubEnv('SHELLPUPPET_HOME', join(tmpdir(), randomUUID()));
  try {
    for (const selection of [{}, { instanceId: 'original' }, { expectedParentRevision: 1 }]) {
      await expect(changeParent('adopt', { session: 's2', requestId: 'recover', ...selection }, transport))
        .rejects.toThrow(/instance.*revision/i);
    }
    expect(transport).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});

it('leaves receipt capacity available after an ineligible transfer', async () => {
  const { daemon, proof, call, manager, box } = fixture();
  const args = { instanceId: daemon['instanceId'], expectedParentRevision: 1, requestId: 'selected' };
  const service = daemon['transfers'];
  for (const actor of ['s1', 's3']) expect(service.observe('s2', box.participant(actor)).status).toBe(200);
  expect((await call('adopt', 's3', proof('s3'), args)).status).toBe(409);
  expect((await call('adopt', 's99', proof('s1'), args)).status).toBe(409);
  expect((await call('reassign', 's2', proof('s3'), { ...args, parent: 's4' })).status).toBe(403);
  expect(daemon['transfers']['receipts']?.size ?? 0).toBe(0);
  expect((await call('adopt', 's2', proof('s1'), args)).status).toBe(200);
  expect(manager.get('s2')).toMatchObject({ parent: 's1', parentRevision: 2 });
});

it('validates both session ids before allocating a receipt', async () => {
  const { daemon, call, proof } = fixture();
  const args = { instanceId: daemon['instanceId'], expectedParentRevision: 1, requestId: 'bounded' };
  for (const id of ['s01', 's12345678901234567', 'other']) {
    expect((await call('adopt', id, proof('s1'), args)).status).toBe(400);
    expect((await call('reassign', 's2', proof('s1'), { ...args, parent: id })).status).toBe(400);
  }
  expect(daemon['transfers']['receipts']?.size ?? 0).toBe(0);
});

it('stores a fixed-size digest of committed arguments', async () => {
  const { daemon, call, proof } = fixture();
  const args = { instanceId: daemon['instanceId'], expectedParentRevision: 1, requestId: 'digest' };
  expect((await call('adopt', 's2', proof('s1'), args)).status).toBe(200);
  const [receipt] = daemon['transfers']['receipts'].values();
  expect(receipt).toHaveProperty('argumentDigest', expect.stringMatching(/^[a-f0-9]{64}$/));
  expect(receipt).not.toHaveProperty('arguments');
});

it('accepts one of two adopters and directs the other to reassign', async () => {
  const { call, proof, append } = fixture();
  const replies = await Promise.all(['s1', 's3'].map(id => call('adopt', 's2', proof(id))));
  expect(replies.map(r => r.status).sort()).toEqual([200, 409]);
  expect(replies.find(r => r.status === 409)?.body.error).toMatch(/reassign/);
  expect(append.mock.calls.filter(entry => entry[1] === 'parent-adopted')).toHaveLength(1);
});

it('checks the session proof, live endpoints, self, ancestors, instance and revision', async () => {
  const { call, proof, manager, claimProof } = fixture();
  for (const headers of [{}, claimProof, { ...claimProof, 'x-shellpuppet-inside-session': '1' },
    { ...proof('s1'), 'x-shellpuppet-session-token': 'wrong', ...claimProof }]) {
    expect((await call('adopt', 's2', headers)).status).toBe(403);
  }
  for (const args of [{ instanceId: 'old' }, { expectedParentRevision: 0 }]) {
    expect((await call('adopt', 's2', proof('s1'), args)).status).toBe(409);
  }
  expect((await call('adopt', 's1', proof('s1'))).status).toBe(409);
  expect((await call('adopt', 's2', proof('s1'))).status).toBe(200);
  expect((await call('adopt', 's3', proof('s2'))).status).toBe(200);
  expect((await call('adopt', 's1', proof('s3'))).status).toBe(409);
  for (const parent of ['s2', 's3']) expect((await call('reassign', 's2', proof('s1'), { parent })).status).toBe(409);
  Object.defineProperty(manager.get('s4'), 'programEnded', { value: true });
  expect((await call('adopt', 's4', proof('s1'))).status).toBe(409);
  expect((await call('adopt', 's1', proof('s4'))).status).toBe(403);
  expect((await call('reassign', 's2', proof('s1'), { parent: 's4' })).status).toBe(409);
  Object.defineProperty(manager.get('s2'), 'exited', { value: true });
  expect((await call('reassign', 's2', proof('s1'), { parent: 's3' })).status).toBe(409);
});

it('processes recorded parent loss before checking a transfer against the selected revision', async () => {
  const { daemon, call, proof, manager, box, append, record } = fixture();
  expect((await call('adopt', 's2', proof('s1'))).status).toBe(200);
  Object.defineProperty(manager.get('s1'), 'programEnded', { value: true });
  expect((await call('adopt', 's2', proof('s3'), { expectedParentRevision: 2 })).status).toBe(409);
  const child = manager.get('s2')!;
  expect(child.parent).toBeUndefined();
  expect(child.parentRevision).toBe(3);
  expect(box.inbox('s3')).toEqual([]);
  expect((await call('adopt', 's2', proof('s3'), { expectedParentRevision: 3 })).status).toBe(200);
  daemon['endMailboxParticipant']('s1');
  expect(child).toMatchObject({ parent: 's3', parentRevision: 4 });
  expect(record.mock.calls.filter(args => args[1] === 'parent-ended')).toMatchObject([
    ['daemon', 'parent-ended', 's2', { former: 's1', beforeRevision: 2, afterRevision: 3 }, undefined],
  ]);
  expect(append.mock.calls.filter(args => args[1] === 'parent-adopted')).toHaveLength(2);
  expect(box.inbox('s3')).toMatchObject([{ notice: { phase: 'handover', parentRevision: 4 } }]);
});

it('recovers committed results at capacity and refuses stale retries after pruning', async () => {
  const { call, daemon, proof, manager, advance } = fixture();
  const args = { instanceId: daemon['instanceId'], expectedParentRevision: 1, requestId: 'committed' };
  const result = await call('adopt', 's2', proof('s1'), args);
  expect(result.status).toBe(200);
  const receipts = daemon['transfers']['receipts'];
  // Seed the capacity boundary with one already committed fixture receipt.
  const receipt = receipts.get(args.requestId)!;
  for (let i = 1; i < maxParentReceipts; i++) receipts.set('fixture-' + String(i), receipt);
  expect(await call('adopt', 's2', proof('s1'), args)).toEqual(result);
  expect((await call('adopt', 's3', proof('s4'))).status).toBe(429);

  advance(parentRetryMs);
  expect((await call('adopt', 's3', proof('s4'))).status).toBe(200);
  expect(receipts.has(args.requestId)).toBe(false);
  expect((await call('reassign', 's2', proof('s1'), { parent: 's3' })).status).toBe(200);
  daemon['endMailboxParticipant']('s3');
  for (const partial of [{}, { instanceId: args.instanceId }, { expectedParentRevision: 1 }]) {
    expect((await call('adopt', 's2', proof('s1'), { requestId: args.requestId, ...partial })).status).toBe(400);
  }
  expect((await call('adopt', 's2', proof('s1'), args)).status).toBe(409);
  expect(manager.get('s2')?.parent).toBeUndefined();
  expect(manager.get('s2')?.parentRevision).toBe(4);
});

it('requires the current session or claim, including on requests labelled as dashboard actions', async () => {
  const { daemon, call, proof, manager, claimProof, claim } = fixture();
  const child = manager.get('s2')!;
  child.parent = claim.claimId;
  child.parentKind = 'claim';
  const nonParents: Record<string, string>[] = [{ 'x-shellpuppet-actor': 'dashboard' }, proof('s3'), proof('s4'),
    { ...claimProof, 'x-shellpuppet-inside-session': '1' }];
  for (const headers of nonParents) {
    expect((await call('reassign', 's2', headers, { parent: 's3' })).status).toBe(403);
  }
  const args = { parent: 's3', requestId: 'move', instanceId: daemon['instanceId'], expectedParentRevision: 1 };
  const result = await call('reassign', 's2', claimProof, args);
  expect(result.status).toBe(200);
  expect(await call('reassign', 's2', claimProof, args)).toEqual(result);
  expect((await call('reassign', 's2', claimProof, { ...args, expectedParentRevision: 2 })).status).toBe(409);
  expect((await call('reassign', 's2', proof('s3'), args)).status).toBe(409);
});

it('retains the selected revision after an audit fault and a competing move', async () => {
  const { daemon, box, call, proof, append } = fixture();
  const service = daemon['transfers'], actor = box.participant('s1');
  const observed = service.observe('s2', actor);
  expect(observed.body.parentRevision).toBe(1);
  append.mockImplementationOnce(() => { throw new Error('unavailable'); });
  const body = { instanceId: observed.body.instanceId, expectedParentRevision: observed.body.parentRevision, requestId: 'selection' };
  expect((await call('adopt', 's2', proof('s1'), body)).status).toBe(503);
  expect(service['receipts'].size).toBe(0);
  expect((await call('adopt', 's2', proof('s3'))).status).toBe(200);
  daemon['endMailboxParticipant']('s3');
  expect(service.observe('s2', actor).body.parentRevision).toBe(3);
  expect((await call('adopt', 's2', proof('s1'), body)).status).toBe(409);
  expect(daemon['manager'].get('s2')?.parent).toBeUndefined();
});

it('binds an eligible request id to its arguments across an audit outage', async () => {
  const { daemon, manager, call, proof, append, box } = fixture();
  const child = manager.get('s2')!;
  child.parent = 's1';
  child.parentKind = 'session';
  const args = { requestId: 'restore', instanceId: daemon['instanceId'], expectedParentRevision: 1, parent: 's3' };
  append.mockImplementation(() => { throw new Error('Audit unavailable.'); });
  expect((await call('reassign', child.id, proof('s1'), args)).status).toBe(503);
  expect((await call('reassign', child.id, proof('s1'), { ...args, parent: 's4' })).status).toBe(409);
  expect(append).toHaveBeenCalledTimes(1);
  expect(child).toMatchObject({ parent: 's1', parentRevision: 1 });
  expect(box.inbox('s3')).toEqual([]);
  expect(box.inbox('s4')).toEqual([]);

  append.mockReset();
  const recovered = await call('reassign', child.id, proof('s1'), args);
  expect(recovered.status).toBe(200);
  expect(await call('reassign', child.id, proof('s1'), args)).toEqual(recovered);
  expect(child).toMatchObject({ parent: 's3', parentRevision: 2 });
  expect(box.inbox('s3')).toHaveLength(1);
  expect(box.inbox('s4')).toEqual([]);
});

it('limits failed audits per actor and frees a binding on recovery or expiry', async () => {
  const { daemon, call, proof, advance, append } = fixture();
  const adopt = (actor: string, child: string, requestId: string) => call('adopt', child, proof(actor),
    { requestId, instanceId: daemon['instanceId'], expectedParentRevision: 1 });
  const fault = () => { throw new Error('Audit unavailable.'); };
  append.mockImplementation(fault);
  for (let i = 0; i < maxParentAuditFailuresPerActor; i++) {
    expect((await adopt('s1', 's2', 'failed-' + String(i))).status).toBe(503);
  }
  expect((await adopt('s1', 's2', 'new')).status).toBe(429);
  expect(append).toHaveBeenCalledTimes(maxParentAuditFailuresPerActor);
  append.mockReset();
  expect((await adopt('s3', 's4', 'other-actor')).status).toBe(200);
  expect((await adopt('s1', 's2', 'failed-0')).status).toBe(200);

  append.mockImplementationOnce(fault);
  expect((await adopt('s1', 's3', 'vacated-slot')).status).toBe(503);
  expect((await adopt('s1', 's3', 'after-expiry')).status).toBe(429);
  advance(parentRetryMs);
  expect((await adopt('s1', 's3', 'after-expiry')).status).toBe(200);
});

it('rejects retry fields in a POST query before dispatching either transfer', async () => {
  const { daemon, manager, call, proof } = fixture();
  const child = manager.get('s2')!;
  child.parent = 's3';
  child.parentKind = 'session';
  Object.defineProperty(manager.get('s3'), 'programEnded', { value: true });
  const change = vi.spyOn(daemon['transfers'], 'change').mockReturnValue({ status: 200, body: {} });
  for (const operation of ['adopt', 'reassign'] as const) {
    for (const field of ['requestId', 'instanceId', 'expectedParentRevision']) {
      expect((await call(operation, 's2', proof('s1'), {}, '?' + field + '=')).status).toBe(400);
    }
  }
  expect(change).not.toHaveBeenCalled();
  expect(child).toMatchObject({ parent: 's3', parentRevision: 1 });
});

it('requires a successful audit before either change and keeps the old authority on failure', async () => {
  const { daemon, call, proof, manager, box, append } = fixture();
  const child = manager.get('s2')!;
  const fault = () => { throw new Error('unavailable'); };
  append.mockImplementationOnce(fault);
  const failed = await call('adopt', child.id, proof('s1'));
  expect(failed.status).toBe(503);
  const { requestId, instanceId, expectedParentRevision } = failed.body;
  expect(typeof requestId).toBe('string');
  expect(instanceId).toBe(daemon['instanceId']);
  expect(expectedParentRevision).toBe(1);
  expect(child.parent).toBeUndefined();
  expect((await call('adopt', child.id, proof('s1'), { requestId, instanceId, expectedParentRevision })).status).toBe(200);
  append.mockImplementationOnce(() => { expect(child.parent).toBe('s1'); fault(); });
  const args = { parent: 's3', requestId: 'retry', instanceId: daemon['instanceId'], expectedParentRevision: 2 };
  expect((await call('reassign', child.id, proof('s1'), args)).status).toBe(503);
  expect(child).toMatchObject({ parent: 's1', parentKind: 'session', parentRevision: 2 });
  expect(box.inbox('s3')).toEqual([]);
  expect((await call('reassign', child.id, proof('s1'), args)).status).toBe(200);
  expect(box.inbox('s3')).toHaveLength(1);
});
