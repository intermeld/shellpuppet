import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import type { Session } from '../../src/core/session.js';
import { NULL_LOGGER } from '../../src/core/types.js';
import type { Auditor } from '../../src/daemon/audit.js';
import { maxParentReceipts, parentRetryMs } from '../../src/daemon/parentPins.js';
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
  const call = async (op: 'adopt' | 'reassign', child: string, headers: Record<string, string>, body: Record<string, unknown> = {}) => {
    const path = '/sessions/' + child + '/' + op;
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', headers }) as IncomingMessage;
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await daemon['handleClientRequest'](req, res as unknown as ServerResponse, new URL(path, 'http://localhost'),
      path.slice(1).split('/'), 'client');
    return { status: res.writeHead.mock.calls[0]![0] as number, body: JSON.parse(String(res.end.mock.calls[0]![0])) as Record<string, unknown> };
  };
  return { daemon, box, manager, append, record, proof, claim, claimProof, call, advance: (ms: number) => { now += ms; } };
}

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

it('retains committed results at capacity and frees expired records for new selections', async () => {
  const { call, daemon, proof, box, append, advance } = fixture();
  const args = { requestId: 'committed' };
  const result = await call('adopt', 's2', proof('s1'), args);
  expect(result.status).toBe(200);
  const observe = (key: string) => daemon['transfers'].observe('s2', box.participant('s1'), key);
  for (let i = 1; i < maxParentReceipts; i++) expect(observe(String(i)).status).toBe(200);
  expect(observe('overflow').status).toBe(429);
  expect(await call('adopt', 's2', proof('s1'), args)).toEqual(result);
  advance(parentRetryMs);
  expect(observe('overflow').status).toBe(200);
  expect((await call('adopt', 's2', proof('s1'), args)).status).toBe(409);
  expect(append.mock.calls.map(args => args[1])).toEqual(['parent-adopted', 'parent-notice']);
  expect(box.inbox('s1')).toHaveLength(1);
});

it('requires the current session or claim, including on requests labelled as dashboard actions', async () => {
  const { call, proof, manager, claimProof, claim } = fixture();
  const child = manager.get('s2')!;
  child.parent = claim.claimId;
  child.parentKind = 'claim';
  const nonParents: Record<string, string>[] = [{ 'x-shellpuppet-actor': 'dashboard' }, proof('s3'), proof('s4'),
    { ...claimProof, 'x-shellpuppet-inside-session': '1' }];
  for (const headers of nonParents) {
    expect((await call('reassign', 's2', headers, { parent: 's3' })).status).toBe(403);
  }
  const args = { parent: 's3', requestId: 'move', expectedParentRevision: 1 };
  const result = await call('reassign', 's2', claimProof, args);
  expect(result.status).toBe(200);
  expect(await call('reassign', 's2', claimProof, args)).toEqual(result);
  expect((await call('reassign', 's2', claimProof, { ...args, expectedParentRevision: 2 })).status).toBe(409);
  expect((await call('reassign', 's2', proof('s3'), args)).status).toBe(409);
});

it('retains the selected revision after an audit fault and a competing move', async () => {
  const { daemon, box, call, proof, append } = fixture();
  const service = daemon['transfers'], actor = box.participant('s1');
  const observed = service.observe('s2', actor, 'selection');
  expect(observed.body.parentRevision).toBe(1);
  append.mockImplementationOnce(() => { throw new Error('unavailable'); });
  const body = { instanceId: observed.body.instanceId, expectedParentRevision: observed.body.parentRevision, requestId: 'selection' };
  expect((await call('adopt', 's2', proof('s1'), body)).status).toBe(503);
  expect((await call('adopt', 's2', proof('s3'))).status).toBe(200);
  daemon['endMailboxParticipant']('s3');
  expect(service.observe('s2', actor, 'selection')).toEqual(observed);
  expect((await call('adopt', 's2', proof('s1'), body)).status).toBe(409);
  expect(daemon['manager'].get('s2')?.parent).toBeUndefined();
});

it('requires a successful audit before either change and keeps the old authority on failure', async () => {
  const { call, proof, manager, box, append } = fixture();
  const child = manager.get('s2')!;
  const fault = () => { throw new Error('unavailable'); };
  append.mockImplementationOnce(fault);
  expect((await call('adopt', child.id, proof('s1'))).status).toBe(503);
  expect(child.parent).toBeUndefined();
  expect((await call('adopt', child.id, proof('s1'))).status).toBe(200);
  append.mockImplementationOnce(() => { expect(child.parent).toBe('s1'); fault(); });
  const args = { parent: 's3', requestId: 'retry' };
  expect((await call('reassign', child.id, proof('s1'), args)).status).toBe(503);
  expect(child).toMatchObject({ parent: 's1', parentKind: 'session', parentRevision: 2 });
  expect(box.inbox('s3')).toEqual([]);
  expect((await call('reassign', child.id, proof('s1'), args)).status).toBe(200);
  expect(box.inbox('s3')).toHaveLength(1);
});
