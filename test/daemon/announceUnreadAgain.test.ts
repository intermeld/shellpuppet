import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import type { WebSocket } from 'ws';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { NULL_LOGGER } from '../../src/core/types.js';
import type { Auditor } from '../../src/daemon/audit.js';
import { Daemon } from '../../src/daemon/server.js';
import { claudeLivePanel } from '../fixtures/claudePlanPanel.js';
import { claudeTurn } from '../integration/nudge-frame.js';
import { recordedSession } from '../integration/recorded-nudge.js';

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const until = (time: number) => advance(Math.max(0, time - performance.now()));
async function run<T>(work: Promise<T>, ms = 2300) {
  await advance(ms);
  return work;
}

class Channel extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  auto = true;
  fail = false;
  offers: { content: string; delivery: string }[] = [];
  send(data: string) {
    const event = JSON.parse(data) as { type: string; content: string; delivery: string };
    if (event.type !== 'mailbox-nudge') return;
    if (this.fail) throw new Error('Socket closed');
    this.offers.push(event);
    if (this.auto) queueMicrotask(() => this.ack());
  }
  ack() { this.emit('message', Buffer.from(this.offers.at(-1)!.delivery), false); }
  close() { this.readyState = 3; this.emit('close'); }
}

function station(announceUnreadAgain = true, nudgesPerMinute = 20) {
  const rows: { action: string; meta?: Record<string, unknown> }[] = [];
  const record: Auditor['record'] = (_, action, _id, meta) => rows.push({ action, meta });
  const messaging = { enabled: true, allow: [], nudgeIntervalMs: 30_000, nudgesPerMinute, announceUnreadAgain };
  const daemon = new Daemon({
    home: tmpdir(), logger: NULL_LOGGER, messaging,
    audit: { captureContent: false, record, recordRequired: record },
  });
  Object.assign(daemon, { reload: { state: { messaging, schedules: { read: () => [] } } } });
  onTestFinished(() => daemon['notices'].stop());
  const box = daemon['mailbox'];
  box.configure(true, () => true, new Set());
  box.register({ kind: 'session', id: 'sender', name: 'sender' });
  const send = (id = 'recipient') => box.send('sender', id, 'private message').id;
  const scan = () => run(daemon['scanForPromptStalls']());
  const state = (id: string) => box.log().find(entry => entry.id === id)?.state;
  const audit = (action: string) => rows.filter(row => row.action === action).map(row => row.meta);
  const repeats = () => audit('nudge-repeated');
  const open = (id = 'recipient') => {
    const wire = new Channel();
    daemon['mailboxFeeds'].open(wire as unknown as WebSocket, true, id);
    return wire;
  };
  const add = async (id = 'recipient') => {
    const f = recordedSession('claude', undefined, { activeMailIds: daemon['manager']['activeMailIds'] });
    Object.assign(f.session, { id });
    daemon['manager']['sessions'].set(id, f.session);
    box.register({ kind: 'session', id, name: id });
    f.paint('reasoning/claude-answered');
    await run(f.settle());
    const read = (markRead = true, limit?: number) => {
      const ids = box.inbox(id, { markRead, limit }).map(m => m.id);
      f.session.noteInboxRead(ids, markRead ? undefined : late => { box.markNudged(late); });
    };
    const transcript: string[] = [];
    let draft = '';
    let echoMs = 0;
    let peek = true;
    const draw = (text: string) => { draft = text; f.line(text); };
    const idle = () => {
      f.paint('reasoning/claude-answered');
      transcript.forEach((line, index) => {
        f.bytes('\x1b7\x1b[' + (7 + index) + ';1H\x1b[2K' + claudeTurn(line) + '\x1b8');
      });
    };
    f.observed.write = data => {
      if (data === '\r') {
        transcript.push(draft);
        draft = '';
        idle();
        if (peek) queueMicrotask(() => read(false));
      } else if (data === '\x15') draw('');
      else if (echoMs && data.startsWith('[ShellPuppet]')) setTimeout(() => draw(data), echoMs);
      else draw(draft + data);
    };
    return { ...f, read, idle, transcript, draft: () => draft,
      echo(delay: number, confirm = false) { echoMs = delay; peek = confirm; } };
  };
  return { messaging, daemon, box, send, scan, state, audit, repeats, open, add };
}

