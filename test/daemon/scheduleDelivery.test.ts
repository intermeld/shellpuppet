import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { claude } from '../../src/agents/claude/index.js';
import { codex } from '../../src/agents/codex/index.js';
import { muse } from '../../src/agents/muse/index.js';
import { Mailbox } from '../../src/core/mailbox.js';
import { ScreenRenderer } from '../../src/core/renderer.js';
import { Session } from '../../src/core/session.js';
import { Daemon } from '../../src/daemon/server.js';
import { recordedSession } from '../integration/recorded-nudge.js';
import { claudePanel } from '../fixtures/claudePlanPanel.js';

// Object.create skips Session's field initialisers. Start at its first input
// revision so the real hasUnconfirmedMail getter can distinguish an empty mailbox.
function scheduleSession(): Session {
  return Object.assign(Object.create(Session.prototype) as Session, { promptInputRevision: 0 });
}

it.each(['plan', 'file'] as const)('holds typed fallback under a Claude %s panel after channel non-delivery', async kind => {
  const f = recordedSession('claude', { cols: 120, rows: 24 });
  f.bytes(claudePanel(120, kind).ansi);
  await f.session.snapshot();
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: f.session.id, name: 'worker', kind: 'session' });
  let mode: 'channel' | 'typed' = 'channel';
  const write = vi.fn(() => { mode = 'typed'; return Promise.resolve('not-sent' as const); });
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => mode, write },
    pendingSchedules: new Map(), manager: { get: () => f.session }, now: () => f.session.lastChangeAt() + 2000 });
  const result = await daemon['deliverScheduled']({ name: 'check', session: 'worker', whenBusy: 'queue',
    enabled: true, message: 'Run my check.', cron: '* * * * *' }, () => true);
  expect(result).toEqual({ sessionId: f.session.id, outcome: 'skipped', route: 'typed',
    reason: kind === 'plan' ? 'plan-panel-open' : 'side-panel-open' });
  expect(write).toHaveBeenCalledTimes(1);
  expect(f.writes).toEqual([]);
});

it('sends a scheduled message through a connected channel while a Claude panel is open, without PTY keys', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 24 });
  f.bytes(claudePanel(120, 'plan').ansi);
  await f.session.snapshot();
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: f.session.id, name: 'worker', kind: 'session' });
  const write = vi.fn(() => Promise.resolve('confirmed' as const));
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => 'channel', write },
    pendingSchedules: new Map(), manager: { get: () => f.session }, now: () => f.session.lastChangeAt() + 2000 });
  const result = await daemon['deliverScheduled']({ name: 'check', session: 'worker', whenBusy: 'queue',
    enabled: true, message: 'Run my check.', cron: '* * * * *' }, () => true);
  expect(result).toEqual({ sessionId: f.session.id, outcome: 'sent', route: 'channel' });
  expect(write).toHaveBeenCalledTimes(1);
  expect(f.writes).toEqual([]);
});

it('delivers once by channel when the prewrite renderer wait times out after channel connection', async () => {
  const f = recordedSession();
  await f.prepare();
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: f.session.id, name: 'worker', kind: 'session' });
  let mode: 'typed' | 'channel' = 'typed';
  const write = vi.fn(() => Promise.resolve('confirmed' as const));
  vi.spyOn(f.session as unknown as { renderedBefore: (deadline: number) => Promise<number | undefined> }, 'renderedBefore')
    .mockImplementation(() => { mode = 'channel'; return Promise.resolve(undefined); });
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => mode, write },
    pendingSchedules: new Map(), manager: { get: () => f.session }, now: () => f.session.lastChangeAt() + 2000 });
  const result = await daemon['deliverScheduled']({ name: 'check', session: 'worker', whenBusy: 'queue',
    enabled: true, message: 'Run my check.', cron: '* * * * *' }, () => true);
  expect(result).toMatchObject({ outcome: 'sent', route: 'channel' });
  expect(write).toHaveBeenCalledTimes(1);
  expect(f.writes).toEqual([]);
});

