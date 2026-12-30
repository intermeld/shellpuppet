import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import { api, eventually, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';
import { echoBeforeSubmit, mailFixture, mailReceiptClock } from './nudge-fixture.js';

async function mcp(home: string, env: Record<string, string> = {}, name = 'claude-code') {
  const client = new Client({ name, version: '1' });
  const events: Record<string, unknown>[] = [];
  client.setNotificationHandler(z.object({
    method: z.literal('notifications/claude/channel'), params: z.record(z.string(), z.unknown()),
  }), event => { events.push(event.params); });
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [join(repoRoot, 'dist/mcp/index.js')], env: { SHELLPUPPET_HOME: home, ...env }, stderr: 'pipe' }));
  onTestFinished(() => client.close());
  return { client, events, call: (name: string, args = {}) => client.callTool({ name, arguments: args }) };
}

const readyFrame = z.object({ type: z.literal('mailbox-ready'), ticket: z.string().optional() });
const nudgeFrame = z.object({ type: z.literal('mailbox-nudge'), content: z.string(), delivery: z.string() });

// Hold the exact grace boundary. Once typing starts, later PTY scans need
// elapsed time to submit or confirm a line whose echo missed the first scan.
function channelGraceClock() {
  const start = Date.now();
  const now = vi.fn(() => start);
  return {
    now,
    holdAt(elapsed: number) { now.mockReturnValue(start + elapsed); },
    runFrom(elapsed: number) {
      const offset = start + elapsed - Date.now();
      now.mockImplementation(() => Date.now() + offset);
    },
  };
}

async function nextFrame<T>(socket: WebSocket, schema: z.ZodType<T>) {
  const [data] = await once(socket, 'message', { signal: AbortSignal.timeout(10_000) }) as [Buffer];
  return schema.parse(JSON.parse(data.toString()));
}

async function openFeed(td: TestDaemon, mode: 'hold' | 'channel', headers?: Record<string, string>) {
  const url = new URL('/events', `ws://127.0.0.1:${td.port}`);
  url.searchParams.set('token', td.token);
  url.searchParams.set('mailbox', mode);
  const socket = new WebSocket(url, { headers });
  onTestFinished(() => socket.terminate());
  const ready = await nextFrame(socket, readyFrame);
  return { socket, ticket: ready.ticket };
}

it('delivers a schedule through its connected channel without typing after an uncertain write', async () => {
  const f = await mailFixture();
  const { socket } = await openFeed(f.td, 'channel', f.recipient);
  const schedule = { name: 'daily-check', session: 'recipient', message: 'Check the pear harvest.',
    cron: '* * * * *', whenBusy: 'queue', enabled: true } as const;
  const firstFrame = nextFrame(socket, nudgeFrame);
  const first = f.td.daemon['deliverScheduled'](schedule, () => true);
  const offered = await firstFrame;
  expect(offered.content).toBe(schedule.message);
  socket.send(offered.delivery);
  expect(await first).toMatchObject({ outcome: 'sent', route: 'channel' });
  expect(f.input()).toBe('');

  const secondFrame = nextFrame(socket, nudgeFrame);
  const second = f.td.daemon['deliverScheduled'](schedule, () => true);
  expect((await secondFrame).content).toBe(schedule.message);
  expect(await second).toMatchObject({ outcome: 'unconfirmed', route: 'channel', reason: 'channel-unconfirmed' });
  expect(f.input()).toBe('');
});

