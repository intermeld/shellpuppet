import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, truncateSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildNudgeBatch } from '../../src/core/mailbox.js';
import { NULL_LOGGER } from '../../src/core/types.js';
import { createAuditor } from '../../src/daemon/audit.js';
import { AuditScan } from '../../src/daemon/auditScan.js';
import { MessageIds } from '../../src/daemon/messageIds.js';
import { HomeIdentityError, HomeOwnershipError } from '../../src/daemon/paths.js';
import * as audit from '../../src/daemon/sessionAudit.js';
import { api, eventually, makeTempHome, readyMailbox, startTestDaemon, type TestDaemon } from './helpers.js';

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
  const warn = vi.fn();
  const td = await startTestDaemon({ home, logger: { ...NULL_LOGGER, warn },
    messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'reader'] }] } });
  try {
    const peer = await sender(td);
    expect(warn).toHaveBeenCalledWith('Message id recovery pending.',
      { error: expect.stringMatching(/message-sequence\.backup\.json.*restore/i) as unknown });
    const refusal = await peer.post('before repair');
    expect(refusal.status).toBe(503);
    expect(refusal.body.error).toMatch(/message-sequence\.backup\.json.*restore/i);
    expect((await peer.outbox()).body.messages).toEqual([]);
    renameSync(backup, join(home, 'preserved-directory'));
    expect(await peer.send('after repair')).toBe('m13');
  } finally { await td.stop(); }
});

it.each([
  { refusal: 'home verification', status: 500, error: 'Cannot verify owner-only permissions.' },
  { refusal: 'ownership', status: 409, error: 'This daemon no longer owns the discovery record.' },
])('keeps HTTP $status during recovery and reservation after $refusal fails', async ({ refusal, status, error }) => {
  const home = makeTempHome();
  const primary = join(home, 'message-sequence.json');
  mkdirSync(primary);
  const warn = vi.fn(), logError = vi.fn();
  const td = await startTestDaemon({ home, logger: { ...NULL_LOGGER, warn, error: logError },
    messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'reader'] }] } });
  try {
    const peer = await sender(td);
    const refusedSend = async () => {
      warn.mockClear();
      const check = refusal === 'ownership' ? vi.spyOn(td.daemon['homeOwner']!, 'held').mockReturnValue(false) :
        vi.spyOn(td.daemon['configPermissions']!, 'verifiedHome').mockImplementation(() => { throw new HomeIdentityError(error); });
      try {
        expect.soft(await peer.post('refused')).toEqual({ status, body: { error } });
        expect.soft(warn).not.toHaveBeenCalled();
        expect.soft(logError).not.toHaveBeenCalled();
      } finally { check.mockRestore(); }
    };
    await refusedSend();
    expect((await peer.outbox()).body.messages).toEqual([]);
    renameSync(primary, join(home, 'preserved-directory'));
    expect(await peer.send('after recovery')).toBe('m1');
    await refusedSend();
    for (const name of [primary, join(home, 'message-sequence.backup.json')]) expect(readFileSync(name, 'utf8')).toBe('1');
    expect((await peer.outbox()).body.messages).toHaveLength(1);
    expect(await peer.send('after reservation refusal')).toBe('m2');
  } finally { await td.stop(); }
}, 120_000);

it('finishes start-up before message id recovery and private file preparation', async () => {
  const recover = vi.spyOn(MessageIds.prototype, 'recover');
  const prepare = vi.spyOn(MessageIds.prototype, 'prepare');
  const started = vi.fn();
  const td = await startTestDaemon({ logger: { ...NULL_LOGGER, info(message) {
    if (message === 'daemon started') started();
  } } });
  try {
    await eventually(() => prepare.mock.calls.length > 0);
    expect(started).toHaveBeenCalledBefore(recover);
    expect(recover).toHaveBeenCalledBefore(prepare);
  } finally { recover.mockRestore(); prepare.mockRestore(); await td.stop(); }
});