it('never reroutes after the typed body has reached the PTY', async () => {
  const f = recordedSession();
  await f.prepare();
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: f.session.id, name: 'worker', kind: 'session' });
  let mode: 'typed' | 'channel' = 'typed';
  const message = 'Run my check.';
  const write = vi.fn(() => Promise.resolve('confirmed' as const));
  f.observed.write = data => { if (data === message) mode = 'channel'; };
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => mode, write },
    pendingSchedules: new Map(), manager: { get: () => f.session }, now: () => f.session.lastChangeAt() + 2000 });
  const result = await daemon['deliverScheduled']({ name: 'check', session: 'worker', whenBusy: 'queue',
    enabled: true, message, cron: '* * * * *' }, () => true);
  expect(f.writes).toContain(message);
  expect(result).toMatchObject({ outcome: 'aborted', route: 'typed' });
  expect(write).not.toHaveBeenCalled();
}, 10_000);

it.each([
  ['connected channel', true],
  ['no channel', false],
] as const)('keeps schedule B when schedule A owns a pending draft and there is %s', async (_case, connect) => {
  const f = recordedSession();
  await f.prepare();
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: f.session.id, name: 'worker', kind: 'session' });
  const a = { name: 'check-a', session: 'worker', whenBusy: 'queue', enabled: true,
    message: 'Run check A.', cron: '* * * * *' } as const;
  const b = { ...a, name: 'check-b', message: 'Run check B.' };
  let mode: 'typed' | 'channel' = 'typed';
  const channelWrite = vi.fn(() => Promise.resolve('confirmed' as const));
  f.observed.write = data => { if (connect && data === a.message) mode = 'channel'; };
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => mode, write: channelWrite },
    pendingSchedules: new Map(), manager: { get: () => f.session }, now: () => f.session.lastChangeAt() + 2000 });
  const first = daemon['deliverScheduled'](a, () => true);
  const second = daemon['deliverScheduled'](b, () => true);
  const [aResult, bResult] = await Promise.all([first, second]);
  expect(aResult).toMatchObject({ outcome: 'aborted', route: 'typed' });
  expect(bResult).toMatchObject(connect ? { outcome: 'sent', route: 'channel' } :
    { outcome: 'pending', route: 'typed', reason: 'pending' });
  expect(f.session.pendingSchedule()).toBe(a.name);
  expect(f.session.nudgePendingLine()).toBe(a.message);
  expect(f.writes).toEqual([a.message]);
  if (connect) expect(channelWrite).toHaveBeenCalledExactlyOnceWith(f.session.id, b.message,
    expect.any(Function), []);
  else expect(channelWrite).not.toHaveBeenCalled();
}, 10_000);

it.each([
  ['skipped', 'input-box-not-found'],
  ['skipped', 'pending'],
  ['skipped', 'not-painted'],
  ['aborted', 'line-not-seen'],
  ['pending', 'channel-wait'],
] as const)('reroutes zero-body typed %s with %s', async (outcome, reason) => {
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: 's1', name: 'worker', kind: 'session' });
  let mode: 'typed' | 'channel' = 'typed';
  const write = vi.fn(() => Promise.resolve('confirmed' as const));
  const session = Object.assign(scheduleSession(), { id: 's1', recentInputUntil: 0,
    nudgePendingLine: () => null, pendingSchedule: () => undefined });
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => mode, write }, pendingSchedules: new Map(),
    manager: { get: () => session }, now: () => 10_000,
    deliverLine: () => { mode = 'channel'; return Promise.resolve({ outcome, reason, bodyAcceptance: 'zero' }); } });
  const result = await daemon['deliverScheduled']({ name: 'check', session: 'worker', whenBusy: 'queue',
    enabled: true, message: 'Run my check.', cron: '* * * * *' }, () => true);
  expect(result).toMatchObject({ outcome: 'sent', route: 'channel' });
  expect(write).toHaveBeenCalledTimes(1);
});

