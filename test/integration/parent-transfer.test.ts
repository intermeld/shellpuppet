import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MAX_INBOX_MESSAGES } from '../../src/core/mailbox.js';
import { createAuditor } from '../../src/daemon/audit.js';
import { api, eventually, makeTempHome, startTestDaemon, type TestDaemon } from './helpers.js';

const home = makeTempHome(), finished = join(home, 'finished');
let td: TestDaemon, now = Date.now();
const program = "setInterval(()=>{if(process.argv.slice(1).some(file=>require('fs').existsSync(file)))process.exit(0)},100)";
const start = async (headers?: Record<string, string>, prompt = false, stop = finished) => {
  const code = (prompt ? "console.log('Continue with this item? [y/n]');" : '') + program;
  const result = await api(td.port, td.token, '/sessions', { headers, body: {
    command: process.execPath, args: ['-e', code, finished, stop], cwd: home, shell: false, openViewer: false,
  } });
  expect(result.status).toBe(200);
  return String(result.body.id);
};
const headers = (id: string) => ({ 'x-shellpuppet-session': id,
  'x-shellpuppet-session-token': td.daemon['manager']['identities'].get(id)!.token });
const post = (id: string, op: string, proof: Record<string, string>, args: Record<string, unknown>) =>
  api(td.port, td.token, '/sessions/' + id + '/' + op, { headers: proof, body: { instanceId: td.daemon['instanceId'], ...args } });
const move = (id: string, op: string, actor: string, args: Record<string, unknown>) => post(id, op, headers(actor), args);
const mail = (id: string) => td.daemon['mailbox'].inbox(id, { markRead: true });
async function handover(recipient: string, child: string, parentRevision: number) {
  await eventually(() => {
    // A pending screen observation defers delivery beyond the edge commit.
    // Advance the daemon's test clock so the notice can become due again.
    now += 100;
    td.daemon['notices'].tick();
    return td.daemon['mailbox'].inbox(recipient, { markRead: false }).some(entry =>
      entry.from.id === child && entry.notice?.phase === 'handover' && entry.notice.parentRevision === parentRevision);
  }, 15_000, 100, `handover from ${child} to ${recipient} at revision ${parentRevision}`);
  return mail(recipient);
}
const auditFor = (id: string) => readFileSync(join(home, 'audit.log'), 'utf8').trim().split('\n')
  .map(line => JSON.parse(line) as { session: string; action: string; meta?: Record<string, unknown> }).filter(row => row.session === id);
const edges = (id: string) => auditFor(id).filter(row => ['parent-adopted', 'parent-reassigned', 'parent-ended'].includes(row.action));
const edge = async (id: string) => ((await api(td.port, td.token, '/sessions')).body.sessions as { id: string }[]).find(row => row.id === id);

beforeAll(async () => {
  td = await startTestDaemon({ home, audit: createAuditor(home), now: () => now, monotonicNow: () => now,
    promptScanIntervalMs: 300000, messaging: { enabled: true, allow: ['parent-child'], claimIdleMinutes: 1 } });
}, 60000);
afterAll(async () => {
  writeFileSync(finished, '');
  if (td) {
    try { await eventually(() => td.daemon.liveSessions === 0, 30000); } finally { await td.stop(); }
  }
}, 90000);