it.each(['channel', 'typed'] as const)('holds an evicted id while a %s nudge still refers to it', async route => {
  const f = await mailFixture(route === 'channel' ? 'ready' : 'withhold', { messageIdLimit: 2 });
  const advance = mailReceiptClock();
  const box = f.td.daemon['mailbox'];
  const sender = f.headers['x-shellpuppet-claim'];
  const socket = route === 'channel' ? (await openFeed(f.td, 'channel', f.recipient)).socket : undefined;
  const frame = socket && nextFrame(socket, nudgeFrame);
  const original = await f.send();
  if (socket) await f.tick(); // Timeout leaves the offer open for a late receipt.
  else {
    echoBeforeSubmit(f.session);
    await f.unconfirmed(original.id);
    advance(31_000);
    await eventually(() => f.session.checkMailDeadline() === 'unconfirmed-own-line');
  }
  expect(original.id).toBe('m1');
  box.inbox(f.session.id);
  box.end(f.session.id);
  expect(box.log()).toEqual([]);
  box.register({ kind: 'session', id: 'another', name: 'another', role: 'chair' });
  const send = () => box.send(sender, 'another', 'later').id;
  expect(send()).toBe('m2');
  expect(() => send()).toThrow(/all message ids are held/i);
  if (socket && frame) {
    socket.send((await frame).delivery);
    await eventually(() => f.td.daemon['mailboxFeeds'].channel(f.session.id));
  } else {
    advance(600_000);
    f.session.checkMailDeadline();
  }
  expect(send()).toBe('m1');
  expect(box.inbox('another', { markRead: false }).map(entry => entry.state)).toEqual(['waiting', 'waiting']);
});

it('delivers channel mail eight seconds apart and holds the third notification at the per-minute limit', async () => {
  const f = await mailFixture();
  const scheduler = f.td.daemon['nudges'];
  let now = 100_000;
  const clock = vi.spyOn(scheduler['options'], 'now').mockImplementation(() => now);
  onTestFinished(() => clock.mockRestore());
  scheduler.setLimits(30_000, 2);
  const { socket } = await openFeed(f.td, 'channel', f.recipient);
  const lines: string[] = [];
  socket.on('message', (data: Buffer) => {
    const frame = nudgeFrame.parse(JSON.parse(data.toString()));
    lines.push(frame.content);
    socket.send(frame.delivery);
  });
  const first = await f.send();
  await f.tick();
  now += 8_000;
  const second = await f.send();
  await f.tick();
  expect(lines).toEqual([first.line, second.line]);
  expect(f.audit('nudge-held')).toEqual([]);
  const third = await f.send();
  await f.tick();
  expect(lines).toHaveLength(2);
  expect(f.audit('nudge-held').map(row => row.meta)).toEqual([{ messageIds: [third.id], count: 1, reason: 'rate-limit' }]);
  now += 52_000;
  await f.tick();
  expect(lines).toEqual([first.line, second.line, third.line]);
  expect(f.input()).toBe('');
});

it('keeps the per-recipient interval for a session using typed delivery', async () => {
  const f = await mailFixture();
  echoBeforeSubmit(f.session);
  const first = await f.send();
  await f.confirmed(first.id);
  expect(f.audit('nudge-typed').at(-1)?.meta.messageIds).toEqual([first.id]);
  expect(f.input()).toBe(first.line + '\r');
  // The inbox receipt can arrive before the empty editor repaints.
  await eventually(() => f.session.nudgeReady(Date.now()));

  // A late receipt can need another scan, so freeze the scheduler only after confirmation.
  const scheduler = f.td.daemon['nudges'];
  const sentAt = scheduler['lastSent'].get(f.session.id)!;
  scheduler.setLimits(30_000, 20);
  const clock = vi.spyOn(scheduler['options'], 'now').mockReturnValue(sentAt + 8_000);
  onTestFinished(() => clock.mockRestore());
  const second = await f.send();
  await f.tick();
  expect(f.audit('nudge-held').at(-1)?.meta).toMatchObject({ reason: 'nudge-interval', messageIds: [second.id] });
  expect(f.input()).not.toContain(second.line);
});