it.each([
  ['aborted', 'possible', 4],
  ['unconfirmed', 'zero', 0],
] as const)('does not reroute a typed %s with %s body acceptance', async (outcome, bodyAcceptance, acceptedChars) => {
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: 's1', name: 'worker', kind: 'session' });
  let mode: 'typed' | 'channel' = 'typed';
  const write = vi.fn(() => Promise.resolve('confirmed' as const));
  const session = Object.assign(scheduleSession(), { id: 's1', recentInputUntil: 0,
    nudgePendingLine: () => null, pendingSchedule: () => undefined });
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => mode, write }, pendingSchedules: new Map(),
    manager: { get: () => session }, now: () => 10_000,
    deliverLine: () => { mode = 'channel'; return Promise.resolve({ outcome, reason: 'line-not-seen',
      bodyAcceptance, ...(acceptedChars && { acceptedChars }) }); } });
  const result = await daemon['deliverScheduled']({ name: 'check', session: 'worker', whenBusy: 'queue',
    enabled: true, message: 'Run my check.', cron: '* * * * *' }, () => true);
  expect(result).toMatchObject({ outcome, route: 'typed' });
  expect(write).not.toHaveBeenCalled();
});

it.each([
  ['claude-answered', 'skip', 'sent', undefined],
  ['claude-thinking', 'queue', 'queued', undefined],
  ['claude-thinking', 'skip', 'skipped', 'busy'],
  ['codex-working', 'queue', 'skipped', 'cannot-queue'],
  ['claude-prompt-typed', 'queue', 'skipped', 'draft'],
  ['busy-draft', 'queue', 'skipped', 'draft'],
  ['unpainted-input', 'skip', 'skipped', 'recent-input'],
  ['input-before-write', 'queue', 'skipped', 'recent-input'],
  ['muse-approval', 'queue', 'skipped', 'prompt'],
  ['stalled', 'skip', 'skipped', 'stalled'],
  ['unknown', 'skip', 'skipped', 'no-reader'],
  ['pending', 'queue', 'skipped', 'pending'],
  ['absent', 'queue', 'skipped', 'no-session'],
] as const)('%s with %s gives %s %s', async (fixture, whenBusy, outcome, reason) => {
  const schedule = { name: 'check', session: 'worker', whenBusy, enabled: true, message: 'Run my check.', cron: '* * * * *' };
  const capture = fixture === 'busy-draft' || fixture === 'input-before-write' ? 'claude-thinking' :
    ['pending', 'absent', 'stalled', 'unknown', 'unpainted-input'].includes(fixture) ? 'claude-answered' : fixture;
  const base = path.join(__dirname, '..', 'fixtures', 'reasoning', capture);
  const size = JSON.parse(fs.readFileSync(base + '.json', 'utf8')) as { cols: number; rows: number };
  const renderer = new ScreenRenderer(size);
  try {
    await renderer.write(fs.readFileSync(base + '.ansi', 'utf8'));
    if (fixture === 'busy-draft') {
      const row = renderer.styledLines().lines.map(line => line.text.startsWith('❯')).lastIndexOf(true);
      await renderer.write(`\x1b[${String(row + 1)};3HMy unfinished reply`);
    }
    if (capture.startsWith('claude')) {
      // The recording ends while painting the footer; put the live caret back
      // in its input row before asking whether a schedule may use the editor.
      const row = renderer.styledLines().lines.map(line => line.text.startsWith('❯')).lastIndexOf(true);
      await renderer.write(`\x1b[${String(row + 1)};3H`);
    }
    const session = scheduleSession();
    const write = vi.fn((_data: string, ready: (screen: string, phase: 'before') => boolean) => {
      if (fixture === 'input-before-write') Object.assign(session, { recentInputUntil: Date.now() + 10_000 });
      return Promise.resolve(ready(renderer.snapshot().screen, 'before') ? 'sent' : 'wait');
    });
    Object.assign(session, { renderer, id: 's1', recentInputUntil: fixture === 'unpainted-input' ? Date.now() + 10_000 : 0,
      agentModule: fixture === 'unknown' ? undefined : fixture.startsWith('muse') ? muse : fixture.startsWith('codex') ? codex : claude,
      agent: fixture.startsWith('muse') ? 'muse' : fixture.startsWith('codex') ? 'codex' : 'claude',
      snapshot: () => Promise.resolve(renderer.snapshot()), hasPainted: () => true,
      lastChangeAt: () => 500, getStalled: () => fixture === 'stalled' ? { reason: 'refused' } : undefined,
      nudgeInputVersion: () => 0, nudgeQueuedInputVersion: () => 0, nudgeScreenRevision: () => 0,
      nudgePendingLine: () => fixture === 'pending' ? 'older body' : null, clearConsumedNudge: () => Promise.resolve(false),
      answerablePrompt: () => null, writeNudgeWithReason: write });
    session.nudgeState(1000);
    const mailbox = new Mailbox({ enabled: false, policy: () => false });
    if (fixture !== 'absent') mailbox.register({ id: 's1', name: 'worker', kind: 'session' });
    const daemon = Object.create(Daemon.prototype) as Daemon;
    Object.assign(daemon, { mailbox, pendingSchedules: new Map(), manager: { get: () => session }, now: () => 10_000 });
    expect(await daemon['deliverScheduled'](schedule, () => true)).toMatchObject({
      outcome, ...(reason ? { reason } : {}) });
    expect(write).toHaveBeenCalledTimes(!reason || fixture === 'input-before-write' ? 1 : 0);
    if (!reason) expect(write.mock.calls[0]?.[0]).toBe(schedule.message + '\r');
  } finally { await renderer.dispose(); }
});

