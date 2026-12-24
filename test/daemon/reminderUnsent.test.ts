import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import type { WebSocket } from 'ws';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { NULL_LOGGER } from '../../src/core/types.js';
import type { Auditor } from '../../src/daemon/audit.js';
import { Daemon } from '../../src/daemon/server.js';
import { claudeTurn } from '../integration/nudge-frame.js';
import { recordedSession } from '../integration/recorded-nudge.js';

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const until = (time: number) => advance(Math.max(0, time - performance.now()));
async function flushInput() { for (let i = 0; i < 80; i++) await Promise.resolve(); }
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

function station(announceUnreadAgain = true, nudgesPerMinute = 20, agent: 'claude' | 'codex' = 'claude') {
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
    const f = recordedSession(agent, undefined, { activeMailIds: daemon['manager']['activeMailIds'] });
    Object.assign(f.session, { id });
    daemon['manager']['sessions'].set(id, f.session);
    box.register({ kind: 'session', id, name: id });
    f.paint(agent === 'claude' ? 'reasoning/claude-answered' : 'reasoning/codex-answered');
    if (agent === 'codex') f.bytes('\x1b[98;3H');
    await run(f.settle());
    const read = (markRead = true, limit?: number) => {
      const ids = box.inbox(id, { markRead, limit }).map(m => m.id);
      f.session.noteInboxRead(ids, markRead ? undefined : late => { box.markNudged(late); });
    };
    const transcript: string[] = [];
    let draft = '';
    let echoMs = 0;
    let peek = true;
    let echoRevision = 0;
    const draw = (text: string) => {
      draft = text;
      if (agent === 'claude') f.line(text);
      else f.bytes('\x1b[98;3H\x1b[0m\x1b[K' + text);
    };
    const idle = () => {
      f.paint(agent === 'claude' ? 'reasoning/claude-answered' : 'reasoning/codex-answered');
      if (agent === 'codex') f.bytes('\x1b[98;3H');
      else transcript.forEach((line, index) => {
        f.bytes('\x1b7\x1b[' + (7 + index) + ';1H\x1b[2K' + claudeTurn(line) + '\x1b8');
      });
    };
    f.observed.write = data => {
      if (data === '\r') {
        transcript.push(draft);
        draft = '';
        idle();
        if (peek) queueMicrotask(() => read(false));
      } else if (data === '\x15') {
        echoRevision++;
        if (agent === 'codex') { draft = ''; idle(); }
        else draw('');
      }
      else if (echoMs && data.startsWith('[ShellPuppet]')) {
        const revision = echoRevision;
        setTimeout(() => { if (revision === echoRevision) draw(data); }, echoMs);
      }
      else draw(draft + data);
    };
    return { ...f, read, idle, draw, transcript, draft: () => draft,
      echo(delay: number, confirm = false) { echoMs = delay; peek = confirm; } };
  };
  return { messaging, daemon, box, send, scan, state, audit, repeats, open, add };
}