it('delivers the same nudge to stdio and waits thirty seconds before typing after disconnect', async () => {
  const clock = channelGraceClock();
  const f = await mailFixture('ready', { now: clock.now });
  const id = f.session.id;
  const sessionEnv = {
    SHELLPUPPET_MAILBOX_CHANNEL: '1', SHELLPUPPET_SESSION: id,
    SHELLPUPPET_SESSION_TOKEN: f.recipient['x-shellpuppet-session-token'],
    SHELLPUPPET_DAEMON_INSTANCE: f.td.daemon['instanceId'],
  };
  const { client, events } = await mcp(f.home, sessionEnv);
  expect(client.getServerCapabilities()?.experimental?.['claude/channel']).toEqual({});
  await eventually(() => f.td.daemon['mailboxFeeds'].channel(id));
  const first = await f.send('private first body');
  await f.confirmed(first.id);
  expect(events).toEqual([{ content: first.line }]);
  expect(f.input()).toBe('');
  await client.close();
  await eventually(() => !f.td.daemon['mailboxFeeds'].channel(id));
  const otherClient = await mcp(f.home, sessionEnv, 'another-agent');
  const second = await f.send('private second body');
  clock.holdAt(29_999);
  await f.tick();
  expect(f.input()).toBe('');
  expect(f.audit('nudge-held').at(-1)?.meta).toMatchObject({ reason: 'channel-wait', messageIds: [second.id] });
  expect(f.audit('nudge-channel-fallback')).toEqual([]);
  clock.runFrom(30_000);
  echoBeforeSubmit(f.session);
  await f.confirmed(second.id);
  expect(f.audit('nudge-channel-fallback').map(row => row.meta)).toEqual([{ reason: 'feed-closed' }]);
  expect(f.input()).toContain(second.line);
  expect(f.input()).not.toContain(first.line);
  expect(otherClient.events).toEqual([]);
});

it('keeps an unacknowledged offer readable and sends only fresh mail on reconnect', async () => {
  let now = Date.now();
  const f = await mailFixture('ready', { now: () => now });
  const { socket } = await openFeed(f.td, 'channel', f.recipient);
  const mail = await f.send();
  socket.once('message', () => socket.terminate());
  await f.tick();
  expect(f.input()).toBe('');
  expect(f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false })[0]?.state).toBe('waiting');
  now += 8_000;
  await f.tick();
  expect(f.audit('nudge-held').at(-1)?.meta).toMatchObject({ reason: 'channel-wait', messageIds: [mail.id] });
  const next = await openFeed(f.td, 'channel', f.recipient);
  const fresh = await f.send();
  const retry = nextFrame(next.socket, nudgeFrame);
  const writing = f.tick();
  const frame = await retry;
  expect(frame.content).toBe(fresh.line);
  next.socket.send(frame.delivery);
  await writing;
  expect(f.audit('nudge').at(-1)?.meta).toMatchObject({ channel: true, messageIds: [fresh.id] });
  expect(f.td.daemon['mailbox'].inbox(f.session.id)).toContainEqual(expect.objectContaining({ id: mail.id }));
  expect(f.audit('nudge-channel-fallback')).toEqual([]);
  expect(f.input()).toBe('');
});

it.each([true, false])('holds a channel profile from its first scan, feed attaches=%s', async attaches => {
  const clock = channelGraceClock();
  const f = await mailFixture('ready', { now: clock.now, channelProfile: true });
  clock.holdAt(100);
  const mail = await f.send();
  await f.tick();
  expect(f.audit('nudge-held').map(row => row.meta)).toEqual([{ reason: 'channel-wait', messageIds: [mail.id], count: 1 }]);
  expect(f.input()).toBe('');
  if (attaches) {
    clock.holdAt(5_100);
    const { socket } = await openFeed(f.td, 'channel', f.recipient);
    const offered = nextFrame(socket, nudgeFrame);
    const writing = f.tick();
    const frame = await offered;
    expect(frame.content).toBe(mail.line);
    socket.send(frame.delivery);
    await writing;
    expect(f.audit('nudge').at(-1)?.meta).toMatchObject({ channel: true, messageIds: [mail.id] });
    expect(f.audit('nudge-channel-fallback')).toEqual([]);
    expect(f.input()).toBe('');
  } else {
    clock.runFrom(30_000);
    echoBeforeSubmit(f.session);
    await f.confirmed(mail.id);
    expect(f.audit('nudge-channel-fallback').map(row => row.meta)).toEqual([{ reason: 'profile-start' }]);
    expect(f.input()).toContain(mail.line);
  }
});