it.each([false, true])('distinguishes old launcher claims from this run during message id recovery (prior claims: %s)', async prior => {
  const home = makeTempHome();
  const claims = join(home, 'launcher-claims.json');
  const warn = vi.fn();
  if (prior) writeFileSync(claims, '[]');
  const td = await startTestDaemon({ home, logger: { ...NULL_LOGGER, warn } });
  try {
    // The daemon has started, but its scheduled recovery has not run yet.
    if (!prior) writeFileSync(claims, '[]');
    await readyMailbox(td);
    if (prior) expect(warn).toHaveBeenCalledWith(expect.stringMatching(
      /message-sequence\.json.*message-sequence\.backup\.json.*recovered message number 0/i));
    else expect(warn).not.toHaveBeenCalled();
  } finally { await td.stop(); }
});

it('bounds an early send and finishes audited requests while recovery is waiting', async () => {
  const home = makeTempHome();
  const log = join(home, 'audit.log');
  const auditor = createAuditor(home);
  writeFileSync(log, '{"action":"msg-send","meta":{"messageId":"m73"}}\n');
  const gate = scanGate();
  const scan = audit.scanIdAudit;
  const scans = vi.spyOn(audit, 'scanIdAudit').mockImplementation(async (...args) => {
    if (args[1] !== 'session') await gate.hold();
    return scan(...args);
  });
  const td = await startTestDaemon({ home, audit: auditor,
    messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'reader'] }] } });
  try {
    await gate.entered;
    const peer = await sender(td);
    auditor.record('viewer', 'input', 's1', { chars: 1 }, undefined, 'viewer');
    expect(readFileSync(log, 'utf8')).toContain('"action":"input","credential":"viewer"');
    const replacement = await api(td.port, td.token, '/messages/claims', { body: { name: 'reader', replace: true } });
    expect(replacement.status).toBe(201);
    expect(readFileSync(log, 'utf8')).toContain('"action":"msg-replace"');
    const parent = await api(td.port, td.token, '/sessions/s99/adopt', {
      headers: { 'x-shellpuppet-expected-instance': 'stale' }, body: {},
    });
    expect(parent).toEqual({ status: 409, body: { error: 'The daemon instance has changed.' } });
    expect(await peer.post('too soon')).toEqual({
      status: 503, body: { error: 'Message id recovery is pending. Retry the send.' },
    });
    expect(existsSync(join(home, 'message-sequence.json'))).toBe(false);
    expect(existsSync(join(home, 'message-sequence.backup.json'))).toBe(false);
    gate.release();
    expect(await peer.send('retry')).toBe('m74');
    expect((await peer.outbox()).body.messages).toHaveLength(1);
  } finally { gate.release(); scans.mockRestore(); await td.stop(); }
});

function scanGate() {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, hold() { enter(); return wait; } };
}

it('keeps completed claim audit rows after ownership is lost mid-scan', async () => {
  const home = makeTempHome();
  const log = join(home, 'audit.log');
  writeFileSync(log, '{"action":"msg-send","meta":{"messageId":"m73"}}\n');
  const gate = scanGate();
  const scan = audit.scanIdAudit;
  const scans = vi.spyOn(audit, 'scanIdAudit').mockImplementation(async (...args) => {
    if (args[1] !== 'session') await gate.hold();
    return scan(...args);
  });
  const td = await startTestDaemon({ home, audit: createAuditor(home),
    messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'reader'] }] } });
  try {
    await gate.entered;
    await sender(td);
    const recovery = td.daemon['messageIds']!.recover();
    const owner = vi.spyOn(td.daemon['homeOwner']!, 'held').mockReturnValue(false);
    try {
      gate.release();
      await expect(recovery).rejects.toBeInstanceOf(HomeOwnershipError);
      expect(readFileSync(log, 'utf8').match(/"action":"msg-claim"/g) ?? []).toHaveLength(2);
      expect(existsSync(join(home, 'message-sequence.json'))).toBe(false);
      expect(existsSync(join(home, 'message-sequence.backup.json'))).toBe(false);
    } finally { owner.mockRestore(); }
  } finally { gate.release(); scans.mockRestore(); await td.stop(); }
}, 120_000);

