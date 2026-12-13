import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildNudgeBatch } from '../../src/core/mailbox.js';
import { createAuditor } from '../../src/daemon/audit.js';
import { api, makeTempHome, startTestDaemon, type TestDaemon } from './helpers.js';

async function sender(td: TestDaemon) {
  const claim = async (name: string) => {
    const response = await api(td.port, td.token, '/messages/claims', { body: { name } });
    expect(response.status).toBe(201);
    return {
      'x-shellpuppet-claim': String(response.body.claimId),
      'x-shellpuppet-claim-secret': String(response.body.secret),
    };
  };
  const headers = await claim('sender');
  await claim('reader');
  const post = (text: string) => api(td.port, td.token, '/messages', { headers, body: { to: 'reader', text } });
  const send = async (text: string) => {
    const response = await post(text);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return response.body.id;
  };
  return { send, post, outbox: () => api(td.port, td.token, '/messages/outbox', { headers }) };
}

it('continues the message sequence and keeps an earlier id out of the new outbox after restart', async () => {
  const options = { home: makeTempHome(), messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'reader'] }] } };
  let td = await startTestDaemon(options);
  try {
    const before = await sender(td);
    const earlier = [await before.send('first'), await before.send('second')];
    expect(earlier).toEqual(['m1', 'm2']);
    await td.daemon.stop();
    td = await startTestDaemon(options);
    const after = await sender(td);
    const later = [await after.send('third'), await after.send('fourth')];
    expect.soft(later).toEqual(['m3', 'm4']);
    const outbox = await after.outbox();
    expect(outbox.status).toBe(200);
    const entries = outbox.body.messages as { id: string }[];
    expect(entries.map(entry => entry.id)).toEqual(later);
    expect(entries.filter(entry => earlier.includes(entry.id))).toEqual([]);
    const concurrent = await Promise.all(['five', 'six', 'seven'].map(after.send));
    expect(concurrent.sort()).toEqual(['m5', 'm6', 'm7']);
  } finally { await td.stop(); }
}, 120_000);

it('refuses a send with repair instructions and resumes on the same daemon after repair', async () => {
  const home = makeTempHome();
  const backup = join(home, 'message-sequence.backup.json');
  mkdirSync(backup);
  writeFileSync(join(home, 'message-sequence.json'), '12');
  const td = await startTestDaemon({ home, messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'reader'] }] } });
  try {
    const peer = await sender(td);
    const refusal = await peer.post('before repair');
    expect(refusal.status).toBe(503);
    expect(refusal.body.error).toMatch(/message-sequence\.backup\.json.*restore/i);
    expect((await peer.outbox()).body.messages).toEqual([]);
    renameSync(backup, join(home, 'preserved-directory'));
    expect(await peer.send('after repair')).toBe('m13');
  } finally { await td.stop(); }
});

it('recovers the post-wrap position from the daemon audit after both copies are lost', async () => {
  const home = makeTempHome();
  writeFileSync(join(home, 'message-sequence.json'), '4');
  const options = { home, messageIdLimit: 5, audit: createAuditor(home),
    messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'reader'] }] } };
  let td = await startTestDaemon(options);
  try {
    const before = await sender(td);
    expect([await before.send('before wrap'), await before.send('after wrap')]).toEqual(['m5', 'm1']);
    await td.daemon.stop();
    unlinkSync(join(home, 'message-sequence.json'));
    unlinkSync(join(home, 'message-sequence.backup.json'));
    td = await startTestDaemon(options);
    expect(await (await sender(td)).send('after restart')).toBe('m2');
  } finally { await td.stop(); }
}, 120_000);

it('wraps around retained history and pending parent audits while reads and nudges keep send order', async () => {
  const td = await startTestDaemon({ messageIdLimit: 6, now: () => 1000, monotonicNow: () => 1000,
    messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'reader', 'temporary'] }] },
    audit: { captureContent: false, record() {}, recordRequired(_actor, action) {
      if (action === 'parent-notice') throw new Error('audit unavailable');
    } } });
  try {
    const box = td.daemon['mailbox'];
    const sender = box.claim('sender').claimId;
    const reader = box.claim('reader').claimId;
    let temporary = box.claim('temporary').claimId;
    const send = (to = 'reader') => box.send(sender, to, 'peer').id;
    expect(send('temporary')).toBe('m1');
    const audited = box.send(sender, 'temporary', 'notice', undefined, { recipient: temporary,
      notice: { phase: 'first', episode: 1, parentRevision: 1 },
      inserted: id => td.daemon['notices'].auditMessage(id, sender, { outcome: 'accepted' }) }).id;
    expect(audited).toBe('m2');
    box.inbox(temporary);
    box.end(temporary);
    await Promise.resolve();
    temporary = box.claim('temporary').claimId;
    expect(send('temporary')).toBe('m3');
    box.end(temporary);
    temporary = box.claim('temporary').claimId;
    expect(send('temporary')).toBe('m4');
    box.inbox(temporary);
    box.end(temporary);

    const notice = box.send(sender, 'reader', 'notice', undefined, { recipient: reader,
      notice: { phase: 'first', episode: 2, parentRevision: 1 } }).id;
    expect(notice).toBe('m5');
    expect([send(), send(), send()]).toEqual(['m6', 'm1', 'm4']);
    expect(() => send()).toThrow(/all message ids are held/i);
    const peers = ['m6', 'm1', 'm4'];
    expect(box.unreadAge(1000).map(entry => entry.id)).toEqual([notice, ...peers]);
    expect(box.outbox(sender).map(entry => entry.id)).toEqual(['m3', notice, ...peers]);
    const waiting = box.waitingNudges(reader, 'typed');
    expect(waiting[0]).not.toHaveProperty('order');
    expect(buildNudgeBatch(waiting).ids).toEqual(peers);
    expect(box.observeNudgeHold(reader, 'draft')).toEqual([notice, ...peers]);
    expect(box.markNudged(peers)).toEqual(peers);
    expect((await box.waitForMessage(reader))?.id).toBe('m6');
    expect(box.inbox(reader, { limit: 2 }).map(entry => entry.id)).toEqual(['m6', 'm1']);
    box.withdrawNotices('pause-ended', { episode: 2 });
    expect(box.inbox(reader).map(entry => entry.id)).toEqual(['m4']);
    expect(box.log().map(entry => [entry.id, entry.state])).toEqual([
      ['m3', 'not-delivered'], ['m5', 'withdrawn'], ['m6', 'read'], ['m1', 'read'], ['m4', 'read'],
    ]);
  } finally { await td.stop(); }
});

it('holds a peer id until a woken waiter has returned its message', async () => {
  const td = await startTestDaemon({ messageIdLimit: 1,
    messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'first', 'second'] }] } });
  try {
    const box = td.daemon['mailbox'];
    const sender = box.claim('sender').claimId;
    const first = box.claim('first').claimId;
    box.claim('second');
    const waiting = box.waitForMessage(first);
    expect(box.send(sender, 'first', 'before wrap').id).toBe('m1');
    box.inbox(first);
    box.end(first);
    expect(box.log()).toEqual([]);
    expect(() => box.send(sender, 'second', 'too soon')).toThrow(/all message ids are held/i);
    expect(await waiting).toMatchObject({ id: 'm1', text: 'before wrap' });
    expect(box.send(sender, 'second', 'after wrap').id).toBe('m1');
  } finally { await td.stop(); }
});