it.each(['write-timeout', 'write-error'])('types only fresh mail after an uncertain %s and disconnect', async reason => {
  const clock = channelGraceClock();
  const f = await mailFixture('ready', { now: clock.now });
  const { socket } = await openFeed(f.td, 'channel', f.recipient);
  if (reason === 'write-error') {
    const peer = f.td.daemon['mailboxFeeds']['bound'].get(f.session.id)!.socket;
    vi.spyOn(peer, 'send').mockImplementationOnce((_data, callback?: unknown) => {
      const fail = callback as (error: Error) => void;
      fail(new Error('fixture write failed'));
    });
  }
  const mail = await f.send();
  await f.tick();
  expect(f.audit('nudge-unconfirmed').at(-1)?.meta).toMatchObject({ channel: true, messageIds: [mail.id] });
  clock.holdAt(29_999);
  socket.terminate();
  await eventually(() => !f.td.daemon['mailboxFeeds'].holds(f.session.id));
  await f.tick();
  expect(f.audit('nudge-held').at(-1)?.meta).toMatchObject({ reason: 'channel-wait' });
  expect(f.input()).toBe('');
  clock.runFrom(30_000);
  const fresh = await f.send();
  echoBeforeSubmit(f.session);
  await f.confirmed(fresh.id);
  expect(f.audit('nudge-channel-fallback').map(row => row.meta)).toEqual([{ reason }]);
  expect(f.input()).toContain(fresh.line);
  expect(f.input()).not.toContain(mail.line);
  expect(f.td.daemon['mailbox'].log().find(entry => entry.id === mail.id)?.state).toBe('waiting');
});

it('accepts a late receipt on the original socket during grace', async () => {
  let now = Date.now();
  const f = await mailFixture('ready', { now: () => now });
  const { socket } = await openFeed(f.td, 'channel', f.recipient);
  const mail = await f.send();
  const offered = nextFrame(socket, nudgeFrame);
  await f.tick();
  const frame = await offered;
  expect(frame.content).toBe(mail.line);
  expect(f.td.daemon['mailboxFeeds'].channel(f.session.id)).toBe(false);
  now += 8_000;
  socket.send(frame.delivery);
  await eventually(() => f.audit('nudge').length === 1);
  expect(f.audit('nudge')[0]?.meta).toMatchObject({ channel: true, messageIds: [mail.id] });
  expect(f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false })[0]?.state).toBe('nudged');
  now += 30_000;
  await f.tick();
  expect(f.input()).toBe('');
  expect(f.audit('nudge-channel-fallback')).toEqual([]);
});

it('charges unconfirmed channel dispatches until their rolling minute expires', async () => {
  let now = Date.now();
  const f = await mailFixture('ready', { now: () => now });
  f.td.daemon['nudges'].setLimits(30_000, 1);
  const first = await openFeed(f.td, 'channel', f.recipient);
  await f.send();
  const offered = nextFrame(first.socket, nudgeFrame);
  await f.tick();
  await offered;
  f.td.daemon['mailbox'].inbox(f.session.id);
  const next = await openFeed(f.td, 'channel', f.recipient);
  const fresh = await f.send();
  now += 59_999;
  await f.tick();
  expect(f.audit('nudge-held').at(-1)?.meta).toMatchObject({ messageIds: [fresh.id], reason: 'rate-limit' });
  now++;
  const frame = nextFrame(next.socket, nudgeFrame);
  const writing = f.tick();
  const received = await frame;
  expect(received.content).toBe(fresh.line);
  next.socket.send(received.delivery);
  await writing;
  expect(f.audit('nudge').map(row => row.meta.messageIds)).toEqual([[fresh.id]]);
});