it.each([
  ['queue', 'confirmed', 'sent', undefined, false],
  ['queue', 'unknown', 'unconfirmed', 'channel-unconfirmed', false],
  ['skip', 'confirmed', 'skipped', 'busy', false],
  ['queue', 'confirmed', 'skipped', 'recent-input', true],
] as const)('routes a busy %s schedule through its channel with a %s write', async (whenBusy, channelResult, outcome, reason, recentInput) => {
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: 's1', name: 'worker', kind: 'session' });
  const write = vi.fn(() => Promise.resolve(channelResult));
  const type = vi.fn();
  const session = Object.assign(scheduleSession(), { id: 's1', recentInputUntil: recentInput ? Date.now() + 10_000 : 0,
    nudgeState: () => ({ ready: false, reason: 'busy' }), writeNudgeWithReason: type });
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => 'channel', write }, pendingSchedules: new Map(),
    manager: { get: () => session }, now: () => 10_000 });
  const result = await daemon['deliverScheduled']({ name: 'check', session: 'worker', whenBusy, enabled: true,
    message: 'Run my check.', cron: '* * * * *' }, () => true);
  expect(result).toMatchObject({ outcome, route: 'channel', ...(reason && { reason }) });
  expect(write).toHaveBeenCalledTimes(whenBusy === 'skip' || recentInput ? 0 : 1);
  expect(type).not.toHaveBeenCalled();
  if (whenBusy === 'queue' && !recentInput) expect(write).toHaveBeenCalledWith('s1', 'Run my check.', expect.any(Function), []);
});

it('holds a scheduled occurrence during channel grace', async () => {
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: 's1', name: 'worker', kind: 'session' });
  const session = Object.assign(scheduleSession(), { id: 's1', recentInputUntil: 0,
    nudgeState: () => ({ ready: false, reason: 'busy' }) });
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => 'channel-wait', write: vi.fn() },
    pendingSchedules: new Map(), manager: { get: () => session }, now: () => 10_000 });
  expect(await daemon['deliverScheduled']({ name: 'check', session: 'worker', whenBusy: 'queue',
    enabled: true, message: 'Run my check.', cron: '* * * * *' }, () => true)).toMatchObject({
    outcome: 'pending', reason: 'channel-wait' });
});

it('types after a definite channel non-delivery when fallback is available', async () => {
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: 's1', name: 'worker', kind: 'session' });
  let mode: 'channel' | 'typed' = 'channel';
  const session = Object.assign(scheduleSession(), { id: 's1', recentInputUntil: 0,
    nudgePendingLine: () => null, pendingSchedule: () => undefined });
  const daemon = Object.create(Daemon.prototype) as Daemon;
  const typed = vi.fn(() => Promise.resolve({ outcome: 'sent' as const }));
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => mode,
    write: () => { mode = 'typed'; return Promise.resolve('not-sent'); } },
    pendingSchedules: new Map(), manager: { get: () => session }, now: () => 10_000,
    deliverLine: typed });
  expect(await daemon['deliverScheduled']({ name: 'check', session: 'worker', whenBusy: 'queue',
    enabled: true, message: 'Run my check.', cron: '* * * * *' }, () => true)).toMatchObject({
    outcome: 'sent', route: 'typed' });
  expect(typed).toHaveBeenCalledTimes(1);
});