it('adopts and moves a waiting session with one feed update and one handover per revision', async () => {
  const first = await start(), child = await start(undefined, true), next = await start();
  const instanceId = td.daemon['instanceId'];
  const changes: unknown[] = [];
  const off = td.daemon.subscribeDashboardFeed(frame => {
    if ((frame.type === 'session-parent' || (frame.type === 'session-updated' && frame.changed.includes('parent'))) &&
        frame.session.id === child) changes.push(frame);
  });
  try {
    await eventually(() => td.daemon['manager'].get(child)!.getScreen().includes('[y/n]'), 30000);
    await td.daemon['scanForPromptStalls']();
    now += 60000;
    const adopt = await move(child, 'adopt', first, { expectedParentRevision: 1, requestId: 'take' });
    const denied = await move(child, 'reassign', next, { parent: next });
    expect.soft(adopt.status).toBe(200);
    expect(denied.status).toBe(403);
    expect(adopt.body).toMatchObject({ session: child, parent: first, parentRevision: 2, instanceId });
    const adoptionMail = await handover(first, child, 2);
    const reminderDue = now + 15 * 60_000;
    expect(adoptionMail).toMatchObject([{ notice: { phase: 'handover', kind: 'prompt' } }]);
    expect(adoptionMail[0]?.text).toContain('waiting 1 min');
    expect((await move(first, 'adopt', child, {})).status).toBe(409);
    expect((await move(child, 'reassign', child, { parent: next })).status).toBe(403);
    expect((await move(child, 'reassign', first, { parent: next, expectedParentRevision: 1 })).status).toBe(409);
    const args = { parent: next, expectedParentRevision: 2, requestId: 'move' };
    now += 60000;
    const reassigned = await move(child, 'reassign', first, args);
    expect(reassigned.status).toBe(200);
    expect((await move(child, 'reassign', first, args))).toEqual(reassigned);
    expect((await move(child, 'reassign', first, { ...args, parent: first })).status).toBe(409);
    const row = { id: child, parent: next, parentStatus: 'parented', parentKind: 'session', parentRevision: 3 };
    expect(changes).toEqual([
      { type: 'session-parent', at: expect.any(String) as string, session: { ...row, parent: first, parentRevision: 2 } },
      { type: 'session-parent', at: expect.any(String) as string, session: row },
    ]);
    expect((await api(td.port, td.token, '/sessions')).body.sessions).toContainEqual(expect.objectContaining(row));
    const transferMail = await handover(next, child, 3);
    expect(transferMail).toMatchObject([{ notice: { phase: 'handover', kind: 'prompt' } }]);
    expect(transferMail[0]?.text).toContain('waiting 2 min');
    expect(transferMail[0]?.notice).not.toHaveProperty('requestId');
    expect(auditFor(child)).toContainEqual(expect.objectContaining({ action: 'parent-notice',
      meta: expect.objectContaining({ requestId: 'move', messageId: transferMail[0]?.id, outcome: 'accepted' }) as unknown }));
    now = reminderDue;
    td.daemon['notices'].tick();
    expect(mail(next)).toMatchObject([{ notice: { phase: 'reminder' } }]);
    expect(mail(first)).toEqual([]);
    const send = (actor: string) => api(td.port, td.token, '/messages', { headers: headers(actor), body: { to: child, text: 'Checking in' } });
    expect((await send(first)).status).toBe(403);
    expect((await send(next)).status).toBeLessThan(300);
    expect(edges(child)).toMatchObject([
      { session: child, meta: { actorId: first, former: null, parent: first, beforeRevision: 1, afterRevision: 2, requestId: 'take' } },
      { session: child, meta: { actorId: first, former: first, parent: next, beforeRevision: 2, afterRevision: 3, requestId: 'move' } },
    ]);
  } finally { off(); }
}, 120000);

it('keeps the edge and revision when either transfer POST carries retry fields in its URL', async () => {
  const actor = await start(), root = await start(), child = await start(headers(actor));
  const fields = ['requestId', 'instanceId', 'expectedParentRevision', 'instance', 'revision',
    'parentRevision', 'beforeRevision', 'request-id', 'expected-parent-revision'];
  for (const operation of ['adopt', 'reassign'] as const) {
    const id = operation === 'adopt' ? root : child;
    const route = '/sessions/' + id + '/' + operation;
    const body = operation === 'adopt' ? {} : { parent: root };
    for (const field of fields) {
      const reply = await api(td.port, td.token, route + '?' + field + '=1', { headers: headers(actor), body });
      expect(reply.status).toBe(400);
    }
    const explicit = { ...body, requestId: 'body-id', instanceId: td.daemon['instanceId'], expectedParentRevision: 1 };
    expect((await api(td.port, td.token, route + '?requestId=', { headers: headers(actor), body: explicit })).status).toBe(400);
    expect(await edge(id)).toMatchObject(operation === 'adopt'
      ? { parentStatus: 'unparented', parentRevision: 1 } : { parent: actor, parentRevision: 1 });
    expect(edges(id)).toEqual([]);
  }
  expect(mail(actor)).toEqual([]);
  expect(mail(root)).toEqual([]);
}, 90000);