it.each(['audit.log.1', 'audit.log'])('keeps a stopped daemon from publishing after its successor takes over while scanning %s', async name => {
  const home = makeTempHome();
  const options = { home, messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'reader'] }] } };
  const copies = ['message-sequence.json', 'message-sequence.backup.json'].map(name => join(home, name));
  const file = join(home, name);
  writeFileSync(file, '{"action":"msg-send","meta":{"messageId":"m73"}}\n');
  const first = scanGate(), second = scanGate();
  const gates = [first, second];
  const scan = audit.scanIdAudit;
  const scans = vi.spyOn(audit, 'scanIdAudit').mockImplementation(async (...args) => {
    // Hold the first message audit scan of each daemon.
    if (args[1] !== 'session') await gates.shift()?.hold();
    return scan(...args);
  });
  const unhandled = vi.fn(), published = vi.fn(), warn = vi.fn();
  process.on('unhandledRejection', unhandled);
  const starting = startTestDaemon({ ...options, audit: createAuditor(home), logger: { ...NULL_LOGGER, warn } });
  let successor: TestDaemon | undefined;
  try {
    // An awaited scan would otherwise deadlock start-up behind our own gate.
    expect(await Promise.race([starting.then(() => 'started'), first.entered.then(() => 'scanning')])).toBe('started');
    const original = await starting;
    await first.entered;
    const peer = await sender(original);
    original.daemon['mailbox'].on('message', published);
    const recovery = vi.spyOn(original.daemon['messageIds']!, 'recover');
    // Shutdown can close the HTTP socket while the handler still awaits recovery.
    const pending = peer.post('old owner').then(reply => reply.status, () => 'disconnected');
    await eventually(() => recovery.mock.calls.length === 1);
    expect(recovery.mock.settledResults[0]?.type).toBe('incomplete');
    await original.daemon.stop({ restart: true });
    expect(original.daemon['homeOwner']).toBeUndefined();
    expect(copies.map(file => existsSync(file))).toEqual([false, false]);
    if (name === 'audit.log') expect(readFileSync(file, 'utf8').match(/"action":"msg-claim"/g)).toHaveLength(2);

    successor = await startTestDaemon(options);
    await second.entered;
    // Keep the successor from repairing either copy until the old scan has settled.
    first.release();
    await eventually(() => recovery.mock.settledResults[0]?.type !== 'incomplete');
    expect(recovery.mock.settledResults[0]).toMatchObject({ type: 'rejected', value: expect.any(HomeOwnershipError) as unknown });
    expect([503, 'disconnected']).toContain(await pending);
    expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/recovered message number/i));
    expect(copies.map(file => existsSync(file))).toEqual([false, false]);

    second.release();
    const next = await sender(successor);
    expect([await next.send('first'), await next.send('second')]).toEqual(['m74', 'm75']);
    expect((await next.outbox()).body.messages).toMatchObject([{ id: 'm74' }, { id: 'm75' }]);
    expect(copies.map(file => readFileSync(file, 'utf8'))).toEqual(['75', '75']);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(published).not.toHaveBeenCalled();
    expect(original.daemon['mailbox'].log()).toEqual([]);
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    first.release();
    second.release();
    scans.mockRestore();
    process.off('unhandledRejection', unhandled);
    await (successor ?? await starting).stop();
  }
}, 120_000);

it('keeps a background home verification failure distinct on the first send', async () => {
  const identity = new HomeIdentityError('Cannot verify owner-only permissions.');
  const recover = vi.spyOn(MessageIds.prototype, 'recover').mockRejectedValue(identity);
  const td = await startTestDaemon({ messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'reader'] }] } });
  try {
    const peer = await sender(td);
    expect(await peer.post('refused')).toEqual({ status: 500, body: { error: identity.message } });
    expect((await peer.outbox()).body.messages).toEqual([]);
    recover.mockRestore();
    expect(await peer.send('after repair')).toBe('m1');
  } finally { recover.mockRestore(); await td.stop(); }
});