it('refunds a channel reservation when the socket refuses the send before handoff', async () => {
  const f = await mailFixture();
  f.td.daemon['nudges'].setLimits(30_000, 1);
  await openFeed(f.td, 'channel', f.recipient);
  const peer = f.td.daemon['mailboxFeeds']['bound'].get(f.session.id)!.socket;
  vi.spyOn(peer, 'send').mockImplementationOnce(() => { throw new Error('fixture refused the send'); });
  const mail = await f.send();
  await f.tick();
  const next = await openFeed(f.td, 'channel', f.recipient);
  const offered = nextFrame(next.socket, nudgeFrame);
  const writing = f.tick();
  const frame = await offered;
  expect(frame.content).toBe(mail.line);
  next.socket.send(frame.delivery);
  await writing;
  expect(f.audit('nudge').map(row => row.meta.messageIds)).toEqual([[mail.id]]);
});

it('preserves the fallback reason when mail is read before the first typed scan', async () => {
  let offset = 0;
  const f = await mailFixture('ready', { now: () => Date.now() + offset, channelProfile: true });
  await f.send();
  await f.tick();
  expect((await api(f.td.port, f.td.token, '/messages/inbox', { headers: f.recipient })).status).toBe(200);
  offset += 30_000;
  await f.tick();
  expect(f.audit('nudge-channel-fallback')).toEqual([]);
  expect(f.input()).toBe('');
  const fresh = await f.send();
  echoBeforeSubmit(f.session);
  await f.confirmed(fresh.id);
  expect(f.audit('nudge-channel-fallback').map(row => row.meta)).toEqual([{ reason: 'profile-start' }]);

  // A previously confirmed typed line can be checked for stale echoes after an inbox read.
  // With an empty composer that check alone must not consume a later disconnect reason.
  const { socket } = await openFeed(f.td, 'channel', f.recipient);
  socket.terminate();
  await eventually(() => !f.td.daemon['mailboxFeeds'].holds(f.session.id));
  await api(f.td.port, f.td.token, '/messages/inbox', { headers: f.recipient });
  offset += 30_000;
  await f.tick();
  expect(f.audit('nudge-channel-fallback').map(row => row.meta)).toEqual([{ reason: 'profile-start' }]);
});

it('services an existing typed submission when a channel attaches and preserves human input order', async () => {
  let offset = 0;
  const f = await mailFixture('withhold', { now: () => Date.now() + offset, channelProfile: true });
  offset += 30_000;
  const typed = await f.send();
  echoBeforeSubmit(f.session);
  await f.tick();
  expect(f.session.hasUnconfirmedMail).toBe(true);
  expect(f.input()).toContain(typed.line);
  const { socket } = await openFeed(f.td, 'channel', f.recipient);
  const lines: string[] = [];
  socket.on('message', (data: Buffer) => {
    const frame = nudgeFrame.parse(JSON.parse(data.toString()));
    lines.push(frame.content);
    socket.send(frame.delivery);
  });
  const fresh = await f.send();
  await f.confirmed(fresh.id);
  expect(lines).toEqual([fresh.line]);
  const service = vi.spyOn(f.session, 'deliverMailNudge');
  offset += 30_000;
  const another = await f.send();
  await f.tick();
  expect(service).toHaveBeenCalled();
  expect(lines).toEqual([fresh.line]);
  await f.confirmed(another.id);
  expect(lines).toEqual([fresh.line, another.line]);
  expect(f.audit('nudge-channel-fallback')).toHaveLength(1);
  const before = f.input();
  await Promise.all(['\x1b', '\x03', 'my input'].map(key => f.session.writeWithResult(key, { humanInput: true })));
  await eventually(() => f.input() === before + '\x1b\x03my input');
});