async function announced(channel = false, enabled = true) {
  const d = station(enabled);
  const f = await d.add();
  const wire = channel ? d.open() : undefined;
  const id = d.send();
  await d.scan();
  if (d.state(id) === 'waiting') { await advance(31_000); await d.scan(); }
  expect(d.state(id)).toBe('nudged');
  if (!channel) expect(f.writes).toEqual([expect.stringContaining(id), '\r']);
  const due = performance.now() + 120_000;
  await d.scan();
  f.echo(0);
  return { ...d, ...f, wire, id, due, extra: () => f.writes.slice(channel ? 0 : 2) };
}

it.each([true, false])('keeps the submitted prompts visible and the viewer edit separate, enabled %s', async enabled => {
  const s = await announced(false, enabled);
  s.echo(5000);
  await until(s.due);
  await s.scan();
  await until(s.due + 8000);
  await s.session.write('x', { humanInput: true });
  expect(s.draft()).toBe('x');
  expect(s.extra()).toEqual(enabled ? [expect.stringMatching(/Reminder.*m1/u), '\r', 'x'] : ['x']);
  expect(s.repeats()).toHaveLength(enabled ? 1 : 0);
});

it('submits two distinct reminders once each without any further inbox receipt', async () => {
  const s = await announced();
  await until(s.due);
  await s.scan();
  await s.scan();
  await until(s.due + 895_000);
  await s.scan();
  expect(s.extra()).toEqual([expect.stringMatching(/Reminder.*m1/u), '\r']);
  await until(s.due + 900_000);
  await s.scan();
  await s.scan();
  await advance(1_800_000);
  await s.scan();
  expect(s.extra()).toEqual([expect.stringMatching(/Reminder.*m1/u), '\r', expect.stringMatching(/Final reminder.*m1/u), '\r']);
  expect(new Set(s.transcript).size).toBe(3);
  expect(s.state(s.id)).toBe('nudged');
  s.read();
  await s.scan();
  expect(s.audit('nudge')).toHaveLength(1);
  expect(s.repeats()).toHaveLength(2);
});

it.each([true, false])('announces fresh mail at the next scan without waiting for a reminder receipt, enabled %s', async enabled => {
  const s = await announced(false, enabled);
  await until(s.due);
  await s.scan();
  s.echo(0, true);
  const fresh = s.send();
  await until(s.due + 5000);
  await s.scan();
  expect(s.extra().slice(-2)).toEqual([expect.stringContaining(fresh), '\r']);
  expect(s.state(fresh)).toBe('nudged');
  expect(s.repeats()).toHaveLength(enabled ? 1 : 0);
});

it.each(['read', 'wait', 'disable', 'busy', 'draft', 'panel', 'question', 'viewer'])(
  'checks again inside the input queue after %s', async change => {
    const s = await announced();
    await until(s.due);
    s.session['writeChain'] = new Promise(resolve => setTimeout(resolve, 800));
    setTimeout(() => {
      if (change === 'read') s.read();
      if (change === 'wait') void s.box.waitForMessage('recipient', { timeoutMs: 0 });
      if (change === 'disable') s.messaging.announceUnreadAgain = false;
      if (change === 'busy') s.paint('reasoning/claude-thinking');
      if (change === 'draft') s.line('a draft');
      if (change === 'panel') s.bytes(claudeLivePanel(120, 'focused').ansi);
      if (change === 'question') s.bytes('\x1b[2J\x1b[H? Allow this action? (Use arrow keys)\r\n> Allow\r\n  Cancel');
      if (change === 'viewer') void s.session.write('x', { humanInput: true });
    }, 250);
    await s.scan();
    expect(s.extra()).toEqual(change === 'viewer' ? ['x'] : []);
    expect(s.repeats()).toEqual([]);
  },
);

it.each(['read', 'disable', 'busy', 'viewer', 'edit'])('guards the Enter and the next scan after %s', async change => {
  const s = await announced();
  await until(s.due);
  setTimeout(() => {
    if (change === 'read') s.read();
    if (change === 'disable') s.messaging.announceUnreadAgain = false;
    if (change === 'busy') s.bytes('\x1b7\x1b[28;1H\x1b[2K✻ Thinking… (5s)\x1b8');
    if (change === 'viewer') void s.session.write('x', { humanInput: true });
    if (change === 'edit') s.line('my draft');
  }, 100);
  await s.scan();
  await advance(35_000);
  await s.scan();
  expect(s.extra()[0]).toContain('Reminder');
  expect(s.extra()).not.toContain('\r');
  if (change === 'edit') expect(s.extra()).toHaveLength(1);
  if (change === 'viewer') expect(s.draft()).toBe('x');
  if (change === 'read' || change === 'disable') expect(s.draft()).toBe('');
  expect(s.repeats()).toHaveLength(1);
});

