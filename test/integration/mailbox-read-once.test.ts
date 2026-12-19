import { expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { api } from './helpers.js';
import { mailFixture } from './nudge-fixture.js';

async function read(f: Awaited<ReturnType<typeof mailFixture>>, route: 'wait' | 'inbox') {
  return api(f.td.port, f.td.token, `/messages/${route}?timeoutMs=0`, { headers: f.recipient });
}

it.each(['channel', 'typed'] as const)('a %s message read by wait is never nudged or returned live again', async route => {
  const f = await mailFixture('ready');
  const frames: unknown[] = [];
  let socket: WebSocket | undefined;
  if (route === 'channel') {
    const url = new URL('/events', `ws://127.0.0.1:${f.td.port}`);
    url.searchParams.set('token', f.td.token);
    url.searchParams.set('mailbox', 'channel');
    socket = new WebSocket(url, { headers: f.recipient });
    socket.on('message', (data: Buffer) => {
      const frame = JSON.parse(data.toString()) as { type: string };
      if (frame.type === 'mailbox-nudge') frames.push(frame);
    });
    await new Promise<void>(resolve => socket!.once('open', resolve));
  }
  try {
    const mail = await f.send();
    expect((await read(f, 'wait')).body['message']).toMatchObject({ id: mail.id, state: 'read' });
    await f.tick();
    expect(frames).toEqual([]);
    expect(f.input()).toBe('');
    expect(f.audit('nudge-channel-pending')).toEqual([]);
    expect(f.audit('nudge-typed')).toEqual([]);
    expect((await read(f, 'wait')).body['message']).toBeNull();
    expect((await read(f, 'inbox')).body['messages']).toEqual([]);
    expect(f.td.daemon['mailbox'].log().find(entry => entry.id === mail.id)?.state).toBe('read');
  } finally { socket?.terminate(); }
});

it.each(['channel', 'typed'] as const)('a %s batch nudges only messages still waiting after a wait read', async route => {
  const f = await mailFixture('ready');
  let socket: WebSocket | undefined;
  const frames: string[] = [];
  if (route === 'channel') {
    const url = new URL('/events', `ws://127.0.0.1:${f.td.port}`);
    url.searchParams.set('token', f.td.token);
    url.searchParams.set('mailbox', 'channel');
    socket = new WebSocket(url, { headers: f.recipient });
    socket.on('message', (data: Buffer) => {
      const frame = JSON.parse(data.toString()) as { type: string; content?: string; delivery?: string };
      if (frame.type === 'mailbox-nudge' && frame.content && frame.delivery) {
        frames.push(frame.content);
        socket!.send(frame.delivery);
      }
    });
    await new Promise<void>(resolve => socket!.once('open', resolve));
  }
  try {
    const first = await f.send('first');
    const second = await f.send('second');
    expect((await read(f, 'wait')).body['message']).toMatchObject({ id: first.id });
    await f.tick();
    if (route === 'channel') expect(frames).toEqual([second.line]);
    else {
      expect(f.input()).toContain(second.line);
      expect(f.input()).not.toContain(first.line);
    }
    expect(f.audit('nudge-channel-pending').flatMap(row => row.meta.messageIds)).not.toContain(first.id);
    expect(f.audit('nudge-typed').flatMap(row => row.meta.messageIds)).not.toContain(first.id);
    expect((await read(f, 'inbox')).body['messages']).toMatchObject([{ id: second.id }]);
  } finally { socket?.terminate(); }
});

it('reports the pre-read live notice count when wait consumes a notice', async () => {
  const f = await mailFixture('ready');
  const sender = f.headers['x-shellpuppet-claim'];
  const notice = f.td.daemon['mailbox'].send(sender, 'recipient', 'synthetic notice', undefined, {
    recipient: f.session.id,
    notice: { kind: 'prompt', phase: 'first', episode: 1, parentRevision: 1 },
  }).id;
  expect((await read(f, 'wait')).body).toMatchObject({
    message: { id: notice, state: 'read' }, liveNotices: 1,
  });
  expect((await read(f, 'inbox')).body['messages']).toEqual([]);
});
