import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import type { WebSocket } from 'ws';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { NULL_LOGGER } from '../../src/core/types.js';
import type { Auditor } from '../../src/daemon/audit.js';
import { Daemon } from '../../src/daemon/server.js';
import { claudeLivePanel } from '../fixtures/claudePlanPanel.js';
import { barFrame, colours } from '../fixtures/opencodeMimoFrames.js';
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
  const add = async (id = 'recipient', size?: { cols: number; rows: number }) => {
    const f = recordedSession(agent, size, { activeMailIds: daemon['manager']['activeMailIds'] });
    Object.assign(f.session, { id });
    daemon['manager']['sessions'].set(id, f.session);
    box.register({ kind: 'session', id, name: id });
    f.paint(agent === 'claude' ? 'reasoning/claude-answered' : 'reasoning/codex-answered');
    if (agent === 'codex' && !size) f.bytes('\x1b[98;3H');
    if (size) await run(f.session.snapshot(), 10);
    else await run(f.settle());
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
      else if (size) f.bytes(ruledCodex(text));
      else f.bytes('\x1b[98;3H\x1b[0m\x1b[K' + text);
    };
    const idle = () => {
      if (size) { f.bytes(ruledCodex()); return; }
      f.paint(agent === 'claude' ? 'reasoning/claude-answered' : 'reasoning/codex-answered');
      if (agent === 'codex') f.bytes(`\x1b[${size ? 4 : 98};3H`);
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

type IdleScreen = 'claude placeholder' | 'claude suggestion' | 'codex ruled placeholder' | 'claude empty';
const idleScreens: IdleScreen[] = ['claude placeholder', 'claude suggestion', 'codex ruled placeholder', 'claude empty'];
const dim = (value: string) => `\x1b[2m${value}\x1b[0m`;

function ruledCodex(draft = '') {
  const rule = '\x1b[38;2;128;128;128m' + '─'.repeat(120) + '\x1b[0m';
  return '\x1b[2J\x1b[H' + [
    '› A request', dim('▸ Worked for 7s'), rule,
    draft ? '› ' + draft : '› ' + dim('Ask Codex to do anything'),
    rule, '  GPT-6 low · Context 99% left · weekly 76% left', '  1 monitor',
  ].join('\r\n') + `\x1b[4;${3 + draft.length}H`;
}

async function pendingOn(screen: IdleScreen) {
  const codex = screen === 'codex ruled placeholder';
  const d = station(true, 20, codex ? 'codex' : 'claude');
  const f = await d.add('recipient', codex ? { cols: 120, rows: 24 } : undefined);
  const id = d.send();
  d.box.markNudged([id]);
  const due = performance.now() + 120_000;
  if (codex) f.bytes(ruledCodex());
  else if (screen !== 'claude empty') {
    const suggestion = claudeLivePanel(120, 'suggestion').ansi;
    f.bytes(screen === 'claude placeholder'
      ? suggestion.replace('Consider planting herbs next', 'Try "write a test for <filepath>"') : suggestion);
  }
  await run(f.session.snapshot(), 10);
  await d.scan();
  f.echo(600_000);
  await until(due);
  await d.scan();
  expect(f.writes[0]).toContain('Reminder');
  return { ...d, ...f, id, reminder: f.writes[0]!, extra: () => f.writes };
}

const personFrames = [
  ['letter', ['x']], ['Enter', ['\r']], ['Ctrl+C', ['\x03']],
  ['arrow', ['\x1b[A']], ['split paste', ['\x1b[200~pas', 'ted\x1b[201~']],
  ['burst', ['a', 'b', '\r']],
] as const;
const personCases = idleScreens.flatMap(screen => personFrames.map(([name, bytes]) => ({ screen, name, bytes })));

it.each(personCases)('clears a pending reminder before $name on $screen', async ({ screen, name, bytes }) => {
  const s = await pendingOn(screen);
  const started = performance.now();
  for (const frame of bytes) {
    if (name === 'arrow') void s.session.writeBinary(Buffer.from(frame, 'latin1'));
    else void s.session.write(frame, { humanInput: true });
  }
  await flushInput();
  expect(performance.now()).toBe(started);
  expect(s.extra()).toEqual([s.reminder, '\x15', ...bytes]);
});

const automaticCases = idleScreens.flatMap(screen =>
  (['schedule', 'typed', 'fresh'] as const).map(source => ({ screen, source })));

it.each(automaticCases)('keeps $source separate from a pending reminder on $screen', async ({ screen, source }) => {
  const s = await pendingOn(screen);
  if (source === 'schedule') {
    const schedule = { name: 'notice', session: 'recipient', message: 'scheduled body',
      enabled: true, whenBusy: 'skip' as const, cron: '* * * * *' };
    const first = await run(s.daemon['deliverScheduled'](schedule, () => true), 10_000);
    expect(first.outcome).toBe('skipped');
    expect(s.extra()).toEqual([s.reminder, '\x15']);
    s.echo(0, true);
    await advance(65_000);
    const later = await run(s.daemon['deliverScheduled'](schedule, () => true), 10_000);
    expect(later.outcome).toBe('sent');
    expect(s.extra()).toEqual([s.reminder, '\x15', 'scheduled body', '\r']);
  } else if (source === 'typed') {
    s.echo(0, true);
    const result = await run(s.session.writeWithResult('typed body', { submitMode: 'on' }), 10_000);
    expect(result.submitted).toBe(true);
    expect(s.extra()).toEqual([s.reminder, '\x15', 'typed body', '\r']);
  } else {
    s.echo(0, true);
    const fresh = s.send();
    await advance(31_000);
    await s.scan();
    expect(s.extra()).toEqual([s.reminder, '\x15', expect.stringContaining(fresh), '\r']);
    expect(s.state(fresh)).toBe('nudged');
  }
});

const cancelCases = idleScreens.flatMap(screen =>
  (['read', 'withdraw', 'disable', 'expiry'] as const).map(action => ({ screen, action })));

it.each(cancelCases)('settles $action on $screen before a later Enter', async ({ screen, action }) => {
  const s = await pendingOn(screen);
  if (action === 'read') s.read();
  else if (action === 'withdraw') {
    const message = (s.box['messages'] as { id: string; state: string }[]).find(item => item.id === s.id)!;
    message.state = 'withdrawn';
  } else if (action === 'disable') s.messaging.announceUnreadAgain = false;
  await advance(35_000);
  await s.scan();
  expect(s.extra()).toEqual([s.reminder, '\x15']);
  expect(s.session.mailReminder.unsent).toBe(false);
  void s.session.write('\r', { humanInput: true });
  await flushInput();
  expect(s.extra()).toEqual([s.reminder, '\x15', '\r']);
});

it.each(idleScreens)('clears after a question closes onto %s', async screen => {
  const s = await pendingOn(screen);
  s.bytes(screen === 'codex ruled placeholder'
    ? '\x1b[2J\x1b[H  Would you like to run the following command?\r\n› 1. Yes, proceed (y)\r\n  2. No (esc)\r\n  Press enter to confirm'
    : '\x1b[2J\x1b[H? Allow this action? (Use arrow keys)\r\n> Allow\r\n  Cancel');
  s.observed.write = () => {};
  await advance(0);
  await run(s.session.write('\x1b[B', { humanInput: true }), 10);
  await run(s.session.write('x', { humanInput: true }), 10);
  if (screen === 'codex ruled placeholder') s.bytes(ruledCodex());
  else if (screen !== 'claude empty') {
    const suggestion = claudeLivePanel(120, 'suggestion').ansi;
    s.bytes(screen === 'claude placeholder'
      ? suggestion.replace('Consider planting herbs next', 'Try "write a test for <filepath>"') : suggestion);
  } else s.idle();
  await run(s.session.snapshot(), 10);
  void s.session.write('\r', { humanInput: true });
  await flushInput();
  expect(s.extra()).toEqual([s.reminder, '\x1b[B', 'x', '\x15', '\r']);
});

it.each(['partly', 'fully'] as const)('keeps person input separate from a %s drawn reminder over a Claude placeholder', async extent => {
  const s = await pendingOn('claude placeholder');
  s.line(extent === 'partly' ? s.reminder.slice(0, 30) : s.reminder);
  await run(s.session.snapshot(), 10);
  void s.session.write('x', { humanInput: true });
  await flushInput();
  expect(s.extra()).toEqual(extent === 'partly' ? [s.reminder, '\x15', 'x'] : [s.reminder, '\r', 'x']);
});

it('keeps a Claude draft behind an open plan panel', async () => {
  const s = await pendingOn('claude placeholder');
  s.bytes(claudeLivePanel(120, 'draft', 'my draft').ansi);
  await run(s.session.snapshot(), 10);
  void s.session.write('x', { humanInput: true });
  await flushInput();
  expect(s.extra()).toEqual([s.reminder, 'x']);
});

it('protects a Codex ruled draft', async () => {
  const s = await pendingOn('codex ruled placeholder');
  s.bytes(ruledCodex('my draft'));
  await run(s.session.snapshot(), 10);
  void s.session.write('x', { humanInput: true });
  await flushInput();
  expect(s.extra()).toEqual([s.reminder, 'x']);
});

it('protects a real Claude draft without a panel', async () => {
  const s = await pendingOn('claude empty');
  s.draw('my draft');
  await run(s.session.snapshot(), 10);
  void s.session.write('x', { humanInput: true });
  await flushInput();
  expect(s.extra()).toEqual([s.reminder, 'x']);
});

function busyEditor(s: Awaited<ReturnType<typeof pendingOn>>, draft?: string) {
  if (s.session.agent === 'codex') {
    s.bytes(ruledCodex(draft).replace('▸ Worked for 7s', '• Working (3s • esc to interrupt)'));
  } else {
    if (draft) {
      s.bytes(claudeLivePanel(120, 'suggestion').ansi);
      s.bytes('\x1b[31;1H\x1b[2K❯\u00a0' + draft);
    }
    s.bytes('\x1b[6;1H✻ Thinking… (3s · 20 tokens · esc to interrupt)');
    s.bytes(`\x1b[31;${draft ? 3 + draft.length : 3}H`);
  }
}

it.each(['claude placeholder', 'codex ruled placeholder'] as const)(
  'keeps restored text during a %s turn through a letter, Enter and Ctrl+C', async screen => {
    for (const frame of ['x', '\r', '\x03']) {
      const s = await pendingOn(screen);
      busyEditor(s, 'my restored draft');
      await run(s.session.snapshot(), 10);
      const view = s.session['nudgeView']();
      if (screen === 'claude placeholder') expect(s.session['agentModule']?.nudge?.readiness(view)).toBe('busy');
      expect(s.session['agentModule']?.nudge?.readiness({ ...view, whenBusy: 'queue' })).toBe('draft');
      void s.session.write(frame, { humanInput: true });
      await flushInput();
      expect(s.extra()).toEqual([s.reminder, frame]);
    }
  });

it.each(['claude placeholder', 'codex ruled placeholder'] as const)(
  'preserves restored text with an automatic writer waiting on %s', async screen => {
    const s = await pendingOn(screen);
    busyEditor(s, 'my restored draft');
    await run(s.session.snapshot(), 10);
    const pending = s.daemon['deliverScheduled']({ name: 'notice', session: 'recipient',
      message: 'scheduled body', enabled: true, whenBusy: 'skip', cron: '* * * * *' }, () => true);
    await flushInput();
    void s.session.write('x', { humanInput: true });
    await flushInput();
    expect(s.extra()).toEqual([s.reminder, 'x']);
    await run(pending, 10_000);
    expect(s.extra()).toEqual([s.reminder, 'x']);
  });

it.each(['claude placeholder', 'codex ruled placeholder'] as const)(
  'clears a reminder once over a busy %s hint', async screen => {
    const s = await pendingOn(screen);
    busyEditor(s);
    await run(s.session.snapshot(), 10);
    void s.session.write('x', { humanInput: true });
    await flushInput();
    expect(s.extra()).toEqual([s.reminder, '\x15', 'x']);
  });

it('clears an unseen reminder over an unruled Codex placeholder', async () => {
  const s = await announced(false, true, 'codex');
  s.echo(600_000);
  await until(s.due);
  await s.scan();
  void s.session.write('x', { humanInput: true });
  await flushInput();
  expect(s.extra()).toEqual([expect.stringContaining('Reminder'), '\x15', 'x']);
});

it('writes the person’s bytes when the reminder reader throws', async () => {
  const s = await pendingOn('claude placeholder');
  const reader = s.session['agentModule']!.nudge!;
  const readiness = vi.spyOn(reader, 'readiness').mockImplementationOnce(view => {
    expect(view.whenBusy).toBe('queue');
    throw new Error('reader failed');
  });
  try {
    await run(s.session.write('x', { humanInput: true }), 10);
  } finally {
    readiness.mockRestore();
  }
  expect(s.extra()).toEqual([s.reminder, 'x']);
  expect(s.session.mailReminder.unsent).toBe(false);
});

const recordedBusyEditors = [
  ['Claude Code', 'claude', 'reasoning/claude-thinking'],
  ['Codex', 'codex', 'reasoning/codex-working'],
  ['Hermes', 'hermes', 'hermes/busy'],
  ['Qoder', 'qoder', 'reasoning/qoder-working'],
  ['Muse', 'muse', 'reasoning/muse-busy-first'],
  ['OpenCode', 'opencode', 'reasoning/opencode-thinking'],
  ['MiMo', 'mimo', 'reasoning/mimo-working'],
  ['Grok', 'grok', 'reasoning/grok-thinking'],
  ['Antigravity', 'agy', 'reasoning/agy-thinking'],
] as const;

it.each(recordedBusyEditors)('does not mistake the recorded %s busy hint for a draft',
  async (_name, agent, screen) => {
    const f = recordedSession(agent);
    f.paint(screen);
    await run(f.session.snapshot(), 10);
    const view = f.session['nudgeView']();
    expect(f.session['agentModule']?.nudge?.readiness({ ...view, whenBusy: 'queue' })).not.toBe('draft');
    expect(f.session.mailReminder['terminal'].displaced('reminder probe')).toBe(false);
  });

it('recognises a typed Qoder reply on its recorded busy screen', async () => {
  const f = recordedSession('qoder', { cols: 194, rows: 101 });
  f.paint('reasoning/qoder-working');
  await run(f.session.snapshot(), 10);
  const rows = f.session['nudgeView']().rows;
  const at = rows.map(row => row.startsWith(' > ')).lastIndexOf(true);
  expect(at).toBeGreaterThan(0);
  f.bytes(`\x1b[${at + 1};4H\x1b[K\x1b[38;2;238;238;235mmy draft\x1b[0m\x1b[?25h`);
  await run(f.session.snapshot(), 10);
  const view = f.session['nudgeView']();
  expect(f.session['agentModule']?.nudge?.readiness({ ...view, whenBusy: 'queue' })).toBe('busy');
  expect(f.session['agentModule']?.nudge?.readiness({ ...view, whenBusy: 'queue',
    reminderDisplacement: true })).toBe('draft');
  expect(f.session.mailReminder['terminal'].displaced('reminder probe')).toBe(true);
});

it('recognises a typed reply on the recorded unruled Codex busy screen', async () => {
  const f = recordedSession('codex');
  f.paint('reasoning/codex-working');
  await run(f.session.snapshot(), 10);
  const rows = f.session['nudgeView']().rows;
  const at = rows.map(row => row.startsWith('› ')).lastIndexOf(true);
  expect(at).toBeGreaterThan(0);
  f.bytes(`\x1b[${at + 1};1H\x1b[2K› my restored draft\x1b[${at + 1};20H`);
  await run(f.session.snapshot(), 10);
  const view = f.session['nudgeView']();
  expect(f.session['agentModule']?.nudge?.readiness({ ...view, whenBusy: 'queue' })).toBe('draft');
  expect(f.session.mailReminder['terminal'].displaced('reminder probe')).toBe(true);
});

it('recognises a wrapped unruled Codex reply during a turn', async () => {
  const f = recordedSession('codex', { cols: 80, rows: 24 });
  const rows = ['› A request', '• Working (3s • esc to interrupt)',
    '› my restored draft', '  continued text', '',
    '  GPT-6 low · Context 99% left · weekly 76% left', '  ? for shortcuts'];
  f.bytes('\x1b[2J\x1b[H' + rows.join('\r\n') + '\x1b[4;17H');
  await run(f.session.snapshot(), 10);
  const view = f.session['nudgeView']();
  expect(f.session['agentModule']?.nudge?.readiness({ ...view, whenBusy: 'queue' })).toBe('busy');
  expect(f.session['agentModule']?.nudge?.readiness({ ...view, whenBusy: 'queue',
    reminderDisplacement: true })).toBe('draft');
  expect(f.session.mailReminder['terminal'].displaced('reminder probe')).toBe(true);
});

it('does not mistake MiMo grey hint ink during a turn for typed text', async () => {
  const f = recordedSession('mimo', { cols: 155, rows: 24 });
  f.bytes(barFrame('mimo', { cols: 155, body: 'Review the notebook',
    bodyInk: colours.grey, x: 5, busy: true }).bytes);
  await run(f.session.snapshot(), 10);
  const view = f.session['nudgeView']();
  expect(f.session['agentModule']?.nudge?.readiness({ ...view, whenBusy: 'queue' })).toBe('draft');
  expect(f.session['agentModule']?.nudge?.readiness({ ...view, whenBusy: 'queue',
    reminderDisplacement: true })).not.toBe('draft');
  expect(f.session.mailReminder['terminal'].displaced('reminder probe')).toBe(false);
});

it('recognises MiMo typed text during a turn', async () => {
  const f = recordedSession('mimo', { cols: 155, rows: 24 });
  f.bytes(barFrame('mimo', { cols: 155, body: 'my draft', x: 13, busy: true }).bytes);
  await run(f.session.snapshot(), 10);
  const view = f.session['nudgeView']();
  expect(f.session['agentModule']?.nudge?.readiness({ ...view, whenBusy: 'queue',
    reminderDisplacement: true })).toBe('draft');
  expect(f.session.mailReminder['terminal'].displaced('reminder probe')).toBe(true);
});

it('recognises a typed Hermes reply during a recorded busy turn', async () => {
  const f = recordedSession('hermes');
  f.paint('hermes/queue-draft');
  await run(f.session.snapshot(), 10);
  const view = f.session['nudgeView']();
  expect(f.session['agentModule']?.nudge?.readiness({ ...view, whenBusy: 'queue' })).toBe('busy');
  expect(f.session['agentModule']?.nudge?.readiness({ ...view, whenBusy: 'queue',
    reminderDisplacement: true })).toBe('draft');
  expect(f.session.mailReminder['terminal'].displaced('reminder probe')).toBe(true);
});

const otherIdleScreens = [
  ['OpenCode', 'opencode', '', 155, 24],
  ['MiMo', 'mimo', '', 155, 24],
  ['Hermes', 'hermes', 'hermes/welcome', 105, 37],
  ['Qoder', 'qoder', 'reasoning/qoder-answered-first-turn', 194, 101],
  ['Muse', 'muse', 'reasoning/live96-3-done-composer-hint', 96, 30],
] as const;

it.each(otherIdleScreens)('uses the %s idle reader for an unseen reminder',
  async (_name, agent, file, cols, rows) => {
    const f = recordedSession(agent, { cols, rows });
    if (agent === 'opencode') f.bytes(barFrame('opencode', { cols,
      body: 'Ask anything… "next task"', bodyInk: colours.grey, x: 5 }).bytes);
    else if (agent === 'mimo') f.bytes(barFrame('mimo', { cols,
      body: 'Review the notebook', bodyInk: colours.grey, x: 5 }).bytes);
    else f.paint(file);
    await run(f.session.snapshot(), 10);
    if (agent === 'qoder' || agent === 'muse' || agent === 'hermes') {
      const initial = f.session['nudgeView']();
      const row = initial.rows.map(text => agent === 'qoder' ? text.startsWith(' > ')
        : text.startsWith('❯')).lastIndexOf(true);
      expect(row).toBeGreaterThan(0);
      f.bytes(`\x1b[${row + 1};${agent === 'qoder' ? 4 : 3}H`);
      await run(f.session.snapshot(), 10);
    }
    const view = f.session['nudgeView']();
    const reading = f.session['agentModule']?.nudge?.readiness(view);
    expect(reading === 'ready' || typeof reading === 'object').toBe(true);
    const marker = f.session['agentModule']?.nudge?.inputProof?.(view).span?.marker;
    expect(marker).toBeDefined();
    expect(view.rows[marker!.row]?.slice(marker!.column)).toBeTruthy();
    if (agent === 'mimo') {
      // This suggested frame is intentionally held by the mail offer guard.
      // Stage the already accepted paste to exercise the common ownership check.
      f.session.mailReminder['terminal'].paste('reminder probe');
      Reflect.set(f.session.mailReminder, 'paste', { line: 'reminder probe',
        revision: f.session['ptyWriteRevision'], cancelled: false });
    } else {
      expect(f.session.mailReminder['terminal'].editor()).toBe('ready');
      f.session.mailReminder.observe(performance.now());
      await advance(60_000);
      expect(f.session.mailReminder.observe(performance.now())).toBe(true);
      f.session.mailReminder.offer('reminder probe', () => true, () => true, () => {});
      await flushInput();
    }
    expect(f.writes).toEqual(['reminder probe']);
    const started = performance.now();
    void f.session.write('x', { humanInput: true });
    await flushInput();
    expect(performance.now()).toBe(started);
    expect(f.writes).toEqual(['reminder probe', '\x15', 'x']);
  });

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