it('retains a definite non-delivery if its due minute expired during the channel write', async () => {
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: 's1', name: 'worker', kind: 'session' });
  let current = true;
  const session = Object.assign(scheduleSession(), { id: 's1', recentInputUntil: 0 });
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => current ? 'channel' : 'typed',
    write: () => { current = false; return Promise.resolve('not-sent'); } },
    pendingSchedules: new Map(), manager: { get: () => session }, now: () => 10_000 });
  expect(await daemon['deliverScheduled']({ name: 'check', session: 'worker', whenBusy: 'queue',
    enabled: true, message: 'Run my check.', cron: '* * * * *' }, () => current)).toMatchObject({
    outcome: 'pending', reason: 'channel-unavailable' });
});

it('uses a newly connected channel at the typed write boundary', async () => {
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: 's1', name: 'worker', kind: 'session' });
  let mode: 'channel' | 'typed' = 'typed';
  const write = vi.fn(() => Promise.resolve('confirmed' as const));
  const session = Object.assign(scheduleSession(), { id: 's1', recentInputUntil: 0,
    nudgePendingLine: () => null, pendingSchedule: () => undefined,
    hasPainted: () => true, nudgeInputVersion: () => 0, nudgeQueuedInputVersion: () => 0,
    snapshot: () => { mode = 'channel'; return Promise.resolve({ exited: false, screen: 'ready' }); },
    nudgeState: () => ({ ready: true, queued: false, paneQuiet: false, regionKey: 'ready' }),
    answerablePrompt: () => null, lastChangeAt: () => 0, nudgeScreenRevision: () => 0,
    getStalled: () => undefined, nudgeSubmit: () => '\r',
    writeNudgeWithReason: vi.fn((_line: string, ready: (screen: string, phase: 'before') => boolean) =>
      Promise.resolve(ready('ready', 'before') ? 'sent' : 'wait')) });
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => mode, write },
    pendingSchedules: new Map(), manager: { get: () => session }, now: () => 10_000 });
  const result = await daemon['deliverScheduled']({ name: 'check', session: 'worker', whenBusy: 'queue',
    enabled: true, message: 'Run my check.', cron: '* * * * *' }, () => true);
  expect(result).toMatchObject({ outcome: 'sent', route: 'channel' });
  expect(write).toHaveBeenCalledTimes(1);
});

it('uses a channel connected during an unreadable typed snapshot', async () => {
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: 's1', name: 'worker', kind: 'session' });
  let mode: 'channel' | 'typed' = 'typed';
  const write = vi.fn(() => Promise.resolve('confirmed' as const));
  const type = vi.fn();
  const session = Object.assign(scheduleSession(), { id: 's1', recentInputUntil: 0,
    nudgePendingLine: () => null, pendingSchedule: () => undefined,
    hasPainted: () => true, nudgeInputVersion: () => 0, nudgeQueuedInputVersion: () => 0,
    snapshot: () => { mode = 'channel'; return Promise.resolve({ exited: false, screen: '' }); },
    nudgeState: () => ({ ready: false, reason: 'input-box-not-found' }),
    answerablePrompt: () => null, writeNudgeWithReason: type });
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => mode, write },
    pendingSchedules: new Map(), manager: { get: () => session }, now: () => 10_000 });
  const result = await daemon['deliverScheduled']({ name: 'check', session: 'worker', whenBusy: 'queue',
    enabled: true, message: 'Run my check.', cron: '* * * * *' }, () => true);
  expect(result).toMatchObject({ outcome: 'sent', route: 'channel' });
  expect(write).toHaveBeenCalledTimes(1);
  expect(type).not.toHaveBeenCalled();
});

