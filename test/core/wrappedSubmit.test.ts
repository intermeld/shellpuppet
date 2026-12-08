import type { IPty } from 'node-pty';
import { afterEach, expect, it, vi } from 'vitest';
import { claude } from '../../src/agents/claude/index.js';
import { Mailbox } from '../../src/core/mailbox.js';
import { Session } from '../../src/core/session.js';
import { Daemon } from '../../src/daemon/server.js';
import { changedFields } from '../../src/daemon/sessionFeed.js';

const sessions: Session[] = [];
const clear = '\x1b[2J\x1b[H';

function wrapped(line: string, cols: number): string[] {
  const pieces: string[] = [];
  for (let i = 0; i < line.length;) {
    const room = cols - 2;
    pieces.push((i === 0 ? '❯ ' : '  ') + line.slice(i, i + room));
    i += room;
  }
  return pieces;
}

function fixture(cols: number, onWrite?: (data: string) => void) {
  let output!: (data: string) => void;
  const writes: string[] = [];
  const pty = {
    pid: 0, cols, rows: 24, process: 'fixture', handleFlowControl: false,
    onData(listener) { output = listener; return { dispose() {} }; },
    onExit() { return { dispose() {} }; },
    write(data: string | Buffer) {
      const text = Buffer.isBuffer(data) ? data.toString() : data;
      writes.push(text); onWrite?.(text);
    },
    resize() {}, kill() {}, clear() {}, pause() {}, resume() {},
  } satisfies IPty;
  const session = new Session('wrapped', { command: process.execPath, agent: 'claude', shell: false, cols, rows: 24 },
    { platform: 'linux', spawn: () => pty });
  sessions.push(session);
  const paint = (line: string, tick = 0) => {
    const rule = '─'.repeat(cols - 1);
    const greyRule = '\x1b[38;2;136;136;136m' + rule + '\x1b[0m';
    const rows = ['Task ' + tick, greyRule, ...(line ? wrapped(line, cols) : ['❯ ']), greyRule,
      '  Haiku 4.5 █░░░░░░░░░ 12%', '  ? for shortcuts'];
    output(clear + rows.map((row, index) => `\x1b[${index + 1};1H${row}`).join('') + '\x1b[3;3H');
    return session['renderer'].flush();
  };
  return { session, paint, writes };
}

afterEach(async () => {
  for (const session of sessions.splice(0)) await session['renderer'].dispose();
});

it('reads the complete synthetic Claude composer before submitting', async () => {
  const line = 'a'.repeat(350);
  const f = fixture(80);
  await f.paint(line);
  const view = f.session['nudgeView']();
  expect(claude.nudge?.readiness({ ...view, expectedDraft: line }), JSON.stringify(view)).toBe('ready');
});

it.each([
  [80, 350, 5],
  [120, 300, 3],
  [120, 430, 4],
] as const)('submits a %i-column scheduled Claude prompt across %i characters', async (cols, length, rows) => {
  const line = 'a'.repeat(length);
  expect(wrapped(line, cols)).toHaveLength(rows);
  let tick = 0;
  let painting = false;
  const f = fixture(cols, data => {
    if (data === line) {
      painting = true;
      void f.paint(line);
    }
    if (data === '\r') {
      painting = false;
      void f.paint('');
    }
  });
  await f.paint('');
  const timer = setInterval(() => { if (painting) void f.paint(line, ++tick); }, 50);
  try {
    const mailbox = new Mailbox({ enabled: true, policy: () => true });
    mailbox.register({ id: 'wrapped', name: 'worker', kind: 'session' });
    const daemon = Object.create(Daemon.prototype) as Daemon;
    Object.assign(daemon, { mailbox, pendingSchedules: new Map(), manager: { get: () => f.session },
      now: () => Date.now() + 1600, audit: { record() {} } });
    const schedule = { name: 'hourly', session: 'worker', message: line, cron: '* * * * *',
      enabled: true, whenBusy: 'skip' } as const;
    expect(await daemon['deliverScheduled'](schedule, () => true)).toMatchObject({ outcome: 'sent' });
    expect(tick).toBeGreaterThan(1);
    expect(f.writes).toEqual([line, '\r']);
    expect(f.session.summary().deliveryAbort).toBeUndefined();
  } finally {
    clearInterval(timer);
  }
}, 10_000);

it('submits the exact wrapped Claude draft during unrelated repaint for terminal_type', async () => {
  const line = 'b'.repeat(350);
  let tick = 0;
  let painting = false;
  const f = fixture(80, data => {
    if (data === line) { painting = true; void f.paint(line); }
    if (data === '\r') { painting = false; void f.paint(''); }
  });
  await f.paint('');
  const timer = setInterval(() => { if (painting) void f.paint(line, ++tick); }, 50);
  try {
    const result = await f.session.writeWithResult(line, { submitMode: 'on' });
    expect(tick).toBeGreaterThan(1);
    expect(f.writes).toEqual([line, '\r']);
    expect(result.submitted).toBe(true);
  } finally {
    clearInterval(timer);
  }
}, 10_000);

it('keeps a short line and refuses a draft with a person\'s suffix', async () => {
  const short = 'Check the report.';
  const f = fixture(80, data => { if (data === short) void f.paint(short); if (data === '\r') void f.paint(''); });
  await f.paint('');
  expect((await f.session.writeWithResult(short, { submitMode: 'on' })).submitted).toBe(true);
  expect(f.writes).toEqual([short, '\r']);
  await f.paint(short + ' person');
  expect(claude.nudge?.readiness({ ...f.session['nudgeView'](), expectedDraft: short })).toBe('draft');
  expect(f.session.nudgeReadyWithLine(short)).toBe(false);
}, 10_000);

it('surfaces a stopped delivery and never clears the person\'s adjacent text', async () => {
  const line = 'c'.repeat(350);
  const f = fixture(80, data => { if (data === line) void f.paint(line + ' person'); });
  await f.paint('');
  const before = f.session.summary();
  expect(await f.session.writeNudgeWithReason(line + '\r',
    (_screen, phase) => phase === 'before' || f.session.nudgeReadyWithLine(line),
    undefined, 'hourly')).toBe('aborted-line-not-seen');
  expect(f.writes).toEqual([line]);
  expect(f.session.nudgePendingLine()).toBe(line);
  expect(f.session.summary().deliveryAbort).toEqual({ source: 'schedule', name: 'hourly', reason: 'line-not-seen' });
  expect(changedFields(before, f.session.summary())).toContain('deliveryAbort');
  expect(f.session.nudgeReadyWithLine(line)).toBe(false);
}, 10_000);

it.each(['text', 'binary'] as const)('passes a person\'s %s key immediately during a submit check', async (kind) => {
  const line = 'd'.repeat(350);
  const f = fixture(80, data => {
    if (data === line) void f.paint(line);
    if (data === 'x') void f.paint(line + 'x');
  });
  await f.paint('');
  const submit = f.session.writeWithResult(line, { submitMode: 'on' });
  await vi.waitFor(() => expect(f.writes).toEqual([line]));
  let submitSettled = false;
  void submit.finally(() => { submitSettled = true; });
  if (kind === 'text') await f.session.write('x', { humanInput: true });
  else await f.session.writeBinary(Buffer.from('x'));
  expect(submitSettled).toBe(false);
  expect(f.writes).toEqual([line, 'x']);
  const result = await submit;
  expect(result.submitted).toBe(false);
  expect(f.writes).toEqual([line, 'x']);
  expect(f.session.nudgeReadyWithLine(line)).toBe(false);
}, 10_000);
