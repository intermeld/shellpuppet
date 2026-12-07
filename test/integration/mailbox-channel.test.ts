import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { expect, it, onTestFinished } from 'vitest';
import { WebSocket } from 'ws';
import { api, eventually, repoRoot, startTestDaemon } from './helpers.js';
import { echoBeforeSubmit, mailFixture } from './nudge-fixture.js';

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

it('delivers the same nudge to stdio, then resumes typing after disconnect', async () => {
  const f = await mailFixture();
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
  echoBeforeSubmit(f.session);
  await f.confirmed(second.id);
  expect(f.input()).toContain(second.line);
  expect(f.input()).not.toContain(first.line);
  expect(otherClient.events).toEqual([]);
});

it('types a waiting batch if its feed drops before confirming the stdio write', async () => {
  const f = await mailFixture();
  const url = new URL('/events', `ws://127.0.0.1:${f.td.port}`);
  url.searchParams.set('token', f.td.token);
  url.searchParams.set('mailbox', 'channel');
  const socket = new WebSocket(url, { headers: f.recipient });
  onTestFinished(() => socket.terminate());
  await new Promise<void>((resolve, reject) => {
    socket.once('message', () => resolve()); socket.once('error', reject);
  });
  const mail = await f.send();
  socket.once('message', () => socket.terminate());
  await f.tick();
  expect(f.input()).toBe('');
  expect(f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false })[0]?.state).toBe('waiting');
  echoBeforeSubmit(f.session);
  await f.confirmed(mail.id);
  expect(f.input()).toContain(mail.line);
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