it.each([
  ['unconfirmed mail', true],
  ['an occupied schedule body', false],
] as const)('rechecks the route after clearing %s', async (_case, mail) => {
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: 's1', name: 'worker', kind: 'session' });
  let mode: 'channel' | 'typed' = 'typed';
  const write = vi.fn(() => Promise.resolve('confirmed' as const));
  const session = Object.assign(scheduleSession(), { id: 's1', recentInputUntil: 0,
    nudgePendingLine: () => mail ? null : 'Other pending body',
    pendingSchedule: () => mail ? undefined : 'other',
    clearConsumedNudge: () => { mode = 'channel'; return Promise.resolve(false); } });
  if (mail) Object.defineProperty(session, 'hasUnconfirmedMail', { value: true });
  const daemon = Object.create(Daemon.prototype) as Daemon;
  const confirm = vi.fn(() => { mode = 'channel'; return Promise.resolve('done' as const); });
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => mode, write },
    pendingSchedules: new Map(), manager: { get: () => session }, now: () => 10_000,
    deliverNudge: confirm });
  const result = await daemon['deliverScheduled']({ name: 'check', session: 'worker', whenBusy: 'queue',
    enabled: true, message: 'Run my check.', cron: '* * * * *' }, () => true);
  expect(result).toMatchObject({ outcome: 'sent', route: 'channel' });
  expect(write).toHaveBeenCalledTimes(1);
  expect(confirm).toHaveBeenCalledTimes(mail ? 1 : 0);
});

it.each([
  ['recent input', true, true, false, 'recent-input'],
  ['expired schedule', false, false, false, 'schedule-changed'],
  ['ended session', false, true, true, 'no-session'],
] as const)('keeps the %s guard when a channel connects during the snapshot', async (_case, recent, current, ended, reason) => {
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: 's1', name: 'worker', kind: 'session' });
  let mode: 'channel' | 'typed' = 'typed';
  const write = vi.fn(() => Promise.resolve('confirmed' as const));
  const session = Object.assign(scheduleSession(), { id: 's1', recentInputUntil: 0,
    nudgePendingLine: () => null, pendingSchedule: () => undefined,
    hasPainted: () => true, nudgeInputVersion: () => 0, nudgeQueuedInputVersion: () => 0,
    snapshot: () => { mode = 'channel';
      if (recent) Object.assign(session, { recentInputUntil: Date.now() + 10_000 });
      if (ended) (session as unknown as { exitedFlag: boolean }).exitedFlag = true;
      return Promise.resolve({ exited: ended, screen: '' }); },
    nudgeState: () => ({ ready: false, reason: 'input-box-not-found' }),
    answerablePrompt: () => null });
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => mode, write },
    pendingSchedules: new Map(), manager: { get: () => session }, now: () => 10_000 });
  const result = await daemon['deliverScheduled']({ name: 'check', session: 'worker', whenBusy: 'queue',
    enabled: true, message: 'Run my check.', cron: '* * * * *' }, () => current);
  expect(result).toEqual(ended ? { outcome: 'skipped', reason: 'no-session' } :
    { outcome: 'skipped', route: 'channel', reason, sessionId: 's1' });
  expect(write).not.toHaveBeenCalled();
});

it('uses the channel when a queued typed write waits without accepting bytes', async () => {
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: 's1', name: 'worker', kind: 'session' });
  let mode: 'channel' | 'typed' = 'typed';
  const write = vi.fn(() => Promise.resolve('confirmed' as const));
  const type = vi.fn(() => { mode = 'channel'; return Promise.resolve('wait' as const); });
  const session = Object.assign(scheduleSession(), { id: 's1', recentInputUntil: 0,
    nudgePendingLine: () => null, pendingSchedule: () => undefined,
    hasPainted: () => true, nudgeInputVersion: () => 0, nudgeQueuedInputVersion: () => 0,
    snapshot: () => Promise.resolve({ exited: false, screen: 'ready' }),
    nudgeState: () => ({ ready: true, queued: false, paneQuiet: false, regionKey: 'ready' }),
    answerablePrompt: () => null, lastChangeAt: () => 0, nudgeScreenRevision: () => 0,
    getStalled: () => undefined, nudgeSubmit: () => '\r', writeNudgeWithReason: type });
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => mode, write },
    pendingSchedules: new Map(), manager: { get: () => session }, now: () => 10_000 });
  const result = await daemon['deliverScheduled']({ name: 'check', session: 'worker', whenBusy: 'queue',
    enabled: true, message: 'Run my check.', cron: '* * * * *' }, () => true);
  expect(result).toMatchObject({ outcome: 'sent', route: 'channel' });
  expect(type).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledTimes(1);
});