it.each([false, true])('recovers the post-wrap position from the daemon audit after both copies are lost (external append: %s)', async external => {
  const home = makeTempHome();
  const copies = ['message-sequence.json', 'message-sequence.backup.json'].map(name => join(home, name));
  writeFileSync(copies[0]!, '4');
  const log = join(home, 'audit.log');
  const options = { home, messageIdLimit: 5, audit: createAuditor(home),
    messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'reader'] }] } };
  let td = await startTestDaemon(options);
  const gate = scanGate();
  const scan = audit.scanIdAudit;
  const scans = vi.spyOn(audit, 'scanIdAudit').mockImplementation(async (...args) => {
    const result = await scan(...args);
    if (args[1] !== 'session') await gate.hold();
    return result;
  });
  try {
    const before = await sender(td);
    expect([await before.send('before wrap'), await before.send('after wrap')]).toEqual(['m5', 'm1']);
    await td.daemon.stop();
    for (const copy of copies) unlinkSync(copy);
    td = await startTestDaemon(options);
    await gate.entered;
    const beforeClaims = readFileSync(log, 'utf8').length;
    const peer = await sender(td);
    expect(readFileSync(log, 'utf8').slice(beforeClaims).match(/"action":"msg-claim"/g)).toHaveLength(2);
    const recovery = vi.spyOn(td.daemon['messageIds']!, 'recover');
    const pending = peer.post('after restart');
    await eventually(() => recovery.mock.calls.length > 0);
    if (external) appendFileSync(log, '{"action":"msg-send","meta":{"messageId":"m3"}}\n');
    gate.release();
    const response = await pending;
    if (external) {
      expect(response).toEqual({ status: 503, body: {
        error: 'audit.log changed during recovery. Finish writing the audit history and retry.',
      } });
      expect(copies.map(copy => existsSync(copy))).toEqual([false, false]);
      expect(await peer.send('retry after external append')).toBe('m4');
    } else {
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      expect(response.body.id).toBe('m2');
    }
    expect(copies.map(copy => JSON.parse(readFileSync(copy, 'utf8')) as unknown)).toEqual(
      copies.map(() => ({ cycle: '1', value: external ? 4 : 2 })),
    );
    const newRows = readFileSync(log, 'utf8').slice(beforeClaims).trim().split('\n')
      .map(line => JSON.parse(line) as { action: string });
    expect(newRows.map(row => row.action)).toEqual(['msg-claim', 'msg-claim', ...(external ? ['msg-send'] : []), 'msg-send']);
    expect((await peer.outbox()).body.messages).toMatchObject([{ id: external ? 'm4' : 'm2' }]);
  } finally { gate.release(); scans.mockRestore(); await td.stop(); }
}, 120_000);

it.each(['interleaving', 'truncation', 'replacement', 'same-length rewrite during an own append'])(
  'refuses external %s while recovering from the active log', async change => {
    const home = makeTempHome();
    const log = join(home, 'audit.log');
    const history = '{"action":"msg-send","meta":{"messageId":"m73"}}\n';
    writeFileSync(log, history);
    const gate = scanGate();
    const scan = audit.scanIdAudit;
    const scans = vi.spyOn(audit, 'scanIdAudit').mockImplementation(async (...args) => {
      const result = await scan(...args);
      if (args[1] !== 'session') await gate.hold();
      return result;
    });
    const td = await startTestDaemon({ home, audit: createAuditor(home),
      messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'reader'] }] } });
    const appends = vi.spyOn(AuditScan.prototype, 'afterAppend');
    try {
      await gate.entered;
      if (change === 'same-length rewrite during an own append') {
        appends.mockImplementationOnce(function (this: AuditScan, row) {
          // Put the rewrite inside the same metadata interval as the daemon's append.
          const fd = openSync(log, 'r+');
          try { writeSync(fd, '11', history.indexOf('73'), 'utf8'); } finally { closeSync(fd); }
          appends.mockRestore();
          this.afterAppend(row);
        });
      }
      const peer = await sender(td);
      const recovery = vi.spyOn(td.daemon['messageIds']!, 'recover');
      const pending = peer.post('never published');
      await eventually(() => recovery.mock.calls.length > 0);
      if (change === 'interleaving') {
        appendFileSync(log, history);
        await peer.outbox();
      } else if (change === 'truncation') {
        truncateSync(log, 0);
      } else if (change === 'replacement') {
        const prior = join(home, 'displaced-log');
        renameSync(log, prior);
        writeFileSync(log, readFileSync(prior));
      }
      gate.release();
      expect(await pending).toEqual({
        status: 503, body: { error: 'audit.log changed during recovery. Finish writing the audit history and retry.' },
      });
      expect(existsSync(join(home, 'message-sequence.json'))).toBe(false);
      expect(existsSync(join(home, 'message-sequence.backup.json'))).toBe(false);
      expect((await peer.outbox()).body.messages).toEqual([]);
    } finally { gate.release(); scans.mockRestore(); appends.mockRestore(); await td.stop(); }
  }, 120_000,
);