it.each(['read', 'disable', 'expire'])('clears a late unsent line after %s', async change => {
  const s = await announced();
  s.echo(change === 'expire' ? 32_000 : 5000);
  await until(s.due);
  await s.scan();
  if (change === 'read') s.read();
  if (change === 'disable') s.messaging.announceUnreadAgain = false;
  await advance(35_000);
  await s.scan();
  expect(s.extra()).toEqual([expect.stringContaining(s.id), '\x15']);
  expect(s.audit('nudge')).toHaveLength(1);
});

it.each(['reassign', 'exit', 'read', 'unchanged'])('rechecks a real held-mail notice on late paint after %s', async action => {
  const d = station();
  const parent = await d.add('s1');
  const child = await d.add('s2');
  await d.add('s3');
  Object.assign(child.session, { parent: 's1', parentKind: 'session', parentRevision: 1 });
  child.line('I am writing');
  await advance(2000);
  d.send('s2');
  await d.scan();
  await advance(300_000);
  await d.scan();
  const notice = d.box.inbox('s1', { markRead: false })[0]!;
  expect(notice.notice?.kind).toBe('mail-held');
  expect(notice.state).toBe('nudged');
  await d.scan();
  parent.echo(5000);
  await advance(120_000);
  await d.scan();
  expect(parent.writes).toHaveLength(3);
  if (action === 'reassign') {
    expect(d.daemon['transfers'].change('reassign', 's2', { kind: 'session', id: 's1' }, 'mcp', { parent: 's3' }).status).toBe(200);
  }
  if (action === 'exit') { child.exit(); d.daemon['endMailboxParticipant']('s2'); }
  if (action === 'read') child.read();
  await advance(8000);
  await d.scan();
  await advance(30_000);
  await d.scan();
  expect(d.state(notice.id)).toBe(action === 'unchanged' ? 'nudged' : 'withdrawn');
  expect(parent.writes.slice(2)).toEqual([expect.stringContaining(notice.id), action === 'unchanged' ? '\r' : '\x15']);
});

for (const channel of [false, true]) {
  it.each(['draft', 'recent typing', 'question', 'panel', 'unreadable', 'busy', 'short turn', 'changed', 'identical'])(
    (channel ? 'channel' : 'typed') + ' idle test with %s', async change => {
      const s = await announced(channel);
      await until(s.due - 70_000);
      if (change === 'draft') s.line('a private draft');
      if (change === 'panel') s.bytes(claudeLivePanel(120, 'focused').ansi);
      if (change === 'question') s.bytes('\x1b[2J\x1b[H? Allow this action? (Use arrow keys)\r\n> Allow\r\n  Cancel');
      if (change === 'unreadable') s.bytes('\x1b[2J\x1b[H');
      if (change === 'busy') s.paint('reasoning/claude-thinking');
      await advance(2000);
      await s.scan();
      await until(s.due - 1000);
      if (change === 'recent typing') await s.session.write('x', { humanInput: true });
      if (change === 'short turn') { s.paint('reasoning/claude-thinking'); await advance(300); s.idle(); }
      if (change === 'changed') s.bytes('\x1b7\x1b[9;1Hchanged\x1b8');
      if (change === 'identical') s.bytes('\x1b[?25h');
      await until(s.due);
      await s.scan();
      const due = change === 'identical';
      expect(s.repeats()).toHaveLength(due ? 1 : 0);
      if (channel) expect(s.wire!.offers).toHaveLength(due ? 2 : 1);
      expect(s.extra().filter(key => key === '\r')).toHaveLength(!channel && due ? 1 : 0);
    },
  );
}

it('uses one deadline across a typed announcement, channel attachment and typed fallback', async () => {
  const s = await announced();
  const wire = s.open();
  await until(s.due);
  await s.scan();
  expect(wire.offers[0]?.content).toContain(s.id);
  await until(s.due + 895_000);
  wire.close();
  await advance(5000);
  await s.scan();
  expect(s.extra()).toEqual([]);
  await advance(30_000);
  await s.scan();
  expect(s.extra()).toEqual([expect.stringMatching(/Final reminder.*m1/u), '\r']);
  expect(s.repeats()).toMatchObject([
    { route: 'channel', changedRouteIds: [s.id] }, { route: 'typed', changedRouteIds: [s.id] },
  ]);
  expect(s.audit('nudge-channel-fallback')).toEqual([{ reason: 'feed-closed' }]);
});