it('counts no-viewport as unreadable without resetting its episode', () => {
  const session = Object.assign(scheduleSession(), { id: 's1', parent: 'parent', parentRevision: 1 });
  const notices = { open: vi.fn(), close: vi.fn(), auditDisposition: vi.fn() };
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox: { inbox: () => [] }, notices, serial: 0, now: () => 10_000,
    monotonic: () => 10_000 });
  daemon['observeUnreadable'](session, 'no-reader', 'schedule');
  daemon['observeUnreadable'](session, 'no-viewport', 'schedule');
  expect(notices.open).toHaveBeenCalledWith(expect.objectContaining({ kind: 'unreadable' }));
  expect(notices.close).not.toHaveBeenCalled();
});

it('counts held mail with no-viewport towards the fifteen-minute notice', () => {
  let time = 0;
  const session = Object.assign(scheduleSession(), { id: 's1', parent: 'parent', parentRevision: 1 });
  const notices = { open: vi.fn(), close: vi.fn(), auditDisposition: vi.fn() };
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox: { inbox: () => [{ state: 'waiting' }] }, notices, serial: 0,
    now: () => time, options: { monotonicNow: () => time } });
  daemon['observeUnreadable'](session, 'no-viewport', 'mail');
  expect(notices.open).not.toHaveBeenCalled();
  time = 15 * 60_000;
  daemon['observeUnreadable'](session, 'no-viewport', 'mail');
  expect(notices.open).toHaveBeenCalledWith(expect.objectContaining({ kind: 'unreadable',
    unreadableReason: 'no-viewport' }));
});

it('reports an unreadable session to its parent after two scheduled runs and resets on a readable run', async () => {
  const mailbox = new Mailbox({ enabled: false, policy: () => false });
  mailbox.register({ id: 's1', name: 'worker', kind: 'session' });
  let reason = 'no-reader';
  const session = Object.assign(scheduleSession(), { id: 's1', parent: 'parent', parentRevision: 1,
    hasPainted: () => true, snapshot: () => Promise.resolve({ exited: false, screen: '' }),
    answerablePrompt: () => null, nudgeState: () => ({ ready: false, reason }),
    nudgeInputVersion: () => 0, nudgeQueuedInputVersion: () => 0,
    nudgePendingLine: () => null, pendingSchedule: () => undefined, clearConsumedNudge: () => Promise.resolve(false) });
  const notices = { open: vi.fn(), close: vi.fn(), auditDisposition: vi.fn() };
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, mailboxFeeds: { deliveryMode: () => 'typed' }, pendingSchedules: new Map(),
    manager: { get: () => session }, now: () => 10_000, monotonic: () => 10_000,
    notices, serial: 0 });
  const schedule = { name: 'check', session: 'worker', whenBusy: 'skip', enabled: true,
    message: 'Run my check.', cron: '* * * * *' } as const;
  await daemon['deliverScheduled'](schedule, () => true);
  expect(notices.open).not.toHaveBeenCalled();
  await daemon['deliverScheduled'](schedule, () => true);
  expect(notices.open).toHaveBeenCalledTimes(1);
  expect(notices.open).toHaveBeenCalledWith(expect.objectContaining({ kind: 'unreadable', unreadableReason: 'no-reader' }));
  reason = 'busy';
  await daemon['deliverScheduled'](schedule, () => true);
  expect(notices.close).toHaveBeenCalledTimes(1);
});