it('binds a ticket to exactly one concurrent creation and refuses later replay', async () => {
  const td = await startTestDaemon({ messaging: { enabled: true, allow: [] } });
  onTestFinished(() => td.stop());
  const { socket, ticket } = await openFeed(td, 'hold');
  expect(typeof ticket).toBe('string');
  const claim = (name: string) => api(td.port, td.token, '/messages/claims', { body: { name, mailboxTicket: ticket } });
  const attempts = await Promise.all([claim('reader-one'), claim('reader-two')]);
  expect(attempts.map(attempt => attempt.status).sort()).toEqual([201, 409]);
  const id = String(attempts.find(attempt => attempt.status === 201)!.body.claimId);
  expect(td.daemon['mailboxFeeds'].holds(id)).toBe(true);
  expect((await claim('reader-three')).status).toBe(409);
  socket.terminate();
  await eventually(() => !td.daemon['mailboxFeeds'].holds(id));
  expect((await claim('reader-four')).status).toBe(409);
});

it('delivers only to the newest channel client for one session', async () => {
  const f = await mailFixture();
  const { socket: first } = await openFeed(f.td, 'channel', f.recipient);
  const retired = once(first, 'close');
  let oldWrites = 0;
  first.on('message', () => oldWrites++);
  const { events } = await mcp(f.home, { SHELLPUPPET_MAILBOX_CHANNEL: '1', SHELLPUPPET_SESSION: f.session.id,
    SHELLPUPPET_SESSION_TOKEN: f.recipient['x-shellpuppet-session-token'],
    SHELLPUPPET_DAEMON_INSTANCE: f.td.daemon['instanceId'] });
  await retired;
  const mail = await f.send();
  await f.confirmed(mail.id);
  expect(events).toEqual([{ content: mail.line }]);
  expect(oldWrites).toBe(0);
  expect(f.input()).toBe('');
});

it('keeps a replaced socket’s outstanding offer separate from new mail and receipts', async () => {
  const f = await mailFixture();
  const first = await openFeed(f.td, 'channel', f.recipient);
  const mail = await f.send();
  const offered = nextFrame(first.socket, nudgeFrame);
  const originalWrite = f.tick();
  const oldFrame = await offered;
  expect(oldFrame.content).toBe(mail.line);
  const next = await openFeed(f.td, 'channel', f.recipient);
  await originalWrite;
  const state = () => f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false })[0]?.state;
  expect(state()).toBe('waiting');
  const fresh = await f.send();
  const retry = nextFrame(next.socket, nudgeFrame);
  const nextWrite = f.tick();
  const frame = await retry;
  expect(frame.content).toBe(fresh.line);
  expect(frame.delivery).not.toBe(oldFrame.delivery);
  next.socket.send(oldFrame.delivery);
  const processed = once(next.socket, 'pong');
  next.socket.ping();
  await processed;
  expect(state()).toBe('waiting');
  next.socket.send(frame.delivery);
  await nextWrite;
  expect(state()).toBe('waiting');
  expect(f.audit('nudge').map(row => row.meta.messageIds)).toEqual([[fresh.id]]);
  expect(f.input()).toBe('');
});

it('does not confirm a notice withdrawn while its channel receipt is pending', async () => {
  const f = await mailFixture();
  const { socket } = await openFeed(f.td, 'channel', f.recipient);
  const box = f.td.daemon['mailbox'];
  const sender = f.headers['x-shellpuppet-claim'];
  const notice = box.send(sender, 'recipient', 'approval pending', undefined, {
    recipient: f.session.id,
    notice: { kind: 'permission', phase: 'first', episode: 1, parentRevision: 1 },
  }).id;
  const peer = await f.send();
  const offered = nextFrame(socket, nudgeFrame);
  const writing = f.tick();
  const frame = await offered;
  expect(frame.content).toContain(notice);
  box.withdrawNotices('pause-ended', { child: sender });
  socket.send(frame.delivery);
  await writing;
  expect(box.log().find(entry => entry.id === notice)?.state).toBe('withdrawn');
  expect(box.log().find(entry => entry.id === peer.id)?.state).toBe('nudged');
  expect(f.audit('nudge').map(row => row.meta.messageIds)).toEqual([[peer.id]]);
});