async function announced(channel = false, enabled = true, agent: 'claude' | 'codex' = 'claude') {
  const d = station(enabled, 20, agent);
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

// P1: split echo of the reminder body, original prompt row still on screen.
it('P1 split echo still submits exactly once and a later viewer key stays alone', async () => {
  const s = await announced();
  s.echo(600_000);
  await until(s.due);
  await s.scan();
  const line = s.extra()[0]!;
  expect(line).toContain('Reminder');
  // Paint only a prefix first, then the rest: the painting branch must not Enter early.
  s.line(line.slice(0, 30));
  await advance(1000);
  expect(s.extra()).not.toContain('\r');
  s.line(line);
  await advance(5000);
  await s.scan();
  expect(s.extra()).toEqual([line, '\r']);
  await run(s.session.write('x', { humanInput: true }));
  expect(s.draft()).toBe('x');
  expect(s.repeats()).toHaveLength(1);
});

// P2: viewer character while the reminder body is pasted but not yet echoed.
it('P2 viewer key during the paste window clears our line and is never joined', async () => {
  const s = await announced();
  s.echo(5000);
  await until(s.due);
  await s.scan();
  expect(s.extra()[0]).toContain('Reminder');
  await advance(1000);
  await run(s.session.write('x', { humanInput: true }));
  await advance(35_000);
  await s.scan();
  expect(s.extra()).toEqual([expect.stringContaining('Reminder'), '\x15', 'x']);
  expect(s.draft()).toBe('x');
  expect(s.transcript.join('\n')).not.toContain('Reminder');
});

// P3: viewer Enter during the paste window must not submit the reminder.
it('P3 viewer Enter during the paste window does not submit our line', async () => {
  const s = await announced();
  s.echo(5000);
  await until(s.due);
  await s.scan();
  await advance(1000);
  await run(s.session.write('\r', { humanInput: true }));
  await advance(35_000);
  await s.scan();
  expect(s.extra()).toEqual([expect.stringContaining('Reminder'), '\x15', '\r']);
  expect(s.transcript.join('\n')).not.toContain('Reminder');
});

// P4: a busy screen seen only inside the queued writer must not eat the first reminder.
it('P4 transient busy inside the input queue leaves the first reminder deliverable', async () => {
  const s = await announced();
  await until(s.due);
  s.session['writeChain'] = new Promise(resolve => setTimeout(resolve, 800));
  setTimeout(() => { s.paint('reasoning/claude-thinking'); }, 250);
  await s.scan();
  expect(s.extra()).toEqual([]);
  s.idle();
  await advance(65_000);
  await s.scan();
  await advance(65_000);
  await s.scan();
  expect(s.extra()[0]).toContain('Reminder');
  expect(s.extra()[0]).not.toContain('Final');
});

// P5: a question arriving during the paste window: no Enter, and the paste must not stick.
it('P5 question during the paste window blocks Enter and leaves nothing stuck', async () => {
  const s = await announced();
  s.echo(5000);
  await until(s.due);
  await s.scan();
  expect(s.extra()[0]).toContain('Reminder');
  await advance(100);
  s.bytes('\x1b[2J\x1b[H? Allow this action? (Use arrow keys)\r\n> Allow\r\n  Cancel');
  await advance(35_000);
  await s.scan();
  expect(s.extra()).not.toContain('\r');
  s.idle();
  s.line(s.extra()[0]!);
  await advance(5000);
  await s.scan();
  expect(s.extra()).toEqual([expect.stringContaining('Reminder'), '\x15']);
  expect(s.session.mailReminder.unsent).toBe(false);
});

// P6: fresh typed and channel delivery must be byte- and audit-identical on and off.
it.each([false, true])('P6 fresh typed mail is identical with reminders enabled %s', async enabled => {
  const s = await announced(false, enabled);
  const fresh = s.send();
  s.echo(0, true);
  await advance(31_000);
  await s.scan();
  expect(s.extra().slice(-2)).toEqual([expect.stringContaining(fresh), '\r']);
  expect(s.audit('nudge').at(-1)).toEqual({ messageIds: [fresh], count: 1 });
});

it.each([false, true])('P6 fresh channel mail is identical with reminders enabled %s', async enabled => {
  const s = await announced(true, enabled);
  const fresh = s.send();
  await s.scan();
  expect(s.wire!.offers.at(-1)?.content).toContain(fresh);
  expect(s.audit('nudge').at(-1)).toEqual({ messageIds: [fresh], count: 1, channel: true });
});

// P8: a schedule coming due during the paste window must wait, not overwrite or be lost.
it('P8 a due schedule waits behind an unsent reminder and is delivered after', async () => {
  const s = await announced();
  s.echo(5000);
  await until(s.due);
  await s.scan();
  expect(s.extra()[0]).toContain('Reminder');
  const outcome = await run(s.daemon['deliverScheduled'](
    { name: 'notice', session: 'recipient', message: 'scheduled body', enabled: true, whenBusy: 'skip', cron: '* * * * *' },
    () => true), 10_000);
  expect(outcome).toMatchObject({ outcome: 'skipped', reason: 'quiet' });
  expect(s.extra()).toEqual([expect.stringContaining('Reminder'), '\x15']);
  await advance(65_000);
  const later = await run(s.daemon['deliverScheduled'](
    { name: 'notice', session: 'recipient', message: 'scheduled body', enabled: true, whenBusy: 'skip', cron: '* * * * *' },
    () => true), 10_000);
  expect(later.outcome).toBe('sent');
  expect(s.extra()).toEqual([expect.stringContaining('Reminder'), '\x15', 'scheduled body', '\r']);
});

// P7: cost counts at 40 idle sessions with a full mailbox (480 nudged messages).
it('P7 scan cost counts with 40 idle sessions and 480 unread messages', async () => {
  const d = station(true);
  const sessions = [];
  for (let i = 0; i < 40; i++) sessions.push(await d.add('s' + i));
  const ids: string[] = [];
  for (let i = 0; i < 40; i++) for (let j = 0; j < 12; j++) ids.push(d.send('s' + i));
  d.box.markNudged(ids);
  const messages = d.box['messages'] as unknown[];
  const passes = vi.spyOn(messages, Symbol.iterator);
  const nudge = sessions[0]!.session['agentModule']!.nudge!;
  const original = nudge.readiness.bind(nudge);
  let readinessCalls = 0;
  nudge.readiness = ((...args: unknown[]) => { readinessCalls++; return (original as (...a: unknown[]) => unknown)(...args); }) as typeof nudge.readiness;
  for (let i = 0; i < 50; i++) d.box.unreadReminders();
  d.daemon['remindUnread']();
  nudge.readiness = original;
  expect(passes.mock.calls.length - 50).toBe(1);
  expect(sessions).toHaveLength(40);
  expect(readinessCalls).toBeLessThanOrEqual(80);
});

it.each(['claude', 'codex'] as const)('clears an unseen %s reminder before each viewer frame', async agent => {
  for (const frame of ['x', '\r', '\x03', 'pasted text']) {
    for (const enabled of [true, false]) {
      const s = await announced(false, enabled, agent);
      s.echo(5000);
      await until(s.due);
      await s.scan();
      const line = enabled ? s.extra()[0]! : undefined;
      await advance(1000);
      await run(s.session.write(frame, { humanInput: true }));
      expect(s.extra()).toEqual(enabled ? [line, '\x15', frame] : [frame]);
      expect(s.repeats()).toHaveLength(enabled ? 1 : 0);
    }
  }
});

it.each(['claude', 'codex'] as const)('keeps typed text separate in %s with every submit choice', async agent => {
  for (const submit of ['on', 'off', 'omitted'] as const) {
  for (const enabled of [true, false]) {
    const s = await announced(false, enabled, agent);
    s.echo(5000);
    await until(s.due);
    await s.scan();
    await advance(1000);
    const options = submit === 'omitted' ? {} : { submitMode: submit };
    await run(s.session.writeWithResult('typed text', options), 10_000);
    const prefix: unknown[] = enabled ? [expect.stringContaining('Reminder'), '\x15'] : [];
    expect(s.extra()).toEqual([...prefix, 'typed text', ...(submit === 'on' ? ['\r'] : [])]);
  }
  }
});

it.each(['claude', 'codex'] as const)('settles an unseen %s reminder on read, withdrawal, disable and exit', async agent => {
  for (const action of ['read', 'withdraw', 'disable', 'end'] as const) {
  for (const enabled of [true, false]) {
    const s = await announced(false, enabled, agent);
    s.echo(5000);
    await until(s.due);
    await s.scan();
    if (action === 'read') s.read();
    if (action === 'withdraw') {
      const message = (s.box['messages'] as { id: string; state: string }[]).find(item => item.id === s.id)!;
      message.state = 'withdrawn';
    }
    if (action === 'disable') s.messaging.announceUnreadAgain = false;
    if (action === 'end') s.exit();
    await advance(35_000);
    await s.scan();
    expect(s.extra()).toEqual(enabled ? [expect.stringContaining('Reminder'),
      ...(action === 'end' ? [] : ['\x15'])] : []);
    expect(s.repeats()).toHaveLength(enabled ? 1 : 0);
  }
  }
});

it('allows one reminder with a limit of one after a quiet minute', async () => {
  const s = await announced();
  s.daemon['nudges'].setLimits(30_000, 1);
  await until(s.due);
  await s.scan();
  expect(s.extra()).toEqual([expect.stringContaining('Reminder'), '\r']);
  expect(s.repeats()).toHaveLength(1);
});

it.each(['claude', 'codex'] as const)('keeps fresh mail separate from an unseen %s reminder', async agent => {
  for (const enabled of [true, false]) {
    const s = await announced(false, enabled, agent);
    s.echo(5000);
    await until(s.due);
    await s.scan();
    await advance(1000);
    s.echo(0, true);
    const fresh = s.send();
    await advance(31_000);
    await s.scan();
    const prefix: unknown[] = enabled ? [expect.stringContaining('Reminder'), '\x15'] : [];
    expect(s.extra()).toEqual([...prefix,
      expect.stringContaining(fresh), '\r']);
  }
});

it.each(['claude', 'codex'] as const)('keeps a due schedule separate from an unseen %s reminder', async agent => {
  for (const enabled of [true, false]) {
    const s = await announced(false, enabled, agent);
    s.echo(5000);
    await until(s.due);
    await s.scan();
    const schedule = { name: 'notice', session: 'recipient', message: 'scheduled body',
      enabled: true, whenBusy: 'skip' as const, cron: '* * * * *' };
    const first = await run(s.daemon['deliverScheduled'](schedule, () => true), 10_000);
    if (enabled) {
      expect(first.outcome).toBe('skipped');
      expect(s.extra()).toEqual([expect.stringContaining('Reminder'), '\x15']);
      await advance(65_000);
      const later = await run(s.daemon['deliverScheduled'](schedule, () => true), 10_000);
      expect(later.outcome).toBe('sent');
    } else expect(first.outcome).toBe('sent');
    const prefix: unknown[] = enabled ? [expect.stringContaining('Reminder'), '\x15'] : [];
    expect(s.extra()).toEqual([...prefix,
      'scheduled body', '\r']);
  }
});

it.each(['claude', 'codex'] as const)('clears an unseen %s reminder after a question closes', async agent => {
  for (const enabled of [true, false]) {
    const s = await announced(false, enabled, agent);
    s.echo(5000);
    await until(s.due);
    await s.scan();
    const line = enabled ? s.extra()[0]! : '';
    s.bytes('\x1b[2J\x1b[H? Allow this action? (Use arrow keys)\r\n> Allow\r\n  Cancel');
    await advance(35_000);
    s.idle();
    if (enabled) s.draw(line);
    await advance(5000);
    await s.scan();
    expect(s.extra()).toEqual(enabled ? [line, '\x15'] : []);
    expect(s.session.mailReminder.unsent).toBe(false);
  }
});

it.each(['claude', 'codex'] as const)('lets a viewer answer a question over an unseen %s reminder', async agent => {
  for (const enabled of [true, false]) {
    const s = await announced(false, enabled, agent);
    s.echo(5000);
    await until(s.due);
    await s.scan();
    const line = enabled ? s.extra()[0]! : '';
    s.bytes('\x1b[2J\x1b[H? Allow this action? (Use arrow keys)\r\n> Allow\r\n  Cancel');
    await advance(0);
    await run(s.session.write('x', { humanInput: true }));
    expect(s.extra()).toEqual(enabled ? [line, 'x'] : ['x']);
    s.idle();
    if (enabled) s.draw(line);
    await advance(35_000);
    await s.scan();
    expect(s.extra()).toEqual(enabled ? [line, 'x', '\x15'] : ['x']);
  }
});

it.each(['claude', 'codex'] as const)('writes every viewer frame over an undrawn %s reminder immediately', async agent => {
  for (const enabled of [true, false]) {
    for (const frame of ['x', '\r', '\x03', '\x1b[200~pasted\x1b[201~', '\x1b[A']) {
      const s = await announced(false, enabled, agent);
      s.echo(600_000);
      await until(s.due);
      await s.scan();
      if (enabled) {
        s.paint(agent === 'claude' ? 'reasoning/claude-thinking' : 'reasoning/codex-working');
        await flushInput();
      }
      const started = performance.now();
      if (frame === '\x1b[A') void s.session.writeBinary(Buffer.from(frame, 'latin1'));
      else void s.session.write(frame, { humanInput: true });
      await flushInput();
      expect(performance.now()).toBe(started);
      expect(s.extra()).toEqual(enabled ? [expect.stringContaining('Reminder'), '\x15', frame] : [frame]);
    }
  }
});

it.each(['claude', 'codex'] as const)('writes a burst of %s viewer keys with one immediate clear', async agent => {
  for (const enabled of [true, false]) {
    const s = await announced(false, enabled, agent);
    s.echo(600_000);
    await until(s.due);
    await s.scan();
    const keys = ['a', 'b', '\r', '\x03'];
    const started = performance.now();
    const writes = keys.map(key => s.session.write(key, { humanInput: true }));
    await flushInput();
    expect(performance.now()).toBe(started);
    expect(s.extra()).toEqual(enabled ? [expect.stringContaining('Reminder'), '\x15', ...keys] : keys);
    if (!enabled) await Promise.all(writes);
  }
});

it.each(['claude', 'codex'] as const)('sends a %s question answer immediately over an undrawn reminder', async agent => {
  for (const enabled of [true, false]) {
    const s = await announced(false, enabled, agent);
    s.echo(600_000);
    await until(s.due);
    await s.scan();
    s.bytes('\x1b[2J\x1b[H? Allow this action? (Use arrow keys)\r\n> Allow\r\n  Cancel');
    await advance(0);
    await flushInput();
    const started = performance.now();
    void s.session.write('x', { humanInput: true });
    await flushInput();
    expect(performance.now()).toBe(started);
    expect(s.extra()).toEqual(enabled ? [expect.stringContaining('Reminder'), 'x'] : ['x']);
  }
});

it.each(['schedule', 'typed', 'fresh'] as const)('gives a viewer key priority over a waiting %s writer', async source => {
  for (const agent of ['claude', 'codex'] as const) {
    for (const enabled of [true, false]) {
      const s = await announced(false, enabled, agent);
      s.echo(600_000);
      await until(s.due);
      await s.scan();
      let pending: Promise<unknown>;
      if (source === 'schedule') pending = s.daemon['deliverScheduled'](
        { name: 'notice', session: 'recipient', message: 'scheduled body', enabled: true,
          whenBusy: 'skip', cron: '* * * * *' }, () => true);
      else if (source === 'typed') pending = s.session.writeWithResult('typed body', { submitMode: 'on' });
      else { s.send(); pending = s.daemon['scanForPromptStalls'](); }
      let settled = false;
      void pending.then(() => { settled = true; });
      await flushInput();
      if (enabled) expect(settled).toBe(false);
      const started = performance.now();
      void s.session.write('x', { humanInput: true });
      await flushInput();
      expect(performance.now()).toBe(started);
      expect(s.extra().filter((value: string) => value === 'x')).toEqual(['x']);
      if (enabled) {
        expect(s.extra()).toEqual([expect.stringContaining('Reminder'), '\x15', 'x']);
        expect(settled).toBe(true);
        const result = await pending;
        if (source === 'schedule') expect(result).toMatchObject({ outcome: 'skipped' });
        if (source === 'typed') expect(result).toMatchObject({ inputBytes: 0,
          writeWithheld: 'other-input-arrived' });
      }
      if (!enabled) await pending;
    }
  }
});

it.each(['claude', 'codex'] as const)('leaves displaced %s reminder input to the viewer', async agent => {
  for (const change of ['revision', 'draft'] as const) {
    for (const enabled of [true, false]) {
      const s = await announced(false, enabled, agent);
      s.echo(600_000);
      await until(s.due);
      await s.scan();
      if (change === 'revision') await s.session.write('\x1b[I', { terminalReport: true });
      else {
        if (agent === 'codex') {
          s.paint('reasoning/codex-prompt-typed');
          await run(s.session.snapshot(), 10);
          const rows = s.session['nudgeView']().rows;
          const at = rows.map(row => row.startsWith('› ')).lastIndexOf(true);
          s.bytes(`\x1b[${String(at + 1)};3H`);
        } else s.draw('my draft');
        await run(s.session.snapshot(), 10);
      }
      const started = performance.now();
      void s.session.write('x', { humanInput: true });
      await flushInput();
      expect(performance.now()).toBe(started);
      const prefix: unknown[] = enabled ? [expect.stringContaining('Reminder')] : [];
      expect(s.extra()).toEqual([...prefix, ...(change === 'revision' ? ['\x1b[I'] : []), 'x']);
    }
  }
});