it.each(['released', 'lapsed', 'replaced'])('refuses the proof of a %s parent claim', async state => {
  const name = 'parent-' + state;
  const claim = await api(td.port, td.token, '/messages/claims', { body: { name } });
  expect(claim.status).toBe(201);
  const proof = { 'x-shellpuppet-claim': String(claim.body.claimId), 'x-shellpuppet-claim-secret': String(claim.body.secret) };
  const child = await start(proof), target = await start();
  expect(await edge(child)).toMatchObject({ parent: claim.body.claimId, parentRevision: 1 });
  if (state === 'released') {
    expect((await api(td.port, td.token, '/messages/claims/' + proof['x-shellpuppet-claim'], { headers: proof, method: 'DELETE' })).status).toBe(200);
  } else if (state === 'replaced') {
    expect((await api(td.port, td.token, '/messages/claims', { body: { name, replace: true } })).status).toBe(201);
  } else now += 60_001;
  expect((await post(child, 'reassign', proof, { parent: target, expectedParentRevision: 1, requestId: state })).status).toBe(403);
  expect(await edge(child)).toMatchObject({ parentStatus: 'unparented', parentRevision: 2 });
  expect(edges(child)).toMatchObject([{ action: 'parent-ended', meta: { former: claim.body.claimId, afterRevision: 2 } }]);
  expect(auditFor(child).filter(row => row.action === 'parent-notice')).toEqual([]);
  expect(mail(target)).toEqual([]);
}, 90000);

it('commits only the adoption when a reassignment races it at the same revision', async () => {
  const actor = await start(), child = await start(), target = await start();
  const [adopt, reassign] = await Promise.all([
    move(child, 'adopt', actor, { expectedParentRevision: 1, requestId: 'race-adopt' }),
    move(child, 'reassign', actor, { parent: target, expectedParentRevision: 1, requestId: 'race-reassign' }),
  ]);
  expect(adopt.status).toBe(200);
  expect([403, 409]).toContain(reassign.status);
  expect(await edge(child)).toMatchObject({ parent: actor, parentRevision: 2 });
  expect(edges(child)).toMatchObject([{ action: 'parent-adopted', meta: { requestId: 'race-adopt', afterRevision: 2 } }]);
  expect(await handover(actor, child, 2)).toMatchObject([{ from: { id: child }, notice: { phase: 'handover', parentRevision: 2 } }]);
  expect(mail(target)).toEqual([]);
}, 90000);

it('rejects a replay from an ended parent and reserves its committed id against reuse', async () => {
  const marker = join(home, 'end-original');
  const original = await start(undefined, false, marker), target = await start(), other = await start(), child = await start(headers(original));
  const proof = headers(original), args = { parent: target, requestId: 'once', expectedParentRevision: 1 };
  expect((await post(child, 'reassign', proof, args)).status).toBe(200);
  writeFileSync(marker, '');
  await eventually(() => td.daemon['manager'].get(original)?.exited === true, 30000);
  expect((await post(child, 'reassign', proof, args)).status).toBe(403);
  expect((await move(child, 'reassign', target, { ...args, parent: other, expectedParentRevision: 2 })).status).toBe(409);
  expect(await edge(child)).toMatchObject({ parent: target, parentRevision: 2 });
  expect(edges(child)).toMatchObject([{ action: 'parent-reassigned', meta: { requestId: 'once', afterRevision: 2 } }]);
  expect(await handover(target, child, 2)).toMatchObject([{ from: { id: child }, notice: { phase: 'handover', parentRevision: 2 } }]);
  expect(mail(other)).toEqual([]);
}, 90000);