it('ends pending channel delivery when the recipient exits during a write', async () => {
  const f = await mailFixture();
  const { socket } = await openFeed(f.td, 'channel', f.recipient);
  const mail = await f.send();
  const offered = nextFrame(socket, nudgeFrame);
  const writing = f.tick();
  expect((await offered).content).toBe(mail.line);
  const closed = once(socket, 'close');
  writeFileSync(join(f.home, 'nudge-fixture-finished'), '');
  await closed;
  await writing;
  await f.tick();
  expect(f.td.daemon['mailbox'].log().find(entry => entry.id === mail.id)?.state).toBe('not-delivered');
  expect(f.td.daemon['mailboxFeeds'].channel(f.session.id)).toBe(false);
  expect(f.audit('nudge')).toEqual([]);
  expect(f.input()).toBe('');
});

it.each([false, true])('keeps only the creating connection’s claim live, channel enabled=%s', async enabled => {
  let now = Date.now();
  const td = await startTestDaemon({ now: () => now, messaging: { enabled: true, claimIdleMinutes: 1,
    allow: [{ group: 'peers', members: ['chair', 'sender'] }] } });
  onTestFinished(() => td.stop());
  const owner = await mcp(td.home, enabled ? { SHELLPUPPET_MAILBOX_CHANNEL: '1' } : {});
  expect(!!owner.client.getServerCapabilities()?.experimental?.['claude/channel']).toBe(enabled);
  expect((await owner.call('session_claim', { name: 'chair' })).isError).toBeFalsy();
  const claim = await api(td.port, td.token, '/messages/claims', { body: { name: 'sender' } });
  const sender = String(claim.body.claimId);
  const headers = { 'x-shellpuppet-claim': sender, 'x-shellpuppet-claim-secret': String(claim.body.secret) };
  const sent = await api(td.port, td.token, '/messages', { headers, body: { to: 'chair', text: 'private body' } });
  expect(sent.status).toBe(201);
  await td.daemon['nudges'].tick();
  const mailbox = td.daemon['mailbox'];
  if (enabled) {
    expect(owner.events).toEqual([{ content: `[ShellPuppet] Message ${String(sent.body.id)} from sender is waiting. Read it with the session_inbox tool.` }]);
    expect(mailbox.outbox(sender)[0]?.state).toBe('nudged');
  } else {
    expect(owner.events).toEqual([]);
    expect(mailbox.outbox(sender)[0]?.state).toBe('waiting');
  }
  const chair = mailbox.outbox(sender)[0]!.to.id;
  // A normal event subscription with a valid proof does not pin the sender.
  const stream = new WebSocket(`ws://127.0.0.1:${td.port}/events?token=${td.token}`, { headers });
  await new Promise<void>((resolve, reject) => { stream.once('open', resolve); stream.once('error', reject); });
  onTestFinished(() => stream.close());
  const borrowed = new WebSocket(`ws://127.0.0.1:${td.port}/events?mailbox=hold&token=${td.token}`, { headers });
  await expect(new Promise<void>((resolve, reject) => {
    borrowed.once('open', resolve); borrowed.once('error', reject);
  })).rejects.toThrow('403');
  now += 120_000;
  expect(mailbox.claimExpired(chair)).toBe(false);
  expect(mailbox.claimExpired(sender)).toBe(true);
  expect(JSON.stringify((await owner.call('session_inbox')).content)).toContain('private body');
  now += 120_000; // Disconnect well after the last authenticated tool call.
  await owner.client.close();
  await eventually(() => !td.daemon['mailboxFeeds'].holds(chair));
  now += 59_999;
  expect(mailbox.claimExpired(chair)).toBe(false);
  now++;
  td.daemon['lapseIdleClaims']();
  expect(mailbox.participant(chair)).toBeUndefined();
  const next = await mcp(td.home);
  expect((await next.call('session_claim', { name: 'chair' })).isError).toBeFalsy();
});