it('wraps around retained history and pending parent audits while reads and nudges keep send order', async () => {
  const td = await startTestDaemon({ messageIdLimit: 6, now: () => 1000, monotonicNow: () => 1000,
    messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'reader', 'temporary'] }] },
    audit: { captureContent: false, record() {}, recordRequired(_actor, action) {
      if (action === 'parent-notice') throw new Error('audit unavailable');
    } } });
  try {
    const box = await readyMailbox(td);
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

it('reports a conflict when every message id is held', async () => {
  const td = await startTestDaemon({ messageIdLimit: 1,
    messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'reader'] }] } });
  try {
    const peer = await sender(td);
    expect(await peer.send('first')).toBe('m1');
    const response = await peer.post('still held');
    expect(response.status).toBe(409);
    expect(response.body.error).toMatch(/all message ids are held/i);
    expect((await peer.outbox()).body.messages).toHaveLength(1);
  } finally { await td.stop(); }
});

it('reserves a held-mail notice in both copies before publication and skips it while unread or withdrawn', async () => {
  const home = makeTempHome();
  writeFileSync(join(home, 'message-sequence.json'), '1');
  let now = 1000;
  const td = await startTestDaemon({ home, messageIdLimit: 3, now: () => now, monotonicNow: () => now,
    messaging: { enabled: true, allow: ['parent-child', { group: 'team', members: ['parent', 'temporary'] }] } });
  try {
    const box = await readyMailbox(td);
    const parent = box.claim('parent');
    const headers = { 'x-shellpuppet-claim': parent.claimId, 'x-shellpuppet-claim-secret': parent.secret };
    const started = await api(td.port, td.token, '/sessions', { headers, body: {
      command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: false, cwd: home, openViewer: false,
    } });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    const child = String(started.body.id);
    const send = () => box.send(parent.claimId, box.participant(child)!.name, 'peer').id;
    expect(send()).toBe('m2');
    const temporary = box.claim('temporary');
    expect(box.send(parent.claimId, 'temporary', 'disposable').id).toBe('m3');
    box.inbox(temporary.claimId);
    box.end(temporary.claimId);
    expect(send()).toBe('m1');

    const copies: unknown[] = [];
    box.on('message', event => {
      if (event.to.id !== parent.claimId) return;
      for (const name of ['message-sequence.json', 'message-sequence.backup.json']) {
        copies.push(JSON.parse(readFileSync(join(home, name), 'utf8')));
      }
    });
    box.observeNudgeHold(child, 'draft');
    now += 300_000;
    box.observeNudgeHold(child, 'draft');
    expect(box.inbox(parent.claimId, { markRead: false })).toMatchObject([
      { id: 'm3', state: 'waiting', notice: { kind: 'mail-held' } },
    ]);
    expect(copies).toEqual([{ cycle: '1', value: 3 }, { cycle: '1', value: 3 }]);
    expect(send).toThrow(/all message ids are held/i);
    box.inbox(child);
    expect(box.outbox(child)).toMatchObject([{ id: 'm3', state: 'withdrawn', withdrawalReason: 'hold-cleared' }]);
    expect(send).toThrow(/all message ids are held/i);
  } finally { await td.stop(); }
}, 120_000);

it('holds a peer id until a woken waiter has returned its message', async () => {
  const td = await startTestDaemon({ messageIdLimit: 1,
    messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'first', 'second'] }] } });
  try {
    const box = await readyMailbox(td);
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