it.each([true, false])('records a channel handoff once even after a late acknowledgement or read, enabled %s', async enabled => {
  const s = await announced(true, enabled);
  const wire = s.wire!;
  wire.auto = false;
  await until(s.due);
  await s.scan();
  await advance(200);
  if (enabled) wire.ack();
  await until(s.due + 900_000);
  setTimeout(() => { s.read(); if (enabled) wire.ack(); }, 500);
  await s.scan();
  expect(wire.offers).toHaveLength(enabled ? 3 : 1);
  expect(s.repeats()).toHaveLength(enabled ? 2 : 0);
  expect(s.audit('nudge')).toEqual([{ messageIds: [s.id], count: 1, channel: true }]);
  expect(JSON.stringify(s.repeats())).not.toContain('private message');
});

it('uses up a failed handoff without recording or retrying it', async () => {
  const s = await announced(true);
  s.wire!.fail = true;
  await until(s.due);
  await s.scan();
  await advance(65_000);
  await s.scan();
  expect(s.repeats()).toEqual([]);
  expect(s.extra()).toEqual([]);
  s.wire!.close();
  await until(s.due + 900_000);
  await s.scan();
  expect(s.extra()).toEqual([expect.stringMatching(/Final reminder.*m1/u), '\r']);
  await advance(1_000_000);
  await s.scan();
  expect(s.repeats()).toHaveLength(1);
});

it.each([1, -1])('uses elapsed time across a wall clock jump with sign %s', async sign => {
  const s = await announced(true);
  vi.setSystemTime(Date.now() + sign * 1_800_000);
  await s.scan();
  expect(s.repeats()).toHaveLength(0);
  await until(s.due);
  await s.scan();
  expect(s.repeats()).toHaveLength(1);
  vi.setSystemTime(Date.now() + sign * 1_800_000);
  await s.scan();
  expect(s.repeats()).toHaveLength(1);
  await until(s.due + 900_000);
  await s.scan();
  expect(s.repeats()).toHaveLength(2);
});

it.each([1, 4, 5])('serves fresh mail first across recipients and reserves a quarter of %i', async limit => {
  const d = station(false, 20);
  const wires: Channel[] = [];
  for (let i = 0; i < 6; i++) {
    const id = 's' + i;
    await d.add(id);
    wires.push(d.open(id));
    if (i < 5) d.send(id);
  }
  await d.scan();
  d.messaging.announceUnreadAgain = true;
  d.daemon['nudges'].setLimits(30_000, limit);
  await d.scan();
  await advance(125_000);
  const fresh = d.send('s5');
  const order: string[] = [];
  for (const wire of wires) {
    const send = wire.send.bind(wire);
    wire.send = data => { send(data); order.push(wire.offers.at(-1)!.content); };
  }
  await d.scan();
  expect(order[0]).toContain(fresh);
  expect(d.repeats().length).toBeLessThanOrEqual(Math.floor(limit * 3 / 4));
  if (limit === 1) return;
  expect(d.repeats().length).toBeGreaterThan(0);
  const later = d.send('s5');
  await advance(5000);
  await d.scan();
  expect(d.state(later)).toBe('nudged');
});

it('lists at most three due messages, excludes new mail and leaves supervision notices alone', async () => {
  const d = station();
  await d.add();
  const wire = d.open();
  const ids = Array.from({ length: 6 }, () => d.send());
  const notice = d.box.send('sender', 'recipient', 'question', undefined, {
    recipient: 'recipient', notice: { kind: 'prompt', phase: 'first', episode: 1, parentRevision: 1 },
  }).id;
  for (let i = 0; i < 4; i++) await d.scan();
  await advance(100_000);
  const later = d.send();
  await d.scan();
  await advance(30_000);
  await d.scan();
  await advance(31_000);
  await d.scan();
  expect(d.repeats().map(meta => meta?.messageIds)).toEqual([ids.slice(0, 3), ids.slice(3)]);
  for (const { content } of wire.offers.slice(-2)) {
    expect(content).not.toContain(notice);
    expect(content).not.toContain(later);
    expect(content.match(/\bm\d+\b/gu)).toHaveLength(3);
  }
});