it('keeps an aborted body pending across a target change and an unrelated mailbox nudge', async () => {
  const mailbox = new Mailbox({ enabled: true, policy: () => true });
  mailbox.register({ id: 's1', name: 'before', kind: 'session' });
  mailbox.register({ id: 's2', name: 'after', kind: 'session' });
  const sender = mailbox.claim('sender');
  mailbox.send(sender.claimId, 'before', 'Read the inbox.');
  const submit = vi.fn(() => Promise.resolve(true));
  const previous = { id: 's1', pendingSchedule: () => 'check', nudgePendingLine: () => 'Previous check.',
    nudgePendingIds: () => [], clearConsumedNudge: () => Promise.resolve(false), nudgePendingUntouched: () => true,
    nudgeReadyWithLine: () => true, nudgeInputVersion: () => 1, nudgeQueuedInputVersion: () => 0,
    nudgeScreenRevision: () => 0, submitPendingNudge: submit };
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { mailbox, manager: { get: (id: string) => id === 's1' ? previous : { id: 's2' } },
    pendingSchedules: new Map([['check', 's1']]), audit: { record: vi.fn() } });
  expect(await daemon['deliverNudge']('s1')).toBe('wait');
  expect(submit).not.toHaveBeenCalled();
  expect(mailbox.inbox('s1', { markRead: false })[0]?.state).toBe('waiting');
  expect(await daemon['deliverScheduled']({ name: 'check', session: 'after', message: 'Another check.',
    enabled: true, cron: '* * * * *', whenBusy: 'queue' }, () => true)).toMatchObject({ outcome: 'skipped', reason: 'pending' });
});

it('passes the schedule busy policy to the submit-phase check', async () => {
  const schedule = { name: 'check', session: 'worker', whenBusy: 'skip', enabled: true, message: 'Run my check.', cron: '* * * * *' } as const;
  const base = path.join(__dirname, '..', 'fixtures', 'reasoning', 'claude-answered');
  const size = JSON.parse(fs.readFileSync(base + '.json', 'utf8')) as { cols: number; rows: number };
  const renderer = new ScreenRenderer(size);
  try {
    await renderer.write(fs.readFileSync(base + '.ansi', 'utf8'));
    const row = renderer.styledLines().lines.map(line => line.text.startsWith('❯')).lastIndexOf(true);
    await renderer.write(`\x1b[${String(row + 1)};3H`);
    const session = scheduleSession();
    const submitCheck = vi.fn(() => false);
    let inputVersion = 0;
    const write = vi.fn((_data: string, ready: (screen: string, phase: 'before' | 'submit') => boolean) => {
      if (!ready(renderer.snapshot().screen, 'before')) return Promise.resolve('wait');
      inputVersion = 1; // the body was written
      return Promise.resolve(ready(renderer.snapshot().screen, 'submit') ? 'sent' :
        { outcome: 'aborted', reason: 'line-not-seen' });
    });
    Object.assign(session, { renderer, id: 's1', recentInputUntil: 0, agentModule: claude, agent: 'claude',
      snapshot: () => Promise.resolve(renderer.snapshot()), hasPainted: () => true, lastChangeAt: () => 500,
      getStalled: () => undefined, nudgeInputVersion: () => inputVersion, nudgeQueuedInputVersion: () => 0, nudgeScreenRevision: () => 0,
      nudgePendingLine: () => null, clearConsumedNudge: () => Promise.resolve(false), answerablePrompt: () => null,
      writeNudgeWithReason: write, nudgeReadyWithLine: submitCheck });
    session.nudgeState(1000);
    const mailbox = new Mailbox({ enabled: false, policy: () => false });
    mailbox.register({ id: 's1', name: 'worker', kind: 'session' });
    const daemon = Object.create(Daemon.prototype) as Daemon;
    Object.assign(daemon, { mailbox, pendingSchedules: new Map(), manager: { get: () => session }, now: () => 10_000,
      audit: { record: vi.fn() } });
    const result = await daemon['deliverScheduled'](schedule, () => true);
    expect(submitCheck).toHaveBeenCalledWith(schedule.message, false, 'skip', undefined);
    expect(result).not.toMatchObject({ outcome: 'sent' });
  } finally { await renderer.dispose(); }
});