it('settles a parent exit while the selected transfer is still being read', async () => {
  const marker = join(home, 'end-selected');
  const original = await start(undefined, false, marker), child = await start(headers(original)), target = await start();
  expect((await post(child, 'reassign', {}, { parent: target, expectedParentRevision: 1, requestId: 'bearer-only' })).status).toBe(403);
  expect(await edge(child)).toMatchObject({ parent: original, parentRevision: 1 });
  expect(edges(child)).toEqual([]);
  expect(mail(target)).toEqual([]);
  const proof = headers(original), requestId = 'pending';
  const selectionPath = '/sessions/' + child + '/parent-observation';
  expect((await api(td.port, td.token, selectionPath + '?requestId=' + requestId, { headers: proof })).status).toBe(400);
  const observation = await api(td.port, td.token, selectionPath, { headers: proof });
  expect(observation.status).toBe(200);
  expect(observation.body.parentRevision).toBe(1);
  const args = { parent: target, expectedParentRevision: observation.body.parentRevision, requestId, instanceId: observation.body.instanceId };
  const route = '/sessions/' + child + '/reassign';
  const reading = new Promise<void>(resolve => {
    td.daemon['server'].prependOnceListener('request', req => req.once('data', () => resolve()));
  });
  const pending = request({ host: '127.0.0.1', port: td.port, path: route, method: 'POST',
    headers: { ...proof, authorization: 'Bearer ' + td.token, 'content-type': 'application/json' } });
  const status = new Promise<number | undefined>((resolve, reject) => {
    pending.once('response', res => { res.resume(); resolve(res.statusCode); });
    pending.once('error', reject);
  });
  try {
    pending.write('{');
    await reading;
    writeFileSync(marker, '');
    await eventually(() => td.daemon['manager'].get(original)?.exited === true, 30000);
    pending.end(JSON.stringify(args).slice(1));
    expect(await status).toBe(403);
  } finally { pending.destroy(); }
  expect(await edge(child)).toMatchObject({ parentStatus: 'unparented', parentRevision: 2 });
  expect(edges(child)).toMatchObject([{ action: 'parent-ended', meta: { former: original, afterRevision: 2 } }]);
  expect(auditFor(child).filter(row => row.action === 'parent-notice')).toEqual([]);
  expect(mail(target)).toEqual([]);
}, 90000);

it('cancels a pending handover when the new parent exits before inbox capacity returns', async () => {
  const marker = join(home, 'end-full');
  const destination = await start(undefined, false, marker), original = await start();
  const filler = await start(headers(destination)), child = await start(headers(original));
  const box = td.daemon['mailbox'], name = box.participant(destination)!.name;
  for (let i = 0; i < MAX_INBOX_MESSAGES; i++) box.send(filler, name, 'held');
  const args = { parent: destination, expectedParentRevision: 1, requestId: 'held-handover' };
  expect((await move(child, 'reassign', original, args)).status).toBe(200);
  expect(await edge(child)).toMatchObject({ parent: destination, parentRevision: 2 });
  const dispositions = () => auditFor(child).filter(row => row.action === 'parent-notice');
  await eventually(() => {
    now += 50;
    td.daemon['notices'].tick();
    return dispositions().some(row => row.meta?.reason === 'mailbox-full');
  });
  writeFileSync(marker, '');
  await eventually(() => td.daemon['manager'].get(destination)?.exited === true, 30000);
  td.daemon['notices'].spaceAvailable();
  expect(await edge(child)).toMatchObject({ parentStatus: 'unparented', parentRevision: 3 });
  expect(edges(child)).toMatchObject([
    { action: 'parent-reassigned', meta: { afterRevision: 2 } }, { action: 'parent-ended', meta: { former: destination, afterRevision: 3 } },
  ]);
  expect(dispositions().at(-1)?.meta).toMatchObject({ reason: 'no-live-parent', requestId: 'held-handover' });
  expect(dispositions().some(row => row.meta?.outcome === 'accepted')).toBe(false);
  expect(box.log({ participantId: child }).filter(entry => entry.notice)).toEqual([]);
  expect(mail(original)).toEqual([]);
}, 90000);