it.each([false, true])('checks each eligible editor once and makes at most one mailbox pass, enabled %s', async enabled => {
  const d = station(enabled);
  const sessions = [await d.add('s1'), await d.add('s2')];
  for (const { session } of sessions) {
    d.open(session.id);
    d.send(session.id);
  }
  await d.scan();
  const messages = d.box['messages'];
  const passes = vi.spyOn(messages, Symbol.iterator);
  const filters = vi.spyOn(messages, 'filter');
  const reader = vi.spyOn(sessions[0]!.session['agentModule']!.nudge!, 'readiness');
  await d.scan();
  expect(passes.mock.calls.length + filters.mock.calls.length).toBe(enabled ? 1 : 0);
  expect(reader).toHaveBeenCalledTimes(enabled ? sessions.length : 0);
});

it('waits a whole idle minute after live enablement, even across a wall clock jump', async () => {
  const s = await announced(true, false);
  await until(s.due);
  s.messaging.announceUnreadAgain = true;
  const start = performance.now();
  await s.scan();
  vi.setSystemTime(Date.now() + 300_000);
  await until(start + 55_000);
  await s.scan();
  expect(s.repeats()).toEqual([]);
  await until(start + 60_001);
  await s.scan();
  expect(s.repeats()).toHaveLength(1);
});

it('cancels the entire selected line when one message is read during a split echo', async () => {
  const d = station();
  const s = await d.add();
  const ids = [d.send(), d.send()];
  await d.scan();
  await d.scan();
  expect(ids.map(d.state)).toEqual(['nudged', 'nudged']);
  s.echo(5000);
  await advance(120_000);
  await d.scan();
  const line = s.writes[2]!;
  expect(line).toContain(ids[0]);
  expect(line).toContain(ids[1]);
  s.line(line.slice(0, 30));
  await advance(500);
  s.read(true, 1);
  await advance(5000);
  await d.scan();
  expect(s.writes.slice(3)).toEqual(['\x15']);
  expect(ids.map(d.state)).toEqual(['read', 'nudged']);
  expect(d.repeats()).toHaveLength(1);
});

it('does not overspend when several typed input queues open together', async () => {
  const d = station(true);
  const sessions = [await d.add('s1'), await d.add('s2'), await d.add('s3'), await d.add('s4')];
  for (const { session } of sessions) d.send(session.id);
  await d.scan();
  await d.scan();
  d.daemon['nudges'].setLimits(30_000, 4);
  await advance(120_000);
  await d.scan();
  expect(d.repeats()).toHaveLength(3);
  expect(sessions.filter(s => s.writes[3] === '\r')).toHaveLength(3);
});

it('never treats a failed channel handoff as a receipt hold on later mail', async () => {
  const s = await announced(true);
  s.wire!.auto = false;
  await until(s.due);
  await s.scan();
  const later = s.send();
  s.wire!.auto = true;
  await s.scan();
  expect(s.state(later)).toBe('nudged');
  expect(s.audit('nudge')).toHaveLength(2);
  expect(s.repeats()).toHaveLength(1);
});

it('uses elapsed time for typed reminders when the wall clock runs backwards', async () => {
  const s = await announced();
  vi.setSystemTime(Date.now() - 3_600_000);
  await until(s.due);
  await s.scan();
  expect(s.extra()).toEqual([expect.stringContaining('Reminder'), '\r']);
  await s.scan();
  vi.setSystemTime(Date.now() - 3_600_000);
  await until(s.due + 900_000);
  await s.scan();
  expect(s.extra().slice(2)).toEqual([expect.stringContaining('Final reminder'), '\r']);
});

it('gives up the unsent reminder when fresh mail arrives before Enter', async () => {
  const s = await announced();
  await until(s.due);
  let fresh = '';
  setTimeout(() => { fresh = s.send(); }, 100);
  await s.scan();
  expect(s.extra()).toEqual([expect.stringContaining('Reminder'), '\x15']);
  s.echo(0, true);
  await until(s.due + 5000);
  await s.scan();
  expect(s.extra().slice(2)).toEqual([expect.stringContaining(fresh), '\r']);
  expect(s.state(fresh)).toBe('nudged');
  expect(s.state(s.id)).toBe('nudged');
});
