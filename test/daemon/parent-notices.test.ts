import { appendFileSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { IPty } from 'node-pty';
import { afterEach, expect, it, vi } from 'vitest';
import { Daemon } from '../../src/daemon/server.js';
import { AGENT_MODULES } from '../../src/agents/index.js';
import { compileDialogs, dialogPrompt } from '../../src/core/dialogs.js';
import { decisionForReport, matchingButtonReflow, decisionAtNewWidth, visibleDecision } from '../../src/core/promptText.js';
import { ConfigPermissions } from '../../src/daemon/configWatcher.js';
import { RegexBudgetError } from '../../src/core/regexBudget.js';
import { readingContext } from '../../src/core/readingContext.js';
import { hideReasoning, signatureFor } from '../../src/core/reasoning.js';
import { createPromptReader, detectPrompt } from '../../src/core/promptDetector.js';
import { Session } from '../../src/core/session.js';
import { NULL_LOGGER, type StallState } from '../../src/core/types.js';
import { parseConfigCandidate } from '../../src/daemon/configReload.js';
import { buildNudge, MailboxError, MAX_INBOX_MESSAGES } from '../../src/core/mailbox.js';
import { makeTempHome, removeTempHome } from '../integration/helpers.js';
import { musePermission, omittedMusePermission, paintedMusePermission } from '../fixtures/musePermission.js';
import { museSlash } from '../fixtures/museSlash.js';
import { besidePanel, paintedApproval, sideApproval, sideTurn } from '../fixtures/grokPanel.js';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks(); });

function fixture() {
  let time = 5000;
  let utcOffset = 0;
  const home = makeTempHome();
  const audit: unknown[] = [];
  const daemon = new Daemon({ home, logger: NULL_LOGGER, now: () => time + utcOffset, monotonicNow: () => time,
    audit: { captureContent: true, record: (...args) => { audit.push(args); }, recordRequired: (...args) => { audit.push(args); } },
    messaging: { enabled: true, allow: ['parent-child'] } });
  const box = daemon['mailbox'];
  const parent = box.claim('outside-' + randomUUID().slice(0, 8));
  const sessions = daemon['manager']['sessions'];
  const events: string[] = [];
  vi.spyOn(daemon as unknown as { emitEvent(e: { type: string }): void }, 'emitEvent').mockImplementation(e => { events.push(e.type); });
  const viewer: string[] = [];
  vi.spyOn(daemon as unknown as { broadcastControl(id: string, e: { type: string }): void }, 'broadcastControl')
    .mockImplementation((_id, event) => { viewer.push(event.type); });
  const privateText = 'synthetic-private-' + randomUUID();
  const frame = (question: string) => detectPrompt(question + '? [y/n]')!;
  const child = (recipient = parent.claimId, published = true) => {
    const id = 's' + String(sessions.size + 1);
    let listener: ((state: StallState | undefined) => void) | undefined;
    let screen = '', agent = 'generic', stalled: StallState | undefined;
    const session = { refreshReadingRules() {}, getScreen: () => screen, answerablePrompt: (text: string) => detectPrompt(text, agent),
      getStalled: () => stalled, id, label: 'sample-' + id, cwd: home, agent: 'generic', parent: recipient, parentRevision: 1,
      reportInputRevision: 0, reportResizeRevision: 0, cols: 80,
      promptInputVersion: () => session.reportInputRevision,
      summary: () => ({ id, label: session.label, parent: session.parent }),
      onExit: () => () => {}, onStall: (fn: typeof listener) => { listener = fn; } };
    const s = session as unknown as Session;
    sessions.set(id, s);
    if (published) {
      box.register({ kind: 'session', id, name: session.label });
      daemon['watchStalls'](s);
    }
    return { session, show: (text: string, module: string) => {
      screen = text; agent = module; daemon['updatePromptState'](s, session.answerablePrompt(screen));
    }, prompt: (text = privateText) => {
      screen = text + '? [y/n]'; daemon['updatePromptState'](s, frame(text));
    }, clear: () => { screen = ''; daemon['updatePromptState'](s, null); },
      stall: (state?: StallState) => { stalled = state; listener?.(state); },
      exit: () => daemon['endMailboxParticipant'](id),
      age: () => daemon['listWithPrompts']().find(row => row.id === id)?.waitingOnPrompt?.waitingMs };
  };
  cleanups.push(() => { daemon['notices']?.stop(); for (const id of sessions.keys()) daemon['clearPromptGraceCheck'](id); removeTempHome(home); });
  return { daemon, box, parent, child, audit, events, viewer, privateText,
    history: () => box.log({ participantId: parent.claimId }),
    utcOffset: (ms: number) => { utcOffset = ms; },
    time: (t: number) => { time = t; }, tick: () => daemon['notices']?.tick(),
    inbox: (read = false) => {
      expect(box.verifyClaim(parent.claimId, parent.secret)).toBe(true);
      return box.inbox(parent.claimId, { markRead: read });
    } };
}

it('sends one unreadable episode with the existing reminder cadence and withdraws it after a readable observation', () => {
  const f = fixture(), c = f.child();
  f.daemon['observeUnreadable'](c.session as unknown as Session, 'no-reader', 'schedule');
  expect(f.inbox()).toEqual([]);
  f.daemon['observeUnreadable'](c.session as unknown as Session, 'no-reader', 'schedule');
  expect(f.inbox()).toHaveLength(1);
  expect(f.inbox()[0]!.text).toContain('no reader for its agent');
  f.time(5_000 + 15 * 60_000 - 1);
  f.tick();
  expect(f.inbox()).toHaveLength(1);
  f.time(5_000 + 15 * 60_000);
  f.tick();
  expect(f.inbox()).toHaveLength(1);
  expect(f.inbox()[0]!.notice).toMatchObject({ kind: 'unreadable', phase: 'reminder' });
  expect(f.box.log().filter(message => message.notice?.kind === 'unreadable')).toHaveLength(2);
  f.daemon['observeUnreadable'](c.session as unknown as Session, 'ready', 'schedule');
  expect(f.inbox()).toEqual([]);
});

it('names a Hermes cursor outside the input box in the parent notice', () => {
  const f = fixture(), c = f.child();
  f.daemon['observeUnreadable'](c.session as unknown as Session, 'input-box-cursor-outside', 'schedule');
  f.daemon['observeUnreadable'](c.session as unknown as Session, 'input-box-cursor-outside', 'schedule');
  expect(f.inbox()).toHaveLength(1);
  expect(f.inbox()[0]!.text).toContain('cursor is outside the session input box and its idle status row');
  f.daemon['observeUnreadable'](c.session as unknown as Session, 'input-box-cursor-outside', 'schedule');
  expect(f.box.log().filter(message => message.notice?.kind === 'unreadable')).toHaveLength(1);
});

it('withdraws an unreadable notice after a fresh screen scan without another delivery', async () => {
  const f = fixture(), c = f.child();
  let reason = 'no-reader';
  Object.assign(c.session, { snapshot: () => Promise.resolve({ screen: 'Ready', cols: 80 }),
    nudgeState: () => ({ ready: reason === 'ready', reason }), hasRestoredMail: false });
  f.daemon['observeUnreadable'](c.session as unknown as Session, 'no-reader', 'schedule');
  f.daemon['observeUnreadable'](c.session as unknown as Session, 'no-reader', 'schedule');
  expect(f.inbox()).toHaveLength(1);
  reason = 'ready';
  await f.daemon['observePromptSession'](c.session as unknown as Session, false);
  expect(f.inbox()).toEqual([]);
});

it('checks the input again before an unreadable reminder', () => {
  const f = fixture(), c = f.child();
  let reason = 'no-reader';
  Object.assign(c.session, { nudgeState: () => ({ ready: reason === 'ready', reason }) });
  f.daemon['observeUnreadable'](c.session as unknown as Session, 'no-reader', 'schedule');
  f.daemon['observeUnreadable'](c.session as unknown as Session, 'no-reader', 'schedule');
  expect(f.inbox()).toHaveLength(1);
  reason = 'ready';
  f.time(5_000 + 15 * 60_000);
  f.tick();
  expect(f.inbox()).toEqual([]);
  expect(f.box.log().filter(message => message.notice?.kind === 'unreadable')).toHaveLength(1);
});

it('audits an unreadable unparented session once without sending mail', () => {
  const f = fixture(), c = f.child();
  Object.assign(c.session, { parent: undefined });
  f.daemon['observeUnreadable'](c.session as unknown as Session, 'input-box-not-found', 'schedule');
  f.daemon['observeUnreadable'](c.session as unknown as Session, 'input-box-not-found', 'schedule');
  f.daemon['observeUnreadable'](c.session as unknown as Session, 'input-box-not-found', 'schedule');
  expect(f.inbox()).toEqual([]);
  expect(f.audit.filter(entry => Array.isArray(entry) && entry[1] === 'parent-notice' &&
    (entry[3] as { kind?: string }).kind === 'unreadable')).toHaveLength(1);
});

it('withdraws the unread episode when an answer and an identical new prompt fit between scans', () => {
  const f = fixture(), c = f.child();
  c.prompt();
  const [first] = f.inbox();
  f.box.markNudged([first!.id]);
  f.time(65000); c.session.reportInputRevision++; c.prompt();
  const live = f.inbox();
  expect(live).toHaveLength(1);
  expect(live[0]?.notice?.episode).not.toBe(first!.notice!.episode);
  expect(live[0]?.text).toContain('waiting 0 min');
  expect(f.box.log()[0]).toMatchObject({ state: 'withdrawn', withdrawalReason: 'episode-replaced' });
  expect(f.audit).toContainEqual(expect.arrayContaining(['parent-notice', c.session.id,
    expect.objectContaining({ outcome: 'withdrawn', reason: 'episode-replaced', messageId: first!.id })]));
  c.session.reportInputRevision++; c.clear();
  f.time(965000); f.tick();
  expect(f.inbox()).toEqual([]);
  expect(f.box.unreadAge(965000)).toEqual([]);
  expect(f.box.log().at(-1)).toMatchObject({ state: 'withdrawn', withdrawalReason: 'pause-ended' });
});

it.each([false, true])('preserves the first terminal state when a parent read races withdrawal, read first %s', async readFirst => {
  const f = fixture(), c = f.child();
  c.prompt();
  if (readFirst) {
    f.box.once('state', () => c.exit());
    expect(f.inbox(true)).toMatchObject([{ state: 'read' }]);
  } else {
    let duringWithdrawal: unknown;
    f.box.once('state', () => { duringWithdrawal = f.inbox(true); });
    c.exit();
    expect(duringWithdrawal).toEqual([]);
  }
  expect(f.box.log()[0]?.state).toBe(readFirst ? 'read' : 'withdrawn');
  expect(f.inbox()).toEqual([]);
  expect(await f.box.waitForMessage(f.parent.claimId, { timeoutMs: 0 })).toBeUndefined();
});

it('withdraws notices from each former parent and keeps only the current handover', () => {
  const f = fixture(), c = f.child(), next = f.child(), last = f.child();
  const child = f.daemon['manager'].get(c.session.id)!;
  child.parentKind = 'claim';
  c.prompt();
  const move = (actor: string, parent: string) => f.daemon['transfers'].change(
    'reassign', child.id, f.box.participant(actor), 'client', { parent });
  expect(move(f.parent.claimId, next.session.id).status).toBe(200);
  expect(f.inbox()).toEqual([]);
  expect(f.box.inbox(next.session.id, { markRead: false })).toMatchObject([{ notice: { phase: 'handover', kind: 'prompt' } }]);
  expect(move(next.session.id, last.session.id).status).toBe(200);
  expect(f.box.inbox(next.session.id)).toEqual([]);
  c.session.reportInputRevision++; c.clear();
  expect(f.box.inbox(last.session.id)).toEqual([]);
  expect(f.box.log().map(m => m.state)).toEqual(['withdrawn', 'withdrawn', 'withdrawn']);
});

it('keeps the new episode when an older scan resumes after the prompt changes', async () => {
  const f = fixture(), child = renderedChild(f, 'generic', 70);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  const draw = (question: string) => child['renderer'].write('\x1b[2J\x1b[H' + question + '? [y/n]');
  try {
    await draw('First decision');
    await f.daemon['scanForPromptStalls']();
    const capture = child.snapshot.bind(child);
    vi.spyOn(child, 'snapshot').mockImplementationOnce(async (...args) => {
      const previous = await capture(...args);
      await draw('Next decision');
      f.daemon['refreshWaitingReport'](child);
      return previous;
    });
    await f.daemon['scanForPromptStalls']();
    expect(f.history().map(m => m.state)).toEqual(['withdrawn', 'waiting']);
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.question).toContain('Next decision');
  } finally { await child['renderer'].dispose(); }
});

it('replaces an unread handover without a pause when the first prompt arrives', () => {
  const f = fixture(), c = f.child(), dest = f.child();
  const child = f.daemon['manager'].get(c.session.id)!;
  child.parentKind = 'claim';
  const change = f.daemon['transfers'].change('reassign', child.id, f.box.participant(f.parent.claimId),
    'client', { parent: dest.session.id });
  expect(change.status).toBe(200);
  const inbox = () => f.box.inbox(dest.session.id, { markRead: false });
  expect(inbox()).toMatchObject([{ notice: { phase: 'handover' } }]);
  expect(inbox()[0]?.notice?.episode).toBeUndefined();
  c.prompt();
  expect(inbox()).toMatchObject([{ notice: { phase: 'first', kind: 'prompt' } }]);
  expect(f.box.outbox(child.id)[0]).toMatchObject({ state: 'withdrawn', withdrawalReason: 'episode-replaced' });
  c.exit();
  expect(inbox()).toEqual([]);
});

it('withdraws the notice before the process-tree kill finishes', async () => {
  const f = fixture(), c = f.child();
  c.prompt();
  let finish!: (ok: boolean) => void;
  vi.spyOn(f.daemon['manager'], 'kill').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const path = '/sessions/' + c.session.id;
  const killing = f.daemon['handleClientRequest']({ method: 'DELETE', headers: {} } as IncomingMessage,
    { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse, new URL(path, 'http://localhost'),
    ['sessions', c.session.id], 'client');
  try {
    expect(f.inbox()).toEqual([]);
    expect(f.history()).toMatchObject([{ state: 'withdrawn', withdrawalReason: 'child-ended' }]);
  } finally { finish(true); await killing; }
});

it('delivers a pending handover after the pause clears and cancels a superseded destination', () => {
  const f = fixture(), c = f.child(), incoming = f.child(), next = f.child();
  const child = f.daemon['manager'].get(c.session.id)!;
  child.parentKind = 'claim';
  const change = (actor: string, parent: string, requestId: string) => f.daemon['transfers'].change(
    'reassign', child.id, f.box.participant(actor), 'client', { parent, requestId, instanceId: f.daemon['instanceId'], expectedParentRevision: child.parentRevision });
  f.box.configure(true, () => true, new Set());
  for (const dest of [incoming, next]) {
    for (let i = 0; i < MAX_INBOX_MESSAGES; i++) f.box.send(child.id, dest.session.label, 'held');
  }
  c.prompt();
  f.time(7000);
  expect(change(f.parent.claimId, incoming.session.id, 'first-move').status).toBe(200);
  expect(change(incoming.session.id, next.session.id, 'second-move').status).toBe(200);
  c.clear();
  f.time(15000);
  for (const dest of [incoming, next]) f.box.inbox(dest.session.id, { markRead: true });
  f.daemon['notices'].spaceAvailable();
  expect(f.box.inbox(incoming.session.id)).toEqual([]);
  const handovers = f.box.inbox(next.session.id, { markRead: false });
  expect(handovers).toHaveLength(1);
  expect(handovers[0]?.notice).toEqual({ phase: 'handover', parentRevision: 3, former: incoming.session.id });
  expect(JSON.stringify(handovers)).not.toContain('second-move');
  expect(f.audit).toContainEqual(expect.arrayContaining(['parent-notice', child.id,
    expect.objectContaining({ requestId: 'second-move', outcome: 'accepted', messageId: handovers[0]?.id })]));
  expect(f.audit).toContainEqual(expect.arrayContaining(['parent-notice', child.id,
    expect.objectContaining({ requestId: 'first-move', reason: 'superseded' })]));
  expect(handovers[0]?.text).not.toMatch(/waiting|stalled|options/);
  f.tick();
  expect(f.box.inbox(next.session.id)).toHaveLength(1);
});

it('keeps the original reminder deadline through parent loss and adoption', () => {
  const f = fixture(), c = f.child(), incoming = f.child();
  f.daemon['manager'].get(c.session.id)!.parentKind = 'claim';
  c.prompt();
  expect(f.inbox(true)).toMatchObject([{ notice: { phase: 'first' } }]);
  f.time(305000);
  f.daemon['endMailboxParticipant'](f.parent.claimId);
  f.time(605000);
  const adoption = f.daemon['transfers'].change('adopt', c.session.id, f.box.participant(incoming.session.id), 'client', {});
  expect(adoption.status).toBe(200);
  const read = () => f.box.inbox(incoming.session.id, { markRead: true });
  const accepted = read();
  expect(accepted).toMatchObject([{ notice: { phase: 'handover', kind: 'prompt' } }]);
  expect(accepted[0]?.text).toContain('waiting 10 min');
  f.time(904999); f.tick();
  expect(read()).toEqual([]);
  f.time(905000); f.tick();
  expect(read()).toMatchObject([{ notice: { phase: 'reminder' } }]);
});

it('counts an overdue stalled reminder as satisfied by the handover', () => {
  const f = fixture(), c = f.child(), dest = f.child();
  f.daemon['manager'].get(c.session.id)!.parentKind = 'claim';
  c.stall({ reason: 'server-lost', description: 'sample', since: new Date(5000).toISOString() });
  f.time(965000);
  const moved = f.daemon['transfers'].change('reassign', c.session.id, f.box.participant(f.parent.claimId),
    'client', { parent: dest.session.id });
  expect(moved.status).toBe(200);
  const received = f.box.inbox(dest.session.id, { markRead: true });
  expect(received).toMatchObject([{ notice: { phase: 'handover', kind: 'stalled' } }]);
  expect(received[0]?.text).toContain('stalled 16 min');
  f.tick();
  expect(f.box.inbox(dest.session.id)).toEqual([]);
  f.time(1865000);
  f.tick();
  expect(f.box.inbox(dest.session.id)).toMatchObject([{ notice: { phase: 'reminder' } }]);
});

it('publishes a confirmed child unparented when its parent ends before launch completes', async () => {
  const f = fixture(), c = f.child(f.parent.claimId, false);
  const child = c.session as unknown as Session;
  vi.spyOn(f.daemon['manager'], 'kill').mockResolvedValue(true);
  vi.spyOn(f.daemon['manager'], 'finishStart').mockImplementation(async () => {
    await Promise.resolve();
    f.box.release(f.parent.claimId);
    return child;
  });
  expect(await f.daemon['programStarted'](child, { command: 'generated', cwd: child.cwd, parent: f.parent.claimId },
    { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse, 'generated', { name: child.id, autoSuffixed: false })).toBe(child);
  expect(child.parent).toBeUndefined();
  expect(f.box.participant(child.id)).toBeDefined();
  expect(f.audit).toContainEqual(['daemon', 'parent-ended', child.id, expect.objectContaining({ former: f.parent.claimId }), undefined]);
});

it('delivers first, 15 and 30 minute notices through a claimed inbox even after reading', async () => {
  const f = fixture();
  const c = f.child();
  c.prompt();
  const first = f.inbox(true);
  expect(first.map(m => m.notice?.phase)).toEqual(['first']);
  expect(first[0]?.text).toContain('waiting 0 min');
  const waiting = f.box.waitForMessage(f.parent.claimId, { timeoutMs: 1000 });
  f.time(905000); f.tick();
  expect((await waiting)?.text).toContain('waiting 15 min');
  expect(f.inbox(true)).toEqual([]);
  f.time(1805000); f.tick(); f.tick();
  expect(f.inbox()).toHaveLength(1);
  expect(f.inbox()[0]?.text).toContain('waiting 30 min');
  expect(JSON.stringify([first, f.inbox(), f.audit, buildNudge(first)])).not.toContain(f.privateText);
  c.exit(); f.time(2705000); f.tick();
  expect(f.inbox()).toEqual([]);
});

it('keeps the decision when a resize repaint moves a Grok radio marker', () => {
  const f = fixture();
  const c = f.child();
  c.show(['Generated request?', '1 (•) Alpha', '2 (○) Beta'].join('\n'), 'grok');
  const serial = f.inbox()[0]?.notice?.episode;
  expect(serial).toBeDefined();
  f.time(9000); c.session.reportResizeRevision++; c.clear();
  f.time(9600); c.clear();
  f.time(9800); c.show(['Generated request?', '1 (○) Alpha', '2 (•) Beta'].join('\n'), 'grok');
  expect(c.age()).toBe(4800);
  expect(f.inbox()[0]?.notice?.episode).toBe(serial);
  f.time(909800); f.tick();
  expect(f.history().map(m => m.notice?.episode)).toEqual([serial, serial]);
  expect(f.inbox().map(m => m.notice?.phase)).toEqual(['reminder']);
});

it('reports fixed OpenCode controls without a selection, private request or display controls', () => {
  const f = fixture();
  const c = f.child();
  c.session.label = 'sample\u202e\nworker';
  c.show(['  ┃  △ Permission required', '  ┃  ' + f.privateText, '  ┃  Allow once   Always allow   Reject'].join('\n'), 'opencode');
  const [mail] = f.inbox();
  expect(mail?.notice?.kind).toBe('permission');
  expect(mail?.text).toContain('options ["Allow once","Always allow","Reject"]');
  expect(mail?.text).toContain('generic');
  expect(mail?.text).not.toMatch(/[\n\u202e]/u);
  expect(JSON.stringify([mail, f.audit])).not.toContain(f.privateText);
  c.show(['  ┃  △ Permission required', '  ┃  Another generated request', '  ┃  Allow once   Always allow   Reject'].join('\n'), 'opencode');
  const second = f.inbox()[0];
  expect(second?.notice?.episode).toBeDefined();
  expect(second?.notice?.episode).not.toBe(mail?.notice?.episode);
});

it('cancels a due reminder on claim lapse even when a new claimant takes its name', () => {
  const f = fixture();
  const c = f.child();
  c.prompt(); expect(f.inbox(true)).toHaveLength(1);
  const name = f.box.participant(f.parent.claimId)!.name;
  f.time(1805000); f.tick();
  expect(c.session.parent).toBeUndefined();
  const replacement = f.box.claim(name);
  f.time(2705001); f.tick();
  expect(f.box.inbox(replacement.claimId)).toEqual([]);
});

it('accepts a whole live reminder interval and rejects unrepresentable durations', () => {
  expect(parseConfigCandidate('{"supervision":{"reminderMinutes":2}}').config.supervision?.reminderMinutes).toBe(2);
  for (const value of [0, -1, 0.5, '2', Number.MAX_SAFE_INTEGER]) {
    expect(parseConfigCandidate(JSON.stringify({ supervision: { reminderMinutes: value } })).reason).toBeTruthy();
  }
});

it('takes the settled stall age and cancels the covered prompt', () => {
  const f = fixture();
  const c = f.child();
  c.prompt(); f.time(6000);
  const stall = { reason: 'server-lost', description: f.privateText, since: new Date(5000).toISOString() };
  c.stall(stall); c.stall(stall);
  expect(f.inbox().map(m => m.notice?.kind)).toEqual(['stalled']);
  expect(JSON.stringify(f.audit)).toContain('"ageMs":1000');
  expect(f.inbox()[0]?.text).not.toContain(f.privateText);
  c.stall(); f.time(906000); f.tick();
  expect(f.inbox()).toEqual([]);
});

it('retries denied and disabled mail on config changes and coalesces full-inbox retries', () => {
  const f = fixture();
  const c = f.child();
  f.box.configure(false, () => false, new Set());
  c.prompt(); expect(f.inbox()).toHaveLength(0);
  f.box.configure(true, () => false, new Set());
  f.daemon['notices']?.configure(1);
  f.box.configure(true, () => true, new Set());
  for (let i = 0; i < 200; i++) f.box.send(c.session.id, f.box.participant(f.parent.claimId)!.name, 'generated');
  f.daemon['notices']?.configure(1);
  expect(f.inbox(true)).toHaveLength(200);
  f.daemon['notices']?.spaceAvailable();
  expect(f.inbox(true)[0]?.notice?.phase).toBe('first');
  f.time(125000); f.daemon['notices']?.configure(2);
  expect(f.inbox(true)).toHaveLength(1);
  expect(f.daemon['notices'].counts).toMatchObject({ deferred: 1, refused: 2 });
});

it('wakes a waiting reader before audit recovery and retries its acceptance metadata after the pause ends', async () => {
  const f = fixture();
  const c = f.child();
  const waiting = f.box.waitForMessage(f.parent.claimId, { timeoutMs: 1000 });
  const append = f.daemon['appendNoticeAudit'];
  f.daemon['appendNoticeAudit'] = () => { throw Error('generated fault'); };
  c.prompt();
  expect(f.inbox()[0]?.id).toBe('m1');
  expect((await waiting)?.id).toBe('m1');
  c.exit();
  f.time(10000); f.tick();
  expect(f.daemon['notices'].counts.pendingAudits).toBe(1);
  f.daemon['appendNoticeAudit'] = append;
  f.time(15000); f.tick(); f.tick();
  expect(f.daemon['notices'].counts.pendingAudits).toBe(0);
  expect(f.audit.filter(a => Array.isArray(a) && a[1] === 'parent-notice')).toMatchObject([
    ['daemon', 'parent-notice', c.session.id, { messageId: 'm1', outcome: 'accepted' }],
  ]);
  expect(f.inbox()).toEqual([]);
  expect(JSON.stringify(f.audit)).not.toContain(f.privateText);
});

it.each([false, true])('writes a live wait result when the child exits an extra microtask later %s', async later => {
  const f = fixture(), child = f.child(), peer = f.child();
  const request = { method: 'GET', headers: { 'x-shellpuppet-claim': f.parent.claimId,
    'x-shellpuppet-claim-secret': f.parent.secret } } as unknown as IncomingMessage;
  const response = Object.assign(new EventEmitter(), { writeHead: vi.fn(), end: vi.fn((body: string) => {
    const { message } = JSON.parse(body) as { message: { id: string; text: string } };
    expect(f.box.log({ participantId: f.parent.claimId }).find(entry => entry.id === message.id)?.state).toBe('read');
    expect(f.box.inbox(f.parent.claimId, { markRead: false }).find(entry => entry.id === message.id)).toBeUndefined();
    if (!later) expect(message.text).toBe('peer ruling');
  }) });
  const wait = f.daemon['handleMessages'](request, response as unknown as ServerResponse,
    new URL('http://localhost/messages/wait?timeoutMs=1000'), ['messages', 'wait'], 'client');
  child.prompt();
  const replace = () => {
    child.exit();
    f.box.send(peer.session.id, f.box.participant(f.parent.claimId)!.name, 'peer ruling');
  };
  queueMicrotask(later ? () => queueMicrotask(replace) : replace);
  await wait;
  expect(response.end).toHaveBeenCalledTimes(1);
});

it('keeps mail unread when the HTTP wait client disconnects before a send', async () => {
  const f = fixture();
  const sender = f.child();
  const request = Object.assign(new EventEmitter(), { method: 'GET', aborted: false,
    headers: { 'x-shellpuppet-claim': f.parent.claimId, 'x-shellpuppet-claim-secret': f.parent.secret } });
  const response = Object.assign(new EventEmitter(), { destroyed: false, writeHead: vi.fn(), end: vi.fn() });
  const wait = f.daemon['handleMessages'](request as unknown as IncomingMessage,
    response as unknown as ServerResponse,
    new URL('http://localhost/messages/wait?timeoutMs=1000'), ['messages', 'wait'], 'client');
  request.aborted = true;
  response.destroyed = true;
  request.emit('close');
  const sent = f.box.send(sender.session.id, f.box.participant(f.parent.claimId)!.name, 'after disconnect');
  await wait;
  expect(response.end).not.toHaveBeenCalled();
  expect(f.box.inbox(f.parent.claimId, { markRead: false })).toMatchObject([{ id: sent.id, state: 'waiting' }]);
  expect(await f.box.waitForMessage(f.parent.claimId)).toMatchObject({ id: sent.id, state: 'read' });
});

it('keeps queued mail unread when the wait response is already destroyed', async () => {
  const f = fixture();
  const sender = f.child();
  const sent = f.box.send(sender.session.id, f.box.participant(f.parent.claimId)!.name, 'queued');
  const request = { method: 'GET', headers: { 'x-shellpuppet-claim': f.parent.claimId,
    'x-shellpuppet-claim-secret': f.parent.secret } } as unknown as IncomingMessage;
  const response = Object.assign(new EventEmitter(), { destroyed: true, writeHead: vi.fn(), end: vi.fn() });
  await f.daemon['handleMessages'](request, response as unknown as ServerResponse,
    new URL('http://localhost/messages/wait?timeoutMs=1000'), ['messages', 'wait'], 'client');
  expect(response.end).not.toHaveBeenCalled();
  expect(f.box.inbox(f.parent.claimId, { markRead: false })).toMatchObject([{ id: sent.id, state: 'waiting' }]);
});

it('keeps queued mail unread when the request socket is destroyed before close events', async () => {
  const f = fixture();
  const sender = f.child();
  const sent = f.box.send(sender.session.id, f.box.participant(f.parent.claimId)!.name, 'queued');
  const request = { method: 'GET', aborted: false, socket: { destroyed: true },
    headers: { 'x-shellpuppet-claim': f.parent.claimId, 'x-shellpuppet-claim-secret': f.parent.secret } };
  const response = Object.assign(new EventEmitter(), { destroyed: false, writeHead: vi.fn(), end: vi.fn() });
  await f.daemon['handleMessages'](request as unknown as IncomingMessage,
    response as unknown as ServerResponse,
    new URL('http://localhost/messages/wait?timeoutMs=1000'), ['messages', 'wait'], 'client');
  expect(f.audit.filter(row => Array.isArray(row) && row[1] === 'msg-read')).toEqual([]);
  expect(f.box.inbox(f.parent.claimId, { markRead: false })).toMatchObject([{ id: sent.id, state: 'waiting' }]);
  expect(response.end).not.toHaveBeenCalled();
});

it.each([false, true])('retries each pending withdrawal on stop, with a persistent first fault %s', persistent => {
  const f = fixture(), first = f.child(), second = f.child();
  first.prompt(); second.prompt();
  const append = f.daemon['appendNoticeAudit']!;
  const writes: string[] = [];
  const logged = vi.spyOn(f.daemon['logger'], 'error');
  f.daemon['appendNoticeAudit'] = (...args) => {
    const id = String(args[3]?.messageId);
    const retry = writes.includes(id);
    writes.push(id);
    if (!retry || (persistent && id === 'm1')) throw Error('audit file unavailable');
    append(...args);
  };
  f.box.withdrawNotices('daemon-stopped', {});
  f.daemon['notices'].stop();
  expect(writes).toEqual(['m1', 'm2', 'm1', 'm2']);
  expect(f.daemon['notices'].counts.pendingAudits).toBe(0);
  const saved = f.audit.filter(row => Array.isArray(row) && row[1] === 'parent-notice' &&
    (row[3] as Record<string, unknown>).outcome === 'withdrawn');
  expect(saved).toHaveLength(persistent ? 1 : 2);
  if (persistent) {
    expect(logged).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      messageId: 'm1', reason: 'daemon-stopped', error: expect.stringContaining('audit file unavailable') as string,
    }));
  } else expect(logged).not.toHaveBeenCalled();
});

it.each([[1, 15], [30, 15], [200, 15], [30, 1]])('delivers %i simultaneous reminders at their %i minute deadline', async (count, minutes) => {
  const f = fixture();
  f.daemon['notices']?.configure(minutes);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  const detected = new Map<string, number>(), inserted = new Map<string, number>(), published = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    const session = f.child().session as unknown as Session;
    session.getScreen = () => 'Generated decision? [y/n]';
    session.snapshot = () => Promise.resolve({ screen: session.getScreen() } as Awaited<ReturnType<Session['snapshot']>>);
    session.answerablePrompt = screen => {
      const prompt = detectPrompt(screen);
      detected.set(session.id, performance.now());
      return prompt;
    };
    f.daemon['sessionFeed'].add(session.summary());
  }
  f.box.on('message', event => { inserted.set(event.from.id, performance.now()); });
  const unsubscribe = f.daemon.subscribeDashboardFeed(frame => {
    if (frame.type === 'session-updated' && frame.session.waitingOnPrompt) published.set(frame.session.id, performance.now());
  });
  const began = performance.now();
  await f.daemon['scanForPromptStalls']();
  unsubscribe();
  expect(f.inbox(true)).toHaveLength(count);
  expect(published.size).toBe(count);
  const rows = [...detected].map(([id, at]) => {
    const sent = inserted.get(id)!, visible = published.get(id)!;
    expect(visible).toBeGreaterThanOrEqual(sent);
    return [at - began, sent - at, visible - sent] as const;
  });
  const measurementFile = process.env['SP_PARENT_MEASURE_FILE'];
  if (measurementFile) {
    const max = (i: 0 | 1 | 2) => Number(Math.max(...rows.map(row => row[i])).toFixed(3));
    appendFileSync(measurementFile, JSON.stringify({ children: count, minutes, lastDetectionMs: max(0), maxInsertionMs: max(1), maxPublicationMs: max(2) }) + '\n');
  }
  f.time(5000 + minutes * 60000 - 1); f.tick();
  expect(f.inbox()).toHaveLength(0);
  f.time(5000 + minutes * 60000); f.tick(); f.tick();
  const reminders = f.inbox();
  expect(reminders.filter(m => m.notice?.phase === 'reminder')).toHaveLength(count);
  expect(new Set(reminders.map(m => m.from.id)).size).toBe(count);
  expect(f.daemon['notices'].counts.maxLatenessMs).toBe(0);
});

it('shares one freed slot between overdue reminders and first notices and coalesces missed intervals', () => {
  const f = fixture();
  const early = f.child(), next = f.child();
  early.prompt(); next.prompt();
  f.inbox(true);
  const name = f.box.participant(f.parent.claimId)!.name;
  for (let i = 0; i < MAX_INBOX_MESSAGES; i++) f.box.send(early.session.id, name, 'generated');
  f.time(905000); f.tick();
  f.time(905100);
  const late = f.child();
  late.prompt();
  // The poller stays active while the inbox is full and the insertions are overdue.
  for (const time of [1205000, 2105000]) {
    f.time(time);
    expect(f.box.expiredClaims()).not.toContain(f.parent.claimId);
    expect(f.box.verifyClaim(f.parent.claimId, f.parent.secret)).toBe(true);
  }
  f.time(2705000);
  const accepted: string[] = [];
  for (let i = 0; i < 3; i++) {
    f.box.inbox(f.parent.claimId, { limit: 1, markRead: true });
    f.daemon['notices'].spaceAvailable();
    accepted.push(f.inbox().at(-1)!.from.id);
  }
  expect(accepted).toEqual([early.session.id, next.session.id, late.session.id]);
  expect(f.daemon['notices'].counts.maxLatenessMs).toBe(1800000);
  expect(f.inbox().filter(m => m.notice?.phase === 'reminder')).toHaveLength(2);
});

it('keeps both links when two reminders settle an authenticated wait at the expiry boundary', async () => {
  const f = fixture();
  f.box.configure(true, () => true, new Set(), 1);
  f.daemon['notices'].configure(1);
  const children = [f.child(), f.child()];
  for (const c of children) c.prompt();
  f.inbox(true);
  const wait = f.box.waitForMessage(f.parent.claimId, { timeoutMs: 1000, refreshClaim: true });
  f.time(65000); f.tick();
  expect((await wait)?.notice?.phase).toBe('reminder');
  expect(children.map(c => c.session.parent)).toEqual([f.parent.claimId, f.parent.claimId]);
  expect(f.box.inbox(f.parent.claimId).map(m => m.notice?.phase)).toEqual(['reminder']);
  f.time(125000); f.tick();
  expect(f.box.participant(f.parent.claimId)).toBeUndefined();
});

it('keeps list age and reminder deadlines on elapsed time when UTC changes', () => {
  const f = fixture(), parent = f.child().session, c = f.child(parent.id);
  const read = () => f.box.inbox(parent.id);
  c.prompt(); read();
  f.time(65000); f.utcOffset(-86400000);
  expect(c.age()).toBe(60000);
  f.daemon['notices']?.configure(1);
  expect(read()[0]?.text).toContain('waiting 1 min');
  f.utcOffset(30000); f.time(125000); f.tick();
  expect(c.age()).toBe(120000);
  expect(read()[0]?.text).toContain('waiting 2 min');
});

it('retains detector alert timing while expiring an incomplete resize after one second', () => {
  const f = fixture(), c = f.child();
  c.prompt(); const serial = f.inbox(true)[0]!.notice!.episode;
  f.time(24999); c.prompt(); expect(f.events).toEqual([]);
  f.time(25000); c.prompt(); expect(f.events).toEqual(['prompt-stall']);
  c.session.reportResizeRevision++; c.clear();
  f.time(25600); c.clear();
  f.time(26000); c.clear();
  expect(f.events).toEqual(['prompt-stall', 'prompt-clear']);
  c.prompt(); expect(c.age()).toBe(0);
  expect(f.inbox()[0]?.notice?.episode).not.toBe(serial);
  expect(f.viewer).toEqual(f.events);
});

it('distinguishes generated approval stages with identical controls and omits captured custom options', () => {
  const f = fixture(), c = f.child();
  const frame = (stage: number) => ['Would you like to run the following command?', '  Stage ' + String(stage) + '/2',
    '  ' + f.privateText, '⟩ 1. Approve', '  2. Abort the entire command (esc)'].join('\n');
  c.show(frame(1), 'muse'); c.show(frame(2), 'muse');
  const custom = compileDialogs([{ name: 'generated', title: '^Generated title$', choices: '^Option .+$' }]);
  const captured = dialogPrompt(['Generated title', 'Option ' + f.privateText], custom.dialogs);
  expect(captured?.options).toEqual(['Option ' + f.privateText]);
  f.daemon['updatePromptState'](c.session as unknown as Session, captured);
  expect(new Set(f.history().map(m => m.notice?.episode)).size).toBe(3);
  expect(JSON.stringify([f.history(), f.audit])).not.toContain(f.privateText);
  f.daemon['updatePromptState'](c.session as unknown as Session, null, true);
  f.time(905000); f.tick();
  expect(f.inbox()).toEqual([]);
});

it.each([1, 30, 200])('measures a burst of %i notices separately from guarded three-id wake-ups', async count => {
  const f = fixture(), recipient = f.child().session;
  const parent = recipient as unknown as Session;
  let draft = true;
  const batches: number[] = [];
  parent.pendingSchedule = () => undefined;
  parent.deliverMailNudge = (batch, _now, wrote, confirm) => {
    if (draft || !batch) return Promise.resolve({ outcome: 'wait' });
    batches.push(batch.ids.length);
    wrote?.(); confirm?.(batch.ids, true);
    return Promise.resolve({ outcome: 'sent', ids: batch.ids, queued: true });
  };
  for (let i = 0; i < count; i++) f.child(parent.id).prompt();
  expect(f.box.inbox(parent.id, { markRead: false })).toHaveLength(count);
  await f.daemon['nudges'].tick();
  expect(batches).toEqual([]);
  draft = false;
  for (let i = 0; i < Math.ceil(count / 3); i++) {
    f.time(10000 + i * 30000);
    await f.daemon['nudges'].tick();
  }
  expect(batches).toHaveLength(Math.ceil(count / 3));
  expect(batches[0]).toBe(Math.min(3, count));
  expect(batches.reduce((a, b) => a + b, 0)).toBe(count);
  expect(f.box.inbox(parent.id, { markRead: false }).every(m => m.state === 'nudged')).toBe(true);
});

it('scans only the final native attempt when a retry reuses a provisional id', async () => {
  const f = fixture();
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  const first = f.child(f.parent.claimId, false).session as unknown as Session;
  const manager = f.daemon['manager'];
  const discarded = vi.fn(() => Promise.resolve({ screen: 'Discarded choice? [y/n]' }));
  Object.assign(first, { snapshot: discarded, answerablePrompt: detectPrompt });
  let finish!: (s: Session) => void;
  vi.spyOn(manager, 'finishStart').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const response = { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;
  const pending = f.daemon['programStarted'](first, { command: 'generated', cwd: first.cwd, parent: f.parent.claimId },
    response, 'generated', { name: first.label, autoSuffixed: false });
  await f.daemon['scanForPromptStalls']();
  expect(discarded).not.toHaveBeenCalled();
  expect(f.inbox()).toHaveLength(0);
  const current = Object.assign({}, first, {
    snapshot: () => Promise.resolve({ screen: 'Final choice? [y/n]' }),
    getScreen: () => 'Final choice? [y/n]', onExit: () => () => {}, onStall: () => () => {},
  }) as unknown as Session;
  manager['sessions'].set(first.id, current);
  finish(current);
  expect(await pending).toBe(current);
  expect(f.inbox().map(m => m.notice?.phase)).toEqual(['first']);
  expect(f.daemon['promptStates'].get(first.id)?.prompt.question).toContain('Final choice');
});

it('rotates recipients when only one global mailbox slot becomes available at a time', () => {
  const f = fixture();
  const second = f.box.claim('outside-' + randomUUID().slice(0, 8));
  const hooks = f.daemon['notices']['hooks'];
  const send = hooks.send.bind(hooks);
  const accepted: string[] = [];
  let slots = 0;
  vi.spyOn(hooks, 'send').mockImplementation((...args) => {
    if (!slots) throw new MailboxError('mailbox-full', 'Generated capacity limit');
    const sent = send(...args);
    if (sent === true) { slots--; accepted.push(args[0].recipient); }
    return sent;
  });
  for (const id of [f.parent.claimId, f.parent.claimId, second.claimId, second.claimId]) f.child(id).prompt();
  for (let i = 0; i < 4; i++) { slots++; f.daemon['notices'].spaceAvailable(); }
  expect(accepted).toEqual([f.parent.claimId, second.claimId, f.parent.claimId, second.claimId]);
});

it('records the first disposition before publishing WAITING at claim expiry', () => {
  const f = fixture(), c = f.child();
  const dispositions = () => f.audit.filter(row => Array.isArray(row) && row[1] === 'parent-notice');
  const snapshots: number[] = [];
  f.daemon['sessionFeed'].add(c.session.summary() as ReturnType<Session['summary']>);
  const off = f.daemon.subscribeDashboardFeed(frame => {
    if (frame.type === 'session-updated' && frame.session.waitingOnPrompt) snapshots.push(dispositions().length);
  });
  f.time(1805000); c.prompt(); off();
  expect(snapshots[0]).toBe(1);
  expect(dispositions()).toHaveLength(1);
  expect((dispositions()[0] as unknown[])[3]).toMatchObject({ phase: 'first', kind: 'prompt', reason: 'no-live-parent', episode: 1 });
  expect(f.box.log()).toHaveLength(0);
});

it('starts the reminder clock at insertion before observers and acceptance audit', () => {
  const f = fixture(), c = f.child();
  const times: number[] = [];
  f.daemon['notices'].configure(1);
  f.box.on('message', () => {
    times.push(f.daemon['monotonic']());
    if (times.length === 1) f.time(10000);
  });
  const append = f.daemon['appendNoticeAudit']!;
  f.daemon['appendNoticeAudit'] = (...args) => {
    if (args[3]?.['messageId'] === 'm1' && args[3]?.['outcome'] === 'accepted') f.time(8000);
    append(...args);
  };
  c.prompt();
  f.time(64999); f.tick(); f.time(65000); f.tick();
  expect(times).toEqual([8000, 65000]);
  expect(f.daemon['notices'].counts.maxLatenessMs).toBe(0);

  const closing = fixture(), child = closing.child();
  closing.box.once('message', () => closing.daemon['endMailboxParticipant'](closing.parent.claimId));
  child.prompt();
  const outcomes = closing.audit.filter(row => Array.isArray(row) && row[1] === 'parent-notice');
  expect(outcomes).toHaveLength(2);
  expect(outcomes).toContainEqual(expect.arrayContaining([expect.objectContaining({ outcome: 'accepted', phase: 'first' })]));
  expect(outcomes).toContainEqual(expect.arrayContaining([expect.objectContaining({ outcome: 'withdrawn', reason: 'parent-ended' })]));
});

it('discards a due notice when the current screen clears or the native program ends', () => {
  const f = fixture();
  const question = 'Proceed with generated work? [y/n]';
  let screen = question;
  const a = f.child(), b = f.child();
  for (const c of [a, b]) {
    Object.assign(c.session, { getScreen: () => screen, answerablePrompt: detectPrompt });
    c.show(question, 'generic');
  }
  f.inbox(true);
  screen = 'Finished.';
  Object.assign(b.session, { getScreen: () => question, programEnded: true });
  f.time(905000); f.tick();
  expect(f.inbox()).toEqual([]);

  const ended = f.child();
  Object.assign(ended.session, { programEnded: true });
  ended.prompt();
  expect(f.inbox()).toEqual([]);
  const disposition = f.audit.find(row => Array.isArray(row) && row[1] === 'parent-notice' && row[2] === ended.session.id);
  expect((disposition as unknown[])?.[3]).toMatchObject({ reason: 'child-ended', phase: 'first' });
});

it('preserves a newly published decision while an older scan awaits a snapshot', async () => {
  const f = fixture();
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  const old = f.child().session;
  let resume!: (value: { screen: string }) => void;
  Object.assign(old, { snapshot: () => new Promise(resolve => { resume = resolve; }), answerablePrompt: detectPrompt });
  const scan = f.daemon['scanForPromptStalls']();
  const c = f.child(f.parent.claimId, false).session as unknown as Session;
  const screen = 'New generated task? [y/n]';
  Object.assign(c, { getScreen: () => screen, snapshot: () => Promise.resolve({ screen }), answerablePrompt: detectPrompt,
    onExit: () => () => {} });
  vi.spyOn(f.daemon['manager'], 'finishStart').mockResolvedValue(c);
  const response = { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;
  expect(await f.daemon['programStarted'](c, { command: 'generated', cwd: c.cwd, parent: f.parent.claimId },
    response, 'generated', { name: c.label, autoSuffixed: false })).toBe(c);
  resume({ screen: '' }); await scan;
  expect(f.daemon['listWithPrompts']().find(row => row.id === c.id)?.waitingOnPrompt).toBeDefined();
  Object.assign(old, { snapshot: () => Promise.resolve({ screen: '' }) });
  await f.daemon['scanForPromptStalls']();
  expect(f.inbox().map(m => m.notice?.phase)).toEqual(['first']);
});

it('keeps elapsed age on a visible grace row after input and a backwards UTC change', () => {
  const f = fixture(), c = f.child();
  c.prompt();
  f.time(8000); f.utcOffset(-60000); c.session.reportInputRevision++; c.clear();
  expect(c.age()).toBe(3000);
  expect(f.daemon['waitingSessions'](true, { list: true })[0]?.waitingMs).toBe(3000);
});

it('compares complete OpenCode rows including aligned columns and hard breaks', () => {
  const f = fixture(), c = f.child();
  const show = (rows: string[]) => {
    const panel = (text: string, side = '') => ('  ┃  ' + text).padEnd(54) + side;
    const drawn = rows.map(row => {
      const [request, side] = row.split('             status ');
      return panel(request!, side);
    });
    c.show([panel('△ Permission required', 'Sidebar'), ...drawn, '  ┃   Allow once   Reject'].join('\n'), 'opencode');
  };
  show(['inspect "a b"             status A']);
  show(['inspect "a b"             status B']);
  expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first']);
  show(['inspect "a  b"             status B']);
  expect(f.history()).toHaveLength(3);
  show(['inspect', '"a  b"             status C']);
  expect(f.history()).toHaveLength(4);
  show(['inspect "a        b"             status C']);
  expect(f.history()).toHaveLength(5);
  show(['inspect "unfinished value']);
  show(['inspect "unfinished value']);
  expect(f.history()).toHaveLength(6);
  show(['inspect "unfinished  value']);
  expect(f.history()).toHaveLength(7);
  show(['inspect        first-file']);
  show(['inspect        second-file']);
  expect(f.history()).toHaveLength(9);
  for (const suffix of ['one', 'two']) {
    c.show(['  ┃  △ Permission required        Esc to close', '  ┃  inspect generated-input-with-a-long-name-' + suffix,
      '  ┃   Allow once   Reject'].join('\n'), 'opencode');
  }
  expect(f.history()).toHaveLength(11);
});

it.each(['inbox', 'global'] as const)('saves freed bytes for the older notice at the %s byte cap', scope => {
  const f = fixture(), older = f.child(), newer = f.child();
  older.session.label = 'x'.repeat(2000);
  const name = f.box.participant(f.parent.claimId)!.name;
  f.box.configure(true, () => true, new Set());
  const small = 128, count = 64;
  for (let i = 0; i < count; i++) f.box.send(newer.session.id, name, 'x'.repeat(small));
  const fill = (recipient: string, bytes: number) => {
    while (bytes > 0) {
      const chunk = Math.min(bytes, 16384);
      f.box.send(newer.session.id, recipient, 'x'.repeat(chunk)); bytes -= chunk;
    }
  };
  fill(name, 1024 * 1024 - count * small);
  if (scope === 'global') {
    // Free the parent's local capacity, leaving the daemon byte cap binding.
    f.box.inbox(f.parent.claimId, { markRead: true });
    for (let i = 0; i < 8; i++) {
      const id = 'padding-' + String(i);
      f.box.register({ kind: 'session', id, name: id });
      if (i === 0) for (let j = 0; j < count; j++) f.box.send(newer.session.id, id, 'x'.repeat(small));
      fill(id, 1024 * 1024 - (i === 0 ? count * small : 0));
    }
  }
  older.prompt('Older generated decision');
  expect(f.box.log().some(m => m.notice)).toBe(false);
  if (scope === 'inbox') {
    const otherParent = f.box.claim('independent-parent');
    f.child(otherParent.claimId).prompt();
    expect(f.box.inbox(otherParent.claimId)).toHaveLength(1);
  }
  for (let i = 0; i < count; i++) {
    f.box.inbox(scope === 'global' ? 'padding-0' : f.parent.claimId, { markRead: true, limit: 1 });
    f.daemon['notices'].spaceAvailable();
    newer.prompt('New generated decision ' + String(i));
    newer.clear();
    if (f.box.log().some(m => m.notice && m.from.id === older.session.id)) break;
  }
  const accepted = f.box.log().filter(m => m.notice && m.to.id === f.parent.claimId);
  expect(accepted[0]?.from.id).toBe(older.session.id);
});

it('classifies the old Grok command box as permission and ordinary radio choices as prompts', () => {
  const f = fixture(), c = f.child();
  const box = ['  │', '  │  > Inspect generated input?', '  │  $ ' + f.privateText,
    '  │', '  │  1 (●) Continue', '  │  2 (○) Cancel'].join('\n');
  c.show(box, 'grok');
  c.show('Generated choice?\n1 (●) First\n2 (○) Second', 'grok');
  expect(f.history().map(m => m.notice?.kind)).toEqual(['permission', 'prompt']);
  expect(JSON.stringify([f.inbox(), f.audit])).not.toContain(f.privateText);
});

it.each([
  ['aligned operand', (operand: string) => ['$ inspect            ' + operand]],
  ['indented continuation', (operand: string) => ['$ inspect', '       ' + operand]],
] as const)('opens a distinct OpenCode approval for a changed %s', (_name, rows) => {
  const f = fixture(), c = f.child();
  for (const name of ['first-file', 'second-file']) {
    c.show(['  ┃  △ Permission required', ...rows(name).map(row => '  ┃  ' + row), '  ┃   Allow once   Reject'].join('\n'), 'opencode');
    f.time(8500);
  }
  expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first']);
  expect(c.age()).toBe(0);
});

it('keeps every column of the prompt rows after wide characters', () => {
  const f = fixture(), c = f.child();
  for (const sidebar of ['First', 'Other']) {
    c.show(['  ┃  △ Permission required'.padEnd(41) + 'Panel', '  ┃  $ inspect 文件'.padEnd(39) + sidebar,
      '  ┃   Allow once   Reject'].join('\n'), 'opencode');
    f.time(8500);
  }
  expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first']);
  expect(c.age()).toBe(0);
});

it.each([false, true])('keeps different Grok commands apart with a headline present = %s', headline => {
  const f = fixture(), c = f.child();
  const controls = ['  │', '  │  1 (●) Allow', '  │  2 (○) Deny'];
  for (const operand of headline ? ['a b', 'a  b'] : ['first', 'second']) {
    c.show(['  │', ...(headline ? ['  │  > Allow this command?'] : []), '  │  $ inspect "' + operand + '"', ...controls].join('\n'), 'grok');
  }
  c.show(controls.join('\n'), 'grok');
  f.time(905000); f.tick();
  expect(f.history().map(m => [m.notice?.kind, m.notice?.phase])).toEqual([
    ['permission', 'first'], ['permission', 'first'], ['prompt', 'first'], ['prompt', 'reminder'],
  ]);
});

it.each(['$ inspect sample', 'inspect sample'])('identifies a cropped Grok permission at the top of the viewport with %s', command => {
  const f = fixture(), c = f.child();
  c.show(['  │  > Allow this command?', '  │  ' + command, '  │', '  │  1 (●) Allow', '  │  2 (○) Deny'].join('\n'), 'grok');
  expect(f.inbox()[0]?.notice?.kind).toBe('permission');
});

it('preserves significant spaces in question text, command rows and options', () => {
  const f = fixture(), c = f.child();
  const screens = ['Use "a b"? [y/n]', 'Use "a  b"? [y/n]', 'Allow command?\n1 (●) Use a b\n2 (○) Stop',
    'Allow command?\n1 (●) Use a  b\n2 (○) Stop'];
  for (const screen of screens) c.show(screen, 'generic');
  expect(f.history().map(m => m.notice?.phase)).toEqual(screens.map(() => 'first'));
});

it('starts a new age for a decision observed during a paste before the remaining chunks arrive', async () => {
  const f = fixture(), c = f.child();
  let chunks = 0;
  const pty = { pid: 0, cols: 80, rows: 24, onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }),
    write: () => { if (++chunks === 1) queueMicrotask(observe); }, resize() {}, kill() {} };
  const live = new Session(c.session.id, { command: process.execPath, shell: false, cwd: c.session.cwd,
    parent: f.parent.claimId, parentKind: 'claim' }, { platform: 'linux', spawn: () => pty as unknown as IPty });
  f.daemon['manager']['sessions'].set(live.id, live);
  function observe() { f.daemon['updatePromptState'](live, live.answerablePrompt(live.getScreen())); }
  try {
    await live['renderer'].write('Proceed with work? [y/n]');
    await live.writeWithResult('x'.repeat(4096));
    expect(chunks).toBe(4);
    expect(f.inbox().map(m => m.notice?.phase)).toEqual(['first']);
    f.time(9000); await live.resize(90, 24); observe();
    expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first']);
    expect(c.age()).toBe(0);
  } finally { await live['renderer'].dispose(); }
});

it('delivers deferred mail between scans without changing the badge or its public events', () => {
  const f = fixture(), c = f.child();
  f.box.configure(false, () => true, new Set());
  c.prompt(); f.time(24000); c.prompt();
  f.time(25000); f.box.configure(true, () => true, new Set()); f.daemon['notices'].configure(15);
  expect(f.inbox().map(m => m.notice?.phase)).toEqual(['first']);
  expect(f.daemon['promptStates'].get(c.session.id)?.alerted).toBe(false);
  c.clear(); f.time(30000); c.clear();
  expect(f.events).toEqual([]);
  expect(f.viewer).toEqual([]);
});

it.each(['first', 'reminder'] as const)('records a %s disposition when the parent expires during recognition', phase => {
  const f = fixture(), c = f.child();
  const allowed = phase === 'reminder';
  f.box.configure(allowed, () => true, new Set(), 1);
  f.daemon['notices'].configure(1);
  c.prompt(); f.time(5003); f.box.touchClaim(f.parent.claimId);
  const accepted: number[] = [];
  f.box.on('message', () => accepted.push(f.daemon['monotonic']()));
  const read = c.session.answerablePrompt;
  c.session.answerablePrompt = screen => { const result = read(screen); f.time(65010); return result; };
  f.time(65000); f.box.configure(true, () => true, new Set(), 1);
  f.daemon['notices'].configure(1);
  expect(accepted).toEqual([]);
  expect(f.box.participant(f.parent.claimId)).toBeUndefined();
  expect(f.audit).toContainEqual(expect.arrayContaining(['parent-notice', c.session.id,
    expect.objectContaining({ phase, reason: 'no-live-parent' })]));
});

it('installs the live reminder interval before a changed rule opens another child', async () => {
  const f = fixture(), older = f.child(), newer = f.child();
  const d = f.daemon;
  vi.spyOn(d as unknown as { requireHomeOwner(): { kind: string } }, 'requireHomeOwner').mockReturnValue({ kind: 'record' });
  vi.spyOn(ConfigPermissions.prototype, 'secureHome').mockRejectedValue(new Error('Unexpected configuration reader startup'));
  Object.assign(d, { preparedBoot: {
    permissions: { verifiedHome: () => older.session.cwd, close() {} },
    candidate: parseConfigCandidate(JSON.stringify({ messaging: { enabled: true, allow: ['parent-child'] } })),
  } });
  await d['prepareConfig']();
  const apply = (minutes: number, dialogs: { name: string; title: string; choices: string }[]) =>
    readingContext.run(d['readings'], () => d['reload']!.reconcile({
      text: JSON.stringify({ supervision: { reminderMinutes: minutes }, messaging: { enabled: true, allow: ['parent-child'] },
        prompts: { dialogs } }), current: () => true, recheckDirectory: () => Promise.resolve(true),
    }));
  const mail = () => f.history().map(m => [m.from.id, m.notice?.phase]);
  try {
    await apply(1, []);
    older.prompt(); newer.show('Generated approval\nAllow    Decline', 'generic');
    f.time(65000);
    await apply(15, [{ name: 'generated', title: '^Generated approval$', choices: '^Allow +Decline$' }]);
    expect(d['reload']!.status.outcome).toBe('applied');
    const first = [[older.session.id, 'first'], [newer.session.id, 'first']];
    expect(mail()).toEqual(first);
    f.time(905000); f.tick();
    expect(mail()).toEqual([...first, [older.session.id, 'reminder']]);
    f.time(965000); readingContext.run(d['readings'], f.tick);
    expect(mail()).toEqual([...first, [older.session.id, 'reminder'], [newer.session.id, 'reminder']]);
  } finally { d['configPermissions']?.close(); }
});

it('reads a pending Muse approval for mail without changing the scanner settling clock', () => {
  const read = createPromptReader('muse');
  const screen = (operand: string) => ['Would you like to run the following command?', '  Stage 1/2',
    '  inspect ' + operand, '⟩ 1. Approve', '  2. Abort the entire command (esc)'].join('\n');
  expect(read(screen('one'), 1000)).toBeNull();
  expect(read(screen('two'), 2100, undefined, undefined, false)).toBeNull();
  expect(read(screen('one'), 2500)).not.toBeNull();
});

it('captures changes to a command above a later question-shaped operand in a Grok box', () => {
  const f = fixture(), c = f.child();
  for (const stage of ['first', 'second']) {
    c.show(['  │', '  │  > Allow this command?', '  │  $ inspect ' + stage, '  │  : "why?"', '  │',
      '  │  1 (●) Allow', '  │  2 (○) Deny'].join('\n'), 'grok');
  }
  expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first']);
});

it('keeps a possible continuation aligned with the title annotation', () => {
  const f = fixture(), c = f.child();
  for (const operand of ['first-file', 'second-file']) {
    c.show(['  ┃  △ Permission required'.padEnd(42) + 'Annotation', '  ┃  $ inspect',
      '  ┃'.padEnd(42) + operand, '  ┃   Allow once   Reject'].join('\n'), 'opencode');
  }
  expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first']);
});

it('retains a complete identical decision across multiple resizes between scans', () => {
  const f = fixture(), c = f.child();
  c.prompt();
  f.time(9000); c.session.reportResizeRevision += 2; c.prompt();
  expect(f.history().map(m => m.notice?.phase)).toEqual(['first']);
  expect(c.age()).toBe(4000);
});

it('retains read mail and its sequence when notice admission refuses a planned eviction', () => {
  const f = fixture(), { id } = f.child().session;
  const parent = f.parent.claimId, name = f.box.participant(parent)!.name;
  for (let i = 0; i < MAX_INBOX_MESSAGES; i++) f.box.send(id, name, 'Generated mail');
  f.box.inbox(parent, { markRead: true, limit: 1 });
  const before = f.box.log().map(message => message.id);
  expect(() => f.box.send(id, name, 'Generated notice', undefined, {
    recipient: parent, notice: { phase: 'first', episode: 1, kind: 'prompt', parentRevision: 1 },
    beforeInsert: () => { throw new MailboxError('unknown-name', 'Generated parent loss.'); },
  })).toThrow('Generated parent loss.');
  expect(f.box.log().map(message => message.id)).toEqual(before);
  expect(f.box.send(id, name, 'Next admitted message').id).toBe('m' + String(MAX_INBOX_MESSAGES + 1));
});

it('recovers dispositions for short episodes after their reports and recipients have gone', () => {
  const f = fixture(), solo = f.child(), linked = f.child();
  Object.assign(solo.session, { parent: undefined });
  f.box.configure(false, () => true, new Set());
  const append = f.daemon['appendNoticeAudit'];
  f.daemon['appendNoticeAudit'] = () => { throw Error('generated fault'); };
  for (const c of [solo, linked]) {
    for (const text of ['Generated one', 'Generated two']) c.prompt(text);
    c.session.reportInputRevision++; c.clear();
  }
  f.daemon['endMailboxParticipant'](f.parent.claimId);
  const counts = f.daemon['notices'].counts;
  expect(counts.pendingAudits).toBe(4);
  f.daemon['appendNoticeAudit'] = append;
  f.time(10000); f.tick(); f.tick();
  expect(counts.pendingAudits).toBe(0);
  const recovered = f.audit.filter(row => Array.isArray(row) && row[1] === 'parent-notice');
  expect(recovered).toHaveLength(4);
  [solo, solo, linked, linked].forEach((c, i) => {
    expect(recovered[i]).toEqual(['daemon', 'parent-notice', c.session.id, expect.objectContaining({
      episode: i + 1, phase: 'first', recipient: i < 2 ? null : f.parent.claimId,
      reason: i < 2 ? 'no-live-parent' : 'messaging-disabled',
    })]);
  });
  expect(f.box.log()).toHaveLength(0);
});

function renderedChild(f: ReturnType<typeof fixture>, agent: string, cols: number) {
  const c = f.child();
  const pty = { pid: 0, cols, rows: 24, onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }),
    write() {}, resize() {}, kill() {} };
  const live = new Session(c.session.id, { command: process.execPath, shell: false, cwd: c.session.cwd, agent,
    cols, rows: 24, parent: f.parent.claimId, parentKind: 'claim' }, { platform: 'linux', spawn: () => pty as unknown as IPty,
    onReportResize: f.daemon['manager']['sessionDeps'].onReportResize });
  f.daemon['manager']['sessions'].set(live.id, live);
  return live;
}

it('reports Antigravity folder trust once per question through navigation and redraws', async () => {
  const f = fixture(), child = renderedChild(f, 'agy', 80), renderer = child['renderer'];
  const draw = async (heading: string, second = false) => {
    const rows = [heading, '', 'This folder needs permission.', '',
      (second ? '  ' : '> ') + 'Yes, I trust this folder', (second ? '> ' : '  ') + 'No, exit', '', '  ↑/↓ Navigate · enter Confirm'];
    await renderer.write('\x1b[2J\x1b[H' + rows.join('\r\n'));
    f.daemon['updatePromptState'](child, child.answerablePrompt(child.getScreen()));
    return f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs;
  };
  try {
    const question = 'Do you trust the contents of this project?';
    expect(await draw(question)).toBe(0);
    f.time(10_000);
    expect(await draw(question)).toBe(5000);
    await child.write('\x1b[B', { humanInput: true });
    f.time(15_000);
    expect(await draw(question, true)).toBe(10_000);
    expect(f.history()).toHaveLength(1);
    expect(await draw('Do you trust the next folder?')).toBe(0);
    expect(f.history().map(message => message.notice?.phase)).toEqual(['first', 'first']);
  } finally { await renderer.dispose(); }
});

it('lists Antigravity survey answers and names the survey without copying screen text to the parent', () => {
  const f = fixture(), child = f.child();
  const question = 'Was the sample useful? Rate it:';
  const options = ['[1] Very', '[2] Partly', '[3] ' + f.privateText, '[0] Pass'];
  const show = (status: string) => child.show([question, '', options.join('  '), '? for shortcuts    ' + status].join('\n'), 'agy');
  show('auto');
  f.time(10000);
  show('manual');
  expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt).toMatchObject({ question, options, waitingMs: 5000 });
  expect(f.history()).toHaveLength(1);
  expect(f.inbox()[0]?.notice?.kind).toBe('prompt');
  expect(f.inbox()[0]?.text).toContain('Antigravity feedback survey');
  expect(f.inbox()[0]?.text).not.toContain(f.privateText);
  expect(f.inbox()[0]?.text).not.toContain(question);
});

it('sends only the digit when the parent presses zero on an Antigravity survey', async () => {
  const f = fixture(), child = renderedChild(f, 'agy', 80);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  const write = vi.spyOn(child['pty'], 'write');
  try {
    await child['renderer'].write('Rate the legend:\r\n[1] Clear  [2] Faint  [0] Pass\r\n? for shortcuts');
    await f.daemon['scanForPromptStalls']();
    expect.soft(f.inbox()[0]?.text).toContain('Antigravity feedback survey');
    expect(write).not.toHaveBeenCalled();

    const headers = { 'x-shellpuppet-claim': f.parent.claimId, 'x-shellpuppet-claim-secret': f.parent.secret };
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ key: '0' }))]),
      { method: 'POST', headers }) as unknown as IncomingMessage;
    const res = { writeHead: vi.fn(), end: vi.fn() };
    const path = '/sessions/' + child.id + '/key';
    await f.daemon['handleClientRequest'](req, res as unknown as ServerResponse, new URL(path, 'http://localhost'),
      ['sessions', child.id, 'key'], 'client');
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.anything());
    expect(write.mock.calls).toEqual([['0']]);
  } finally { await child['renderer'].dispose(); }
});

function grokApproval(cols = 110) {
  const f = fixture(), child = renderedChild(f, 'grok', cols);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  cleanups.push(() => { void child['renderer'].dispose(); });
  const scan = async (time: number, rows: string[]) => {
    f.time(time);
    await child['renderer'].write('\x1b[2J\x1b[H' + rows.join('\r\n'));
    await f.daemon['scanForPromptStalls']();
  };
  const frame = (seconds: number, commands: string[], collapsed = false) => [
    '   ♦ Run filtered tests… ' + seconds + 's 36m13s ↓172k [↓][stop]', '  │',
    '  │  >  Compare the saved files', ...commands.map(command => '  │  │ ' + command),
    ...(collapsed ? ['  │  … +1 lines  Ctrl+F to expand'] : []), '  │',
    '  │  1 (○) Always allow', '  │  2 (•) Yes, proceed', '  │  3 (○) No, reject', '  │',
    '  1/3:select  │  Tab:next option  │  Ctrl+f:' + (collapsed ? 'expand' : 'collapse'),
  ];
  return { f, child, frame, scan, age: () => f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs };
}

// All session readers can encounter a clack multi-select, including a wizard
// launched inside another CLI. MiMo also uses a step with a logged headline.
it.each(AGENT_MODULES.map(module => module.name))('reports checked and unchecked clack answers in %s', async agent => {
  const f = fixture(), child = renderedChild(f, agent, 80), renderer = child['renderer'];
  const heading = agent === 'mimo' ? ['●  Which add-ons?', '◆'] : ['◆  Which add-ons?'];
  const show = async (boxes: string, focus = -1) => {
    const choices = ['prettier', 'eslint'].map((label, i) => {
      const row = '│  ' + boxes[i] + ' ' + label;
      return i === focus ? '\x1b[7m' + row + '\x1b[0m' : row;
    });
    await renderer.write('\x1b[2J\x1b[H' + [...heading, ...choices, '└'].join('\r\n'));
    const prompt = child.answerablePrompt(child.getScreen());
    expect(prompt?.options).toEqual(['prettier', 'eslint']);
    f.daemon['updatePromptState'](child, prompt);
  };
  try {
    await show('◻◻');
    f.time(10000); await show('◼◻');
    expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[1, 'first'], [2, 'first']]);
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(0);
    f.time(11000); await show('◼◻', 0);
    f.time(12000); await show('◼◻', 1);
    expect(f.history()).toHaveLength(2);
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(2000);
    await child.resize(90, 24);
    await show('◼◼', 1);
    await show('◻◼', 1);
    expect(f.history().map(m => [m.notice?.episode, m.notice?.phase]))
      .toEqual([[1, 'first'], [2, 'first'], [3, 'first'], [4, 'first']]);
  } finally { await renderer.dispose(); }
});

it.each([
  { name: 'a pointed numbered toggle', agent: 'generic', before: '❯ 1 (○) prettier', after: '❯ 1 (●) prettier', other: '  2 (○) eslint' },
  { name: 'a separately pointed Grok radio', agent: 'grok', before: '> 1 (○) prettier', after: '> 1 (•) prettier', other: '  2 (○) eslint' },
  { name: 'independent filled circles', agent: 'grok', before: '1 (○) prettier', after: '1 (●) prettier', other: '2 (•) eslint' },
  { name: 'an empty group', agent: 'grok', before: '1 (○) prettier', after: '1 (●) prettier', other: '2 (○) eslint' },
  { name: 'ASCII checkboxes', agent: 'claude', before: '❯ 1. [ ] prettier', after: '❯ 1. [x] prettier', other: '  2. [ ] eslint' },
  { name: 'ASCII toggles', agent: 'codex', before: '› 1. ( ) prettier', after: '› 1. (*) prettier', other: '  2. ( ) eslint' },
])('preserves the answer in $name', ({ agent, before, after, other }) => {
  const f = fixture(), child = f.child();
  for (const choice of [before, after, before]) child.show(['Which add-ons?', choice, other, 'Enter to confirm'].join('\n'), agent);
  expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[1, 'first'], [2, 'first'], [3, 'first']]);
});

it.each([
  [['Which add-ons?', '1 (●) prettier', '2 (○) eslint'], ['Which add-ons?', '1 (○) prettier', '2 (●) eslint']],
  [['◆  Choose?', '│  ● one / ○ two / ○ three', '└'], ['◆  Choose?', '│  ○ one / ● two / ○ three', '└']],
])('preserves filled circles outside a recognised radio cursor layout', (before, after) => {
  const f = fixture(), child = f.child();
  child.show(before.join('\n'), 'generic');
  child.show(after.join('\n'), 'generic');
  expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[1, 'first'], [2, 'first']]);
});

it.each([
  ['select', ['│  ● npm', '│  ○ pnpm'], ['│  ○ npm', '│  ● pnpm']],
  ['confirm', ['│  ● Yes / ○ No'], ['│  ○ Yes / ● No']],
] as const)('retains one episode while clack %s focus moves', (_name, before, after) => {
  const f = fixture(), child = f.child();
  child.show(['◆  Continue?', ...before, '└'].join('\n'), 'generic');
  f.time(10000);
  child.show(['◆  Continue?', ...after, '└'].join('\n'), 'generic');
  expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[1, 'first']]);
  expect(child.age()).toBe(5000);
});

it.each([
  { agent: 'generic', cols: 34, heading: 'Approve command', command: '$ cat /project/release-', tail: ['Yes  No'] },
  { agent: 'claude', cols: 55, heading: 'Approve command?', command: '$ cat /project/release-',
    tail: ['❯ Accept', '  Decline', 'Press enter to confirm'] },
  { agent: 'hermes', cols: 55, heading: 'Approve command?', command: '$ cat /project/release-', tail: ['[Y] Yes', '[N] No'] },
  { agent: 'muse', cols: 55, heading: 'Would you like to run the following command?', command: '$ cat /project/release-',
    tail: ['⟩ 1. Approve', '  2. Always approve', '  3. Skip (esc)'] },
  { agent: 'grok', cols: 55, heading: '  │  > Approve command?', command: '  │  │ cat /project/release-',
    tail: ['  │  a Apply', '  │', '  │  1 (●) Once', '  │  2 (○) Deny', '  │', '  1/2:select  │  a:Apply'] },
])('opens a new $agent episode when an addressed repaint leaves a stale wrap between operands', async ({
  agent, cols, heading, command, tail,
}) => {
  const f = fixture(), child = renderedChild(f, agent, cols), renderer = child['renderer'];
  const rules = compileDialogs([{ name: 'Approval', title: '^Approve command$', choices: '^Yes  No$' }]).dialogs;
  const observe = () => {
    const prompt = child.answerablePrompt(child.getScreen())!;
    expect(prompt).toBeTruthy();
    f.daemon['updatePromptState'](child, prompt);
    return prompt;
  };
  try {
    await readingContext.run({ dialogs: () => rules, agents: () => [], overBudget: vi.fn() }, async () => {
      await renderer.write(heading + '\r\n' + 'x'.repeat(cols) + 'tail');
      await renderer.write('\x1b[2;1H\x1b[2K' + command + '\x1b[3;1Hnotes.txt\x1b[4;1H' + tail.join('\r\n'));
      expect(renderer.promptRows()[2]?.wrapped).toBe(true);
      const separate = observe();
      f.time(10000);
      await renderer.write('\x1b[2J\x1b[H' + [heading, command + 'notes.txt', ...tail].join('\r\n'));
      const together = observe();
      if (agent === 'generic') expect(separate.signature).not.toBe(together.signature);
      expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[1, 'first'], [2, 'first']]);
      expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(0);
      expect(decisionForReport(separate.options)).not.toBe(decisionForReport(together.options));
    });
  } finally { await renderer.dispose(); }
});

it('requires an equal detector signature across widths even when the decision fields are identical', () => {
  const f = fixture(), c = f.child();
  const child = f.daemon['manager'].get(c.session.id)!;
  const prompt = detectPrompt('Apply change?\n[Y] Yes\n[N] No')!;
  f.daemon['updatePromptState'](child, prompt);
  f.time(10000);
  c.session.cols = 90;
  c.session.reportResizeRevision++;
  f.daemon['updatePromptState'](child, { ...prompt, signature: prompt.signature + ' changed' });
  expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[1, 'first'], [2, 'first']]);
  expect(c.age()).toBe(0);
});

it('compares identical cells at one width and checks their break origins after a width change', async () => {
  const cols = 55, f = fixture(), child = renderedChild(f, 'muse', cols), renderer = child['renderer'];
  const heading = 'Would you like to run the following command?';
  const command = '$ cat '.padEnd(cols, 'x');
  const tail = ['⟩ 1. Approve', '  2. Always approve', '  3. Skip (esc)'].join('\r\n');
  try {
    await renderer.write(heading + '\r\n' + 'x'.repeat(cols) + 'tail');
    await renderer.write('\x1b[2;1H' + command + '\x1b[3;1Hnotes.txt\x1b[4;1H' + tail);
    const before = renderer.promptRows();
    const split = child.answerablePrompt(child.getScreen())!;
    f.daemon['updatePromptState'](child, split);
    f.time(10000);
    await renderer.write('\x1b[2J\x1b[H' + heading + '\r\n' + command + 'notes.txt\r\n' + tail);
    const after = renderer.promptRows();
    expect(before[2]?.wrapped && after[2]?.wrapped).toBe(true);
    expect(before.map(row => row.text)).toEqual(after.map(row => row.text));
    const continuous = child.answerablePrompt(child.getScreen())!;
    expect(continuous.signature).toBe(split.signature);
    f.daemon['updatePromptState'](child, continuous);
    expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[1, 'first']]);
    await child.resize(cols + 1, 24);
    await renderer.write('\x1b[2J\x1b[H' + heading + '\r\n' + command + '\r\nnotes.txt\r\n' + tail);
    expect(renderer.promptRows().map(row => row.text)).toEqual(after.map(row => row.text));
    f.daemon['updatePromptState'](child, child.answerablePrompt(child.getScreen()));
    expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[1, 'first'], [2, 'first']]);
  } finally { await renderer.dispose(); }
});

it.each([
  { agent: 'generic', wrappedRow: 1, rows: ['Target folder: /example/very-long-target-name',
    'Apply changes?', '❯ Yes', '  No', 'Enter to confirm'] },
  { agent: 'opencode', wrappedRow: 2, rows: ['  ┃  △ Permission required', '  ┃  $ cat "/project/release-notes.txt"',
    '  ┃   Allow once   Reject', '  ┃', '    ⠙ Waiting'] },
])('keeps one $agent first notice through ten identical fixed-width repaints', async ({ agent, rows, wrappedRow }) => {
  const f = fixture(), child = renderedChild(f, agent, 34), renderer = child['renderer'];
  const draw = async (clear: boolean) => {
    await renderer.write((clear ? '\x1b[2J\x1b[H' : '\x1b[H') + rows.join('\r\n'));
    const prompt = child.answerablePrompt(child.getScreen());
    expect(prompt).toBeTruthy();
    f.daemon['updatePromptState'](child, prompt);
    return renderer.promptRows();
  };
  try {
    let first: string[] | undefined;
    for (let scan = 0; scan < 10; scan++) {
      f.time(5000 + scan * 1000);
      const clear = scan % 2 === 0;
      const cells = await draw(clear);
      const text = cells.map(row => row.text);
      first ??= text;
      expect(text).toEqual(first);
      expect(cells[wrappedRow]?.confirmedWrap === true).toBe(clear);
      expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[1, 'first']]);
      expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(scan * 1000);
    }
    // The tenth scan left the wrap unconfirmed. Widening now removes a
    // physical row boundary that this last observation could not join.
    await child.resize(80, 24);
    await draw(true);
    expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[1, 'first'], [2, 'first']]);
    await child.resize(34, 24);
    await draw(true);
    await draw(false);
    await draw(true);
    await child.resize(80, 24);
    await draw(true);
    expect(f.history().map(m => m.notice?.episode)).toEqual([1, 2]);
  } finally { await renderer.dispose(); }
});

it.each([true, false])('reads a wrapped Grok question and only reflows a confirmed break on resize (clear = %s)', async clear => {
  const f = fixture(), child = renderedChild(f, 'grok', 34), renderer = child['renderer'];
  const question = 'Allow access to /project/release-notes.txt?';
  const frame = ['  │', '\x1b[48;2;64;64;64m  │  > ' + question + '\x1b[0m', '  │  │ inspect sample',
    '  │  a Apply', '  │', '  │  1 (●) Once', '  │  2 (○) Deny', '  │', '  1/2:select  │  a:Apply'].join('\r\n');
  const draw = async (prefix: string) => {
    await renderer.write(prefix + frame);
    const prompt = child.answerablePrompt(child.getScreen());
    expect(prompt).toMatchObject({ question, notice: { kind: 'permission' }, selectedOption: 0 });
    f.daemon['updatePromptState'](child, prompt);
  };
  try {
    await draw(clear ? '\x1b[2J\x1b[H' : '\x1b[H');
    expect(renderer.promptRows()[2]?.wrapped).toBe(true);
    expect(renderer.promptRows()[2]?.confirmedWrap === true).toBe(clear);
    f.time(10000);
    await child.resize(80, 24);
    await draw('\x1b[2J\x1b[H');
    expect(f.history().map(m => m.notice?.episode)).toEqual(clear ? [1] : [1, 2]);
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(clear ? 5000 : 0);
  } finally { await renderer.dispose(); }
});

it('keeps a wrapped Grok clock outside the decision and the entire wrapped option inside it', async () => {
  const f = fixture(), child = renderedChild(f, 'grok', 34), renderer = child['renderer'];
  const frame = ['   ♦ Run filtered tests… 15s 36m13s ↓172k [↓][stop]', '  │', '  │  > Allow?', '  │  │ inspect sample',
    '  │', '  │  1 (●) Allow this very long first option', '  │  2 (○) Deny', '  │', '  1/2:select'];
  const observe = async (paint: string) => {
    await renderer.write(paint);
    const prompt = child.answerablePrompt(child.getScreen());
    expect(prompt?.notice?.kind).toBe('permission');
    f.daemon['updatePromptState'](child, prompt);
  };
  try {
    await observe('\x1b[2J\x1b[H' + frame.join('\r\n'));
    const hardRows = renderer.promptRows().slice(0, renderer.snapshot().lines.length).map(row => row.text);
    for (let scan = 1; scan < 10; scan++) {
      const hard = scan % 2 === 0;
      const rows = hard ? hardRows : frame;
      await observe((hard ? '\x1b[2J\x1b[H' : '\x1b[H') + rows.join('\r\n').replace('15s', '16s'));
    }
    expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[1, 'first']]);
    await observe('\x1b[H' + frame.join('\r\n').replace('first option', 'first choice'));
    expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[1, 'first'], [2, 'first']]);
  } finally { await renderer.dispose(); }
});

// Every pair goes through xterm, the detector, the daemon and a claimed parent's mailbox.
it.each(['generic', 'custom', 'claude', 'opencode', 'mimo', 'grok', 'hermes', 'muse'])(
  'keeps all one-character decision edits distinct in the %s family', async family => {
    const agent = family === 'custom' ? 'generic' : family;
    const f = fixture(), child = renderedChild(f, agent, 105), renderer = child['renderer'];
    const hermes = readFileSync(new URL('../fixtures/hermes/approval.ansi', import.meta.url), 'utf8');
    const rules = compileDialogs([{ name: 'Property', title: '^Approval.*$', choices: '^Accept  D.+$' }]).dialogs;
    const target = '/example/workspace';
    const paint = (value: string) => {
      const line = 'Target folder: ' + value;
      if (family === 'hermes') {
        // Keep both ends of the argument visible and pad back to the painted border.
        const slot = 'xxxx xxxxxxxx x xxxxxxxxxx xxxxxxxxxx xxxxxxxx x    ';
        return hermes.replace(slot, ('make_note "' + value + '"').padEnd(slot.length));
      }
      let rows: string[];
      switch (family) {
        case 'custom': rows = ['Approval', value, 'Accept  Decline']; break;
        case 'claude': rows = [' Accessing workspace:', ' ' + value, '', ' Do you trust this folder?', '',
          ' ❯ No, exit', '   Yes, I trust this folder', '', ' Enter to confirm']; break;
        case 'opencode': rows = ['  ┃  △ Permission required', '  ┃  ' + value, '  ┃   Allow once   Reject']; break;
        case 'mimo': rows = ['●  Accessing workspace:', '│  ' + value, '◆', '│  ● Continue', '│  ○ Leave', '└']; break;
        case 'grok': rows = ['  │', '  │  > Allow this command?', '  │  │ ' + value, '  │',
          '  │  1 (●) Once', '  │  2 (○) Deny', '  │', '  1/2:select']; break;
        case 'muse': rows = ['Would you like to run the following command?', value,
          '⟩ 1. Approve', '  2. Always approve', '  3. Skip (esc)']; break;
        default: rows = [line, 'Apply changes?', '❯ Yes', '  No', 'Enter to confirm'];
      }
      return rows.join('\r\n');
    };
    const observe = async (text: string) => {
      await renderer.write('\x1b[2J\x1b[H' + text);
      const prompt = child.answerablePrompt(child.getScreen());
      expect(prompt).toBeTruthy();
      f.daemon['updatePromptState'](child, prompt);
    };
    const pairs = async () => {
      if (family === 'hermes') await child.resize(105, 37);
      const edits = [' ' + target, target + ' ', target.slice(1), target.slice(0, -1),
        target.replace('w', 'W'), target.replace('w', ' w'), target.replace('w', '\u00a0w')];
      let step = 0;
      const pair = async (left: string, right: string) => {
        const before = f.history().length;
        child.reportInputRevision++;
        await observe(left);
        if (++step % 2 === 0) await child.resize(child.cols === 105 ? 110 : 105, family === 'hermes' ? 37 : 24);
        f.time(10000 + step * 1000);
        await observe(right);
        const notices = f.history().slice(before).map(m => m.notice);
        expect(notices.map(n => n?.phase), family + ' pair ' + step).toEqual(['first', 'first']);
        expect(notices[0]?.episode).not.toBe(notices[1]?.episode);
        expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(0);
      };
      for (const [i, value] of edits.entries()) {
        await pair(paint(i % 2 ? target : value), paint(i % 2 ? value : target));
      }
      // Mutate the painted heading and an option independently. For fixed
      // captions a trailing cell changes without making the shape unrecognisable.
      const frame = family === 'hermes' ?
        readFileSync(new URL('../fixtures/hermes/question.ansi', import.meta.url), 'utf8') : paint(target);
      const labels: Record<string, [string, string]> = {
        generic: ['Apply changes?', '  No'], custom: ['Approval', 'Decline'],
        claude: ['Do you trust this folder?', 'I trust this folder'], opencode: ['Permission required', 'Reject'],
        mimo: ['Accessing workspace:', 'Continue'], grok: ['Allow this command?', 'Once'],
        hermes: ['▸ xxxxx xx xxx xxxxxxx', 'xxxxx (Recommended)'], muse: ['following command?', 'Always approve'],
      };
      for (const label of labels[family]!) {
        expect(frame).toContain(label);
        // In a padded box insert the extra space within the label and use one padding cell.
        const changed = family === 'hermes'
          ? frame.replace(label + ' ', label.slice(0, -1) + ' ' + label.slice(-1))
          : frame.replace(label, label + ' ');
        await pair(frame, changed);
      }
    };
    try {
      if (family === 'custom') await readingContext.run({ dialogs: () => rules, agents: () => [], overBudget: vi.fn() }, pairs);
      else await pairs();
    } finally { await renderer.dispose(); }
  },
);

// D3 replays the same workspace chooser with no accepted input between repaints.
it.each([
  { label: 'command in the explanation', widths: [112, 83],
    questions: [[' Run the following command?', ' rm foo'], [' Run the following command?', ' rm', 'foo']] },
  { label: 'folder name in the question', widths: [112, 83],
    questions: [[' Trust folder foobar?'], [' Trust folder foo', 'bar?']] },
  { label: 'alternating hard breaks and written spaces', widths: [112, 83, 70, 83, 70, 83, 70],
    questions: [0, 1, 2, 1, 2, 1, 2].map(i =>
      [' Trust this folder?', ...[[' Review now'], [' Review', 'now'], [' Review ', 'now']][i]!]) },
])('issues one first notice per changed drawing and none on repeat scans for $label', async ({ widths, questions }) => {
  const f = fixture(), child = renderedChild(f, 'claude', widths[0]!), renderer = child['renderer'];
  try {
    for (const [step, cols] of widths.entries()) {
      if (child.cols !== cols) await child.resize(cols, 24);
      const rows = ['─'.repeat(cols - 1), ' Accessing workspace:', ' /example/base', '', ...questions[step]!,
        '', ' ❯ No, exit', '   Yes, I trust this folder', '', ' Enter to confirm · Esc to cancel'];
      for (let scan = 0; scan < 3; scan++) {
        f.time(5000 + step * 5000 + scan * 1000);
        await renderer.write('\x1b[2J\x1b[H' + rows.join('\r\n'));
        const prompt = child.answerablePrompt(child.getScreen());
        expect(prompt).toBeTruthy();
        f.daemon['updatePromptState'](child, prompt);
        const history = f.history();
        expect(history).toHaveLength(step + 1);
        expect(history.at(-1)?.notice).toMatchObject({ episode: step + 1, phase: 'first' });
        expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(scan * 1000);
      }
    }
  } finally { await renderer.dispose(); }
});

it('keeps the Claude trust question across aligned word wraps and checks the whole paragraph', async () => {
  const { child, f, show, notices } = claudeDialog(112);
  const draw = (question: string[]) => show([' Accessing workspace:', ' /example/base', '', ...question,
    '', ' ❯ No, exit', '   Yes, I trust this folder', '', ' Enter to confirm']);
  const heading = ' Do you trust the files in this folder?';
  await draw([heading + ' Review the files first.']);
  await child.resize(83, 24);
  f.time(10000);
  await draw([heading, ' Review the files first.']);
  expect(notices()).toEqual([[1, 'first']]);
  expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(5000);
  await draw([heading, ' Review the file first.']);
  expect(notices()).toEqual([[1, 'first'], [2, 'first']]);
});

it('keeps the Claude trust episode when the terminal soft-wraps its question mid-word', async () => {
  const f = fixture(), child = renderedChild(f, 'claude', 112), renderer = child['renderer'];
  const rows = [' Accessing workspace:', ' /example/base', '',
    ' Do you trust the files in this folder? Review the files before continuing.', '',
    ' ❯ No, exit', '   Yes, I trust this folder', '', ' Enter to confirm'];
  const repaint = async () => {
    await renderer.write('\x1b[2J\x1b[H' + rows.join('\r\n'));
    const prompt = child.answerablePrompt(child.getScreen())!;
    f.daemon['updatePromptState'](child, prompt);
    return prompt;
  };
  try {
    const wide = await repaint();
    f.time(10000);
    await child.resize(42, 24);
    const narrow = await repaint();
    expect(renderer.promptRows()[4]?.confirmedWrap).toBe(true);
    expect(narrow.signature).toBe(wide.signature);
    expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[1, 'first']]);
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(5000);
  } finally { await renderer.dispose(); }
});

function claudeCountdown(duration: string) {
  return 'Claude Code will automatically block this request in ' + duration + ', to avoid holding up an unattended session';
}

function claudePermission(warning: string, command = 'cat sample.txt', question = 'Do you want to proceed?', yes = 'Yes') {
  return [' Bash command', '', '   ' + command, '', warning, '', ' ' + question, ' ❯ 1. ' + yes, '   2. No', '', ' Esc to cancel'];
}

const warningInk = '\x1b[38;2;255;193;7m';
function paintedCountdown(duration: string, margin = ' ') {
  return margin + warningInk + '⚠ ' + claudeCountdown(duration) + '\x1b[0m';
}

it('sends no waiting notice for a numbered Claude answer above its empty editor', () => {
  const f = fixture(), child = f.child(), rule = '─'.repeat(80);
  for (const time of [5000, 10000, 15000]) {
    f.time(time);
    child.show(['  ↓ Jump to bottom (ctrl+end)', '● Which sites changed?', '  1. The meadow',
      '     - Follow Trails › North', '  2. The lake', rule, '❯', rule].join('\n'), 'claude');
  }
  expect(child.age()).toBeUndefined();
  expect(f.history()).toEqual([]);
});

it('keeps answered Claude choosers out of the waiting list and reports a new chooser', () => {
  const f = fixture(), child = f.child(), rule = '─'.repeat(80);
  const menu = ['Which trail?', '❯ 1. Western', '  2. Eastern', 'Enter to select'];
  const answered = [...menu, '', '● The western trail is open.', '✻ Cooked for 3s · done 10:15'];
  child.show([...answered, rule, '❯', rule].join('\n'), 'claude');
  expect(child.age()).toBeUndefined();
  expect(f.history()).toEqual([]);
  child.show([...answered, '', ...menu, rule, '❯', rule].join('\n'), 'claude');
  expect(child.age()).toBe(0);
  expect(f.history().map(m => m.notice?.phase)).toEqual(['first']);
});

function claudeDialog(cols = 140) {
  const f = fixture(), child = renderedChild(f, 'claude', cols), renderer = child['renderer'];
  cleanups.push(() => { void renderer.dispose(); });
  const show = async (rows: string[]) => {
    await renderer.write('\x1b[2J\x1b[H' + rows.join('\r\n'));
    const prompt = child.answerablePrompt(child.getScreen());
    expect(prompt?.options).toHaveLength(2);
    f.daemon['updatePromptState'](child, prompt);
  };
  const notices = () => f.history().map(m => [m.notice?.episode, m.notice?.phase]);
  return { f, child, show, notices };
}

function approvalScans(agent: 'claude' | 'grok', width: number) {
  const f = fixture(), child = renderedChild(f, agent, width);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  cleanups.push(() => { void child['renderer'].dispose(); });
  let time = 5000;
  const draw = async (cols: number, height: number, rows: string[]) => {
    const changedWidth = child.cols !== cols;
    if (child.rows !== height || changedWidth) {
      f.time(time - 1000);
      await f.daemon['resizeFromClient'](child, cols, height, false, 'cli');
    }
    if (changedWidth) {
      await child['renderer'].write('\x1b[2J\x1b[H');
      await f.daemon['scanForPromptStalls']();
      f.time(time - 960);
    }
    await child['renderer'].write('\x1b[2J\x1b[H' + rows.join('\r\n'));
    f.time(time);
    await f.daemon['scanForPromptStalls']();
    time += 2000;
    return f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs;
  };
  return { f, draw, child, notices: () => f.history().map(m => m.notice?.phase) };
}

const claudeSizes = [[100, 30], [100, 29], [100, 30], [122, 30], [100, 31], [100, 30]] as const;

function ruledPermission(cols: number, height: number, step: number) {
  const sample = '"sample(\'garden.txt\',\'seeds\')"';
  const option = '   2. Yes, and don’t ask again for: node -e';
  const divider = '╌'.repeat(cols);
  return ['● PowerShell(node -e ' + sample + ')', '  ⎿  Waiting…', ...(height === 29 ? [] : ['']),
    '─'.repeat(cols), ' PowerShell command', ' Run the sample that writes garden.txt', '',
    divider, ' node -e ' + sample, divider, '',
    ...(step ? [paintedCountdown((50 - step) + 's'), ''] : []),
    ' Do you want to proceed?', ' ❯ 1. Yes', ...(cols === 100 ? [option, '      ' + sample] : [option + ' ' + sample]),
    '   3. No', '', ' tab to amend · ctrl+x r to report unwanted prompt · esc to cancel'];
}

function tallClaude(cols: number, command: string[], title = 'Bash command') {
  const divider = '╌'.repeat(cols);
  return ['─'.repeat(cols), ' ' + title, ' Prepare the seed catalogue', divider, ...command, divider, '',
    ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel'];
}

const seedRows = Array.from({ length: 20 }, (_, index) => ' sort plot-' + index + '.txt >> catalogue.txt');

function notesPermission(cols: number, source = 'public-notes.txt') {
  return tallClaude(cols, [' copy ' + source + ' /tmp/result.txt', ...seedRows.slice(0, 17)]);
}

it('opens a new Claude wait when a different command loses its start without a resize', async () => {
  const { draw, child, notices } = approvalScans('claude', 100);
  const original = notesPermission(100);
  const clipped = notesPermission(100, 'private-notes.txt').slice(-18);
  expect(clipped).toEqual(original.slice(-18));
  expect(await draw(100, 30, original)).toBe(0);
  const revision = child.reportResizeRevision;
  const ages = [await draw(100, 30, clipped), await draw(100, 30, clipped)];
  expect(child.reportResizeRevision).toBe(revision);
  expect(ages).toEqual([0, 2000]);
  expect(notices()).toEqual(['first', 'first']);
});

it('requires another resize to lose more rows of an already clipped Claude command', async () => {
  const { draw, notices } = approvalScans('claude', 100);
  const rows = notesPermission(100);
  expect(await draw(100, 30, rows.slice(-19))).toBe(0);
  expect(await draw(100, 30, rows.slice(-18))).toBe(0);
  expect(notices()).toEqual(['first', 'first']);
});

it('starts a new Claude wait if only the heading disappears without a resize', async () => {
  const { draw, notices } = approvalScans('claude', 100);
  const rows = notesPermission(100);
  expect(await draw(100, 30, rows)).toBe(0);
  expect(await draw(100, 30, rows.slice(2))).toBe(0);
  expect(notices()).toEqual(['first', 'first']);
});

it.each(['rows', 'columns', 'wider read'])('keeps a Claude wait across a cut by %s and repeated scans', async change => {
  const { f, child, draw, notices } = approvalScans('claude', 100);
  expect(await draw(100, 30, notesPermission(100))).toBe(0);
  const revision = child.reportResizeRevision;
  if (change === 'wider read') {
    const response = Object.assign(new EventEmitter(), { writeHead: vi.fn(), end: vi.fn<(body: string) => void>() });
    const path = '/sessions/' + child.id + '/snapshot?wider=160x50';
    await f.daemon['handleClientRequest']({ method: 'GET', headers: {} } as IncomingMessage,
      response as unknown as ServerResponse, new URL(path, 'http://localhost'), ['sessions', child.id, 'snapshot'], 'client');
    expect(response.writeHead).toHaveBeenCalledWith(200, expect.anything());
    expect(JSON.parse(response.end.mock.calls[0]![0])).toMatchObject({ cols: 160, rows: 50, restored: true });
    expect([child.cols, child.rows]).toEqual([100, 30]);
  }
  const cols = change === 'columns' ? 80 : 100;
  const height = change === 'rows' ? 18 : 30;
  const clipped = notesPermission(cols).slice(-18);
  expect(await draw(cols, height, clipped)).toBe(2000);
  expect(child.reportResizeRevision).toBeGreaterThan(revision);
  expect(await draw(cols, height, clipped)).toBe(4000);
  expect(await draw(cols, height, clipped)).toBe(6000);
  expect(await draw(100, 30, notesPermission(100))).toBe(8000);
  expect(notices()).toEqual(['first']);
});

it('counts a resize since the last Claude sighting even across a blank repaint', async () => {
  const { f, child, draw, notices } = approvalScans('claude', 100);
  expect(await draw(100, 30, notesPermission(100))).toBe(0);
  await resizeBeforeScan(f, child, 6500, 100, 18);
  await child['renderer'].write('\x1b[2J\x1b[H');
  await f.daemon['scanForPromptStalls']();
  expect(await draw(100, 18, notesPermission(100).slice(-18))).toBe(2000);
  expect(notices()).toEqual(['first']);
});

it('keeps a tall Claude request as the rule, title and command rows scroll off and return', async () => {
  const { draw, notices } = approvalScans('claude', 100);
  const sizes = [[100, 50], [100, 31], [100, 30], [100, 29], [100, 30], [100, 31],
    [100, 22], [100, 23], [100, 22], [80, 22], [160, 50], [80, 30], [100, 50]] as const;
  for (const [step, [cols, height]] of sizes.entries()) {
    expect(await draw(cols, height, tallClaude(cols, seedRows))).toBe(step * 2000);
  }
  expect(notices()).toEqual(['first']);
});

it('compares both ends across Claude folds and word wrapping, including redraws without a resize', async () => {
  const { draw, notices } = approvalScans('claude', 80);
  const command = ' catalogue --source north-plot.txt --destination greenhouse.txt --include fresh-seeds.txt';
  const frame = (cols: number, hidden: number) => tallClaude(cols, [
    ...(cols === 80 ? [command.slice(0, command.indexOf(' --include')), ' --include fresh-seeds.txt'] : [command]),
    ...seedRows.slice(0, 12 - hidden), ...(hidden ? [' … ' + hidden + ' more lines'] : []), ...seedRows.slice(12),
  ]);
  for (const [step, [cols, height, hidden]] of ([[80, 22, 12], [80, 23, 11], [80, 23, 12],
    [100, 30, 6], [160, 50, 0], [100, 30, 5], [80, 22, 12]] as const).entries()) {
    expect(await draw(cols, height, frame(cols, hidden))).toBe(step * 2000);
  }
  expect(notices()).toEqual(['first']);
});

it.each(['clipped', 'folded'])('remembers a Claude command through repeated %s views', async view => {
  const { draw, child, notices } = approvalScans('claude', 100);
  const short = view === 'clipped' ? seedRows : [seedRows[0]!, ' 11 more lines', ...seedRows.slice(12)];
  expect(await draw(100, 50, tallClaude(100, seedRows))).toBe(0);
  expect(await draw(100, 22, tallClaude(100, short))).toBe(2000);
  await child.write('\x1b[B', { humanInput: true });
  expect(await draw(100, 22, tallClaude(100, short))).toBe(4000);
  const changed = seedRows.map((line, index) => index === 3 ? ' sort lake.txt >> catalogue.txt' : line);
  expect(await draw(100, 50, tallClaude(100, changed))).toBe(0);
  expect(notices()).toEqual(['first', 'first']);
});

it('does not identify a Claude command by a shared beginning and generic choices alone', async () => {
  const { draw, notices } = approvalScans('claude', 100);
  for (const hidden of [6, 5]) {
    expect(await draw(100, 22, tallClaude(100, [...seedRows.slice(0, 4), ' ' + hidden + ' more lines']))).toBe(0);
  }
  expect(notices()).toEqual(['first', 'first']);
});

it('starts a fresh wait after a Claude answer even when the next drawing arrives within the scan', async () => {
  const { draw, child, notices } = approvalScans('claude', 100);
  expect(await draw(100, 22, tallClaude(100, seedRows))).toBe(0);
  await child.write('\r', { humanInput: true });
  expect(await draw(100, 22, tallClaude(100, seedRows))).toBe(0);
  await child.write('1', { humanInput: true });
  const different = seedRows.map((line, i) => i === 3 ? ' sort secret-plot.txt >> catalogue.txt' : line);
  expect(await draw(100, 23, tallClaude(100, different))).toBe(0);
  expect(notices()).toEqual(['first', 'first', 'first']);
});

it('uses the indented command and cancel control when an older Claude title scrolls away', async () => {
  const { draw, notices } = approvalScans('claude', 100);
  const frame = [' Bash command', '', ...seedRows.map(line => '  ' + line), '',
    ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel'];
  for (const [step, height] of [50, 27, 22, 23, 22, 30].entries()) {
    expect(await draw(100, height, frame)).toBe(step * 2000);
  }
  expect(notices()).toEqual(['first']);
});

it('retains the Claude operation through a clipped view even if the choices are unchanged', async () => {
  const { draw, notices } = approvalScans('claude', 100);
  expect(await draw(100, 50, tallClaude(100, seedRows))).toBe(0);
  expect(await draw(100, 22, tallClaude(100, seedRows))).toBe(2000);
  expect(await draw(100, 50, tallClaude(100, seedRows, 'PowerShell command'))).toBe(0);
  expect(notices()).toEqual(['first', 'first']);
});

it('checks the operands, description, question and choices around a Claude omission', async () => {
  const { draw, notices } = approvalScans('claude', 100);
  const rows = tallClaude(100, [' plot north', ' … +6 more lines (ctrl+o to expand)', ' sort catalogue.txt']);
  const changed = [
    [' plot north', ' plot northeast'],
    [' plot north', ' plot north --dry-run'],
    [' sort catalogue.txt', ' sort  catalogue.txt'],
    [' Prepare the seed catalogue', ' Prepare the fruit catalogue'],
    [' Do you want to proceed?', ' Allow this command?'],
    ['   2. No', '   2. No, and explain'],
  ] as const;
  expect(await draw(100, 22, rows)).toBe(0);
  for (const [before, after] of changed) {
    expect(await draw(100, 23, rows.map(row => row === before ? after : row))).toBe(0);
    expect(await draw(100, 22, rows)).toBe(0);
  }
  expect(notices()).toHaveLength(1 + 2 * changed.length);
});

it('keeps omission-like command data and rejects an uninformative closing row', async () => {
  const { draw, notices } = approvalScans('claude', 100);
  for (const count of [3, 4]) {
    const body = [' sort garden.txt', ' echo ' + count + ' more lines', ' sort catalogue.txt'];
    expect(await draw(100, 30, tallClaude(100, body))).toBe(0);
  }
  for (const count of [5, 6]) {
    const body = [' for file in *.txt', ' … ' + count + ' more lines', ' done'];
    expect(await draw(100, 30, tallClaude(100, body))).toBe(0);
  }
  expect(notices()).toEqual(['first', 'first', 'first', 'first']);
});

it('keeps the verified Claude countdown outside a command whose title has scrolled away', async () => {
  const { draw, notices } = approvalScans('claude', 100);
  for (const [step, height] of [50, 22, 22, 23, 50].entries()) {
    const rows = tallClaude(100, seedRows);
    rows.splice(rows.indexOf(' Do you want to proceed?'), 0, paintedCountdown((50 - step) + 's'), '');
    expect(await draw(100, height, rows)).toBe(step * 2000);
  }
  expect(notices()).toEqual(['first']);
});

it('keeps confirmed terminal wraps in a tall Claude command across widths', async () => {
  const { draw, notices } = approvalScans('claude', 80);
  const command = [...seedRows, ' print "' + 'orchard-'.repeat(16) + '"'];
  const sizes = [[80, 22], [160, 50], [100, 22], [80, 22], [160, 50]] as const;
  for (const [step, [cols, height]] of sizes.entries()) {
    expect(await draw(cols, height, tallClaude(cols, command))).toBe(step * 2000);
  }
  expect(notices()).toEqual(['first']);
});

const crops = ['pea', 'apple', 'maple', 'bay', 'beet', 'fig', 'peach', 'elm'];
const catalogue = 'node -e "require(\'node:util\').format(\'fresh-seed-catalogue-from-the-old north-glasshouse-' +
  Array.from({ length: 92 }, (_, i) => crops[i % crops.length]! + (i + 1)).join(' ') + '\')"';

function wordRows(text: string, width: number, label = '', indent = '') {
  const rows = [label];
  for (const word of text.split(' ')) {
    const line = rows.at(-1)!;
    if (line.length + word.length >= width) rows.push(indent + word);
    else rows[rows.length - 1] = line + (line ? ' ' : '') + word;
  }
  return rows;
}

function cataloguePermission(cols: number, height: number, repeat: boolean, command = catalogue) {
  const divider = '╌'.repeat(cols);
  const label = "   2. Yes, and don't ask again for:";
  const controls = [divider, '', ' Do you want to proceed?', ' ❯ 1. Yes',
    ...(repeat ? [...wordRows(command, cols - 1, label, '      '), '   3. No'] :
      [label + ' node *', '   3. Yes, and switch to auto mode', '   4. No']),
    ' ↑ ' + (height + cols) + ' more lines', ' tab to amend · ctrl+x r to report unwanted prompt · esc to cancel'];
  const words = command.split('\n').flatMap(line => {
    const indent = /^ */u.exec(line)![0];
    return wordRows(line.slice(indent.length), cols - 7).map((part, i) => (i ? ' │  ' : ' │ ' + indent) + part);
  });
  const rows = ['─'.repeat(cols), ' Bash command', ' Print the catalogue', divider,
    ...words, ...controls].slice(-height);
  rows[0] = rows[0]!.replace(/^ /u, '');
  return rows;
}

it.each([
  [100, 8, 83, 97],
  [122, 7, 48, 119],
] as const)('reproduces the short Claude permission at %i columns', (cols, count, min, max) => {
  const rows = cataloguePermission(cols, 24, false);
  const divider = '╌'.repeat(cols);
  expect(rows.slice(0, 4)).toEqual(['─'.repeat(cols), ' Bash command', ' Print the catalogue', divider]);
  expect(rows[4 + count]).toBe(divider);
  expect(rows[6 + count]).toBe(' Do you want to proceed?');
  const command = rows.slice(4, rows.lastIndexOf(divider));
  expect(command).toHaveLength(count);
  expect(command[0]).toMatch(/^ │ node -e "require/u);
  expect(command.slice(1).every(row => /^ │ {2}\S/u.test(row))).toBe(true);
  expect(command.every(row => row === row.trimEnd())).toBe(true);
  const widths = command.map(row => row.length);
  expect([Math.min(...widths), Math.max(...widths)]).toEqual([min, max]);
  const clipped = cataloguePermission(cols, 18, false);
  expect(clipped[0]).toBe(cols === 122 ? 'Print the catalogue' : divider);
  expect(clipped.slice(clipped.indexOf(divider) + 1, clipped.lastIndexOf(divider))).toEqual(command);
});

it.each([18, 24])('keeps the short Claude permission on width changes at %i rows', async height => {
  const { draw, notices } = approvalScans('claude', 100);
  const ages = [];
  for (const cols of [100, 122, 100]) ages.push(await draw(cols, height, cataloguePermission(cols, height, false)));
  expect(ages).toEqual([0, 2000, 4000]);
  expect(notices()).toEqual(['first']);
});

it('keeps the Claude description when only its left margin scrolls away', async () => {
  const { draw, notices } = approvalScans('claude', 122);
  expect(await draw(122, 24, cataloguePermission(122, 24, false))).toBe(0);
  const clipped = cataloguePermission(122, 18, false);
  expect(await draw(122, 18, clipped)).toBe(2000);
  expect(await draw(122, 19, cataloguePermission(122, 19, false))).toBe(4000);
  expect(await draw(122, 24, cataloguePermission(122, 24, false))).toBe(6000);
  clipped[0] = 'Replace the catalogue';
  expect(await draw(122, 18, clipped)).toBe(0);
  expect(notices()).toEqual(['first', 'first']);
});

it.each([17, 18, 24])('preserves leading command spaces after the Claude gutter at %i rows', async height => {
  const { draw, notices } = approvalScans('claude', 100);
  const frame = (cols: number, spaces: number) =>
    cataloguePermission(cols, height, false, ' '.repeat(spaces) + catalogue);
  expect(await draw(122, height, frame(122, 0))).toBe(0);
  expect(await draw(100, height, frame(100, 1))).toBe(0);
  expect(await draw(122, height, frame(122, 1))).toBe(2000);
  expect(await draw(100, height, frame(100, 2))).toBe(0);
  expect(await draw(122, height, frame(122, 2))).toBe(2000);
  expect(await draw(100, height, frame(100, 1))).toBe(0);
  expect(await draw(122, height, frame(122, 0))).toBe(0);
  expect(notices()).toEqual(['first', 'first', 'first', 'first', 'first']);
});

it('keeps a one-space Claude command line separate from a wrapped or joined word', async () => {
  const { draw, notices } = approvalScans('claude', 100);
  const frame = (cols: number, separator: string, height = 24) =>
    cataloguePermission(cols, height, false, catalogue.replace(' apple90', separator + 'apple90'));
  expect(await draw(100, 24, frame(100, '\n'))).toBe(0);
  expect(await draw(122, 24, frame(122, '\n'))).toBe(2000);
  expect(await draw(100, 24, frame(100, ' '))).toBe(0);
  const clipped = frame(122, '\n', 10);
  expect(clipped[0]).toMatch(/^│ apple90/u);
  expect(await draw(122, 10, clipped)).toBe(0);
  expect(await draw(100, 24, frame(100, '\n'))).toBe(2000);
  expect(await draw(122, 10, clipped)).toBe(4000);
  expect(await draw(100, 24, frame(100, ''))).toBe(0);
  expect(notices()).toEqual(['first', 'first', 'first', 'first']);
});

it.each([true, false])('keeps one Claude wait when the command wraps with a repeated option (%s)', async repeat => {
  const { draw, notices } = approvalScans('claude', 100);
  const sizes = [[100, 18], [100, 17], [100, 18], [122, 18], [100, 19], [100, 18],
    [80, 22], [100, 18], [122, 18], [160, 18], [122, 18], [100, 18], [80, 22]] as const;
  const ages = [];
  for (const [cols, height] of sizes) {
    ages.push(await draw(cols, height, cataloguePermission(cols, height, repeat)));
  }
  expect(ages).toEqual(sizes.map((_, step) => step * 2000));
  expect(notices()).toEqual(['first']);
});

it.each([true, false])('keeps a ruled Claude command across widths with padded choice rows (repeat %s)', async repeat => {
  const { draw, notices } = approvalScans('claude', 80);
  for (const [step, cols] of [80, 100, 122, 160, 122, 100, 80].entries()) {
    const rows = cataloguePermission(cols, 30, repeat).map(row => row.padEnd(cols));
    expect(await draw(cols, 30, rows)).toBe(2000 * step);
  }
  expect(notices()).toEqual(['first']);
});

it('reads the repeated Claude command in full at both widths and retains the visible command ending', () => {
  for (const [cols, count] of [[100, 2], [122, 4]] as const) {
    const rows = cataloguePermission(cols, 18, true);
    expect(rows.indexOf('╌'.repeat(cols))).toBe(count);
    const prompt = detectPrompt(rows.join('\n'), 'claude', 18, undefined, false, undefined, cols)!;
    const reading = visibleDecision(prompt.options)?.claude;
    expect(reading?.fields.filter(field => field.kind === 'choice').map(field => field.text)).toEqual([
      '   1. Yes', "   2. Yes, and don't ask again for: " + catalogue, '   3. No',
    ]);
    expect(catalogue.endsWith(reading!.command.tail!)).toBe(true);
  }
});

it.each([true, false])('starts another Claude wait for a changed row with a repeated option (%s)', async repeat => {
  const { draw, child, notices } = approvalScans('claude', 100);
  const original = cataloguePermission(100, 18, repeat);
  const other = cataloguePermission(122, 18, repeat);
  const changed = (row: string) => row.replace('apple90', 'apple99');
  const divider = other.lastIndexOf('╌'.repeat(122));
  const frames = [
    other.map((row, i) => i < divider ? changed(row) : row),
    other.map((row, i) => i < divider ? row.replace('apple90', ' apple90') : row),
    other.map(row => repeat ? row.replace(/\bapple2\b/u, 'appleX') : row.replace('node *', 'node a*')),
    other.map(row => row.replace(repeat ? '3. No' : 'auto mode', repeat ? '3. No, cancel' : 'plan mode')),
  ];
  expect(await draw(100, 18, original)).toBe(0);
  for (const frame of frames) {
    expect(frame).not.toEqual(other);
    expect(await draw(122, 18, frame)).toBe(0);
    expect(await draw(100, 18, original)).toBe(0);
  }
  await child.write('\r', { humanInput: true });
  expect(await draw(122, 18, other)).toBe(0);
  expect(notices()).toHaveLength(2 + 2 * frames.length);
});

it('keeps the ruled Claude command as the viewer and its permission countdown change', async () => {
  const { draw, child, notices } = approvalScans('claude', 100);
  const ages = [];
  for (const [step, [cols, height]] of claudeSizes.entries()) {
    ages.push(await draw(cols, height, ruledPermission(cols, height, step)));
  }
  expect(ages).toEqual([0, 2000, 4000, 6000, 8000, 10000]);
  expect(notices()).toEqual(['first']);
  await child.write('\r', { humanInput: true });
  expect(await draw(100, 30, ruledPermission(100, 30, 5))).toBe(0);
  expect(notices()).toEqual(['first', 'first']);
});

it('starts another Claude wait for each changed command even with the same permission choices', async () => {
  const { draw, notices } = approvalScans('claude', 100);
  for (const [step, [cols, height]] of claudeSizes.entries()) {
    const rows = ruledPermission(cols, height, 0);
    rows[rows.indexOf('╌'.repeat(cols)) + 1] += ' --plot ' + step;
    expect(await draw(cols, height, rows)).toBe(0);
  }
  expect(notices()).toEqual(claudeSizes.map(() => 'first'));
});

it.each(['Edit file', 'Create file', 'Write file', 'Fetch', 'Tool use'])(
  'bounds a ruled Claude %s request by its heading and final choice', async title => {
    const { draw, notices } = approvalScans('claude', 100);
    const frame = (step: number) => ['● Reviewing ' + step, '─'.repeat(100), ' ' + title + '   ' + step + ' of 8',
      ' D:/sample/seed', ' Look up the details', '', ' May I use the sample?', ' ❯ 1. Yes',
      '   2. Yes, and don’t ask again for: node *', '   3. Yes, and switch to auto mode · auto mode handles these prompts for you',
      '   4. No', '      Leave this folder unchanged', '', ' controls ' + step];
    expect(await draw(100, 30, frame(1))).toBe(0);
    expect(await draw(100, 30, frame(2))).toBe(2000);
    for (const index of [3, 4, 6, 8, 9, 11]) {
      const rows = frame(2);
      rows[index] = rows[index]!.replace(/(\w+)(\W*)$/u, '$1s$2');
      expect(await draw(100, 30, rows)).toBe(0);
      expect(await draw(100, 30, frame(2))).toBe(0);
    }
    expect(notices()).toHaveLength(13);
  });

it.each([
  ['Web search', 'Do you want to proceed?'],
  ['Use skill "garden"?', 'Do you want to proceed?'],
  ['Edit notebook', 'Do you want to make this edit to a.ipynb?'],
  ['Overwrite file', 'Do you want to overwrite a.txt?'],
  ['Monitor command', 'Do you want to proceed?'],
])('takes the first title below the nearest Claude rule for %s', async (title, question) => {
  const { draw, notices } = approvalScans('claude', 100);
  const rule = '─'.repeat(100);
  const rows = (step: number, label = title) => [rule, ' Prior note ' + step, '', rule, '',
    ' ' + label + ' ' + step + ' of 4', ' Review the sample', '', ' ' + question, ' ❯ 1. Yes',
    '   2. Yes, and don’t ask again for this', '   3. No', '', ' tab to amend · esc to cancel'];
  expect(await draw(100, 30, rows(1))).toBe(0);
  expect(await draw(100, 30, rows(2))).toBe(2000);
  expect(await draw(100, 30, rows(3, title + ' again'))).toBe(0);
  expect(notices()).toEqual(['first', 'first']);
});

it.each([
  ['editor', ['❯ draft']],
  ['table', [' │ Name │ Size │', ' │ Lake │ 12   │']],
  ['reply', ['● Here is the report.', '  A second paragraph.']],
  ['another question', [' Select an item?', ' ❯ 1. Lake', '   2. Wood']],
] as const)('does not bound a Claude request through a separate %s', async (_, drawing) => {
  const { draw, notices } = approvalScans('claude', 100);
  for (const target of ['garden', 'lake']) {
    const rows = [' Subject ' + target, '─'.repeat(100), ' Notes', ...drawing, '', ' Do you want to proceed?',
      ' ❯ 1. Yes', '   2. No', '', ' tab to amend · esc to cancel'];
    expect(await draw(100, 30, rows)).toBe(0);
  }
  expect(notices()).toEqual(['first', 'first']);
});

it('keeps the request above an editor closing rule or a short separator in the comparison', async () => {
  const { draw, notices } = approvalScans('claude', 100);
  const rule = '─'.repeat(100);
  for (const boundary of [[rule, '❯ draft', rule], [rule.slice(1)]]) {
    for (const target of ['garden', 'lake']) {
      const rows = [' Subject ' + target, ...boundary, ' Notes', ' Contents', '', ' Do you want to proceed?',
        ' ❯ 1. Yes', '   2. No', '', ' tab to amend · esc to cancel'];
      expect(await draw(100, 30, rows)).toBe(0);
    }
  }
  expect(notices()).toHaveLength(4);
});

it('keeps a Claude request when its description and command wrap but retains their text', async () => {
  const { draw } = approvalScans('claude', 100);
  const rows = ruledPermission(100, 30, 0);
  rows.splice(5, 1, ' Run the sample', ' that writes garden.txt');
  rows.splice(9, 1, ' node -e', ' "sample(\'garden.txt\',\'seeds\')"');
  expect(await draw(100, 30, rows)).toBe(0);
  const wide = ruledPermission(122, 30, 0);
  expect(await draw(122, 30, wide)).toBe(2000);
  wide[5] += ' elsewhere';
  expect(await draw(122, 30, wide)).toBe(0);
});

it('ignores empty bars and gaps between parts of a Claude permission at a known width', async () => {
  const { draw } = approvalScans('claude', 100);
  const rows = ruledPermission(100, 30, 0);
  expect(await draw(100, 30, rows)).toBe(0);
  rows.splice(8, 0, '   ', ' │');
  rows.splice(-3, 0, ' │');
  expect(await draw(100, 30, rows)).toBe(2000);
  rows.splice(rows.indexOf(' ❯ 1. Yes'), 0, ' │', '');
  rows.splice(rows.indexOf(' PowerShell command'), 0, '');
  rows.splice(rows.findIndex(row => row.startsWith('      "sample')), 0, ' │');
  expect(await draw(100, 30, rows)).toBe(4000);
  expect(await draw(122, 30, ruledPermission(122, 30, 0))).toBe(6000);
});

it('ignores a full row of written spaces before the Claude question across widths', async () => {
  const { draw, notices } = approvalScans('claude', 100);
  const rows = (width: number) => ['Bash command', '  print example', ' '.repeat(width) + 'Do you want to proceed?',
    '❯ 1. Yes', '  2. No'];
  expect(await draw(100, 30, rows(0))).toBe(0);
  expect(await draw(100, 30, rows(100))).toBe(2000);
  expect(await draw(122, 30, rows(122))).toBe(4000);
  expect(await draw(100, 30, rows(0))).toBe(6000);
  expect(notices()).toEqual(['first']);
});

it('bounds the Claude permission at its title and controls while the warning counts down', async () => {
  const { f, show, notices } = claudeDialog();
  const frame = (tick: string, step: number, command = 'inspect sample') => {
    const rows = claudePermission(paintedCountdown(tick), command);
    rows[0] += ' ' + step + ' of 4';
    return [' ⠋ Reviewing ' + step + ' files', '', ...rows, ' Active for ' + step + 'm'];
  };
  await show(frame('1:51', 1));
  f.time(73000);
  await show(frame('0:43', 2));
  expect(notices()).toEqual([[1, 'first']]);
  expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(68000);
  await show(frame('0:43', 2, 'inspect samples'));
  await show(frame('0:43', 2, 'inspect samples').map(row => row.replace('Bash command', 'PowerShell command')));
  expect(notices()).toEqual([[1, 'first'], [2, 'first'], [3, 'first']]);
});

it('recognises the short painted Claude warning at the separated question margin', async () => {
  const { show, notices } = claudeDialog();
  for (const tick of ['1:51', '0:43']) {
    await show(claudePermission(paintedCountdown(tick).replace(', to avoid holding up an unattended session', '')));
  }
  expect(notices()).toEqual([[1, 'first']]);
});

// 73 drawn screens are about a second of work on a quiet computer.
it.each([120, 100, 56])('keeps one first notice for a minute of Claude permission ticks at %i columns', async cols => {
  const { f, child, show, notices } = claudeDialog(cols);
  const scan = async (elapsed: number, rows: string[]) => {
    f.time(5000 + elapsed * 1000);
    await show(rows);
  };
  for (let elapsed = 0; elapsed <= 68; elapsed++) {
    const seconds = 111 - elapsed;
    const duration = String(Math.floor(seconds / 60)) + ':' + String(seconds % 60).padStart(2, '0');
    await scan(elapsed, claudePermission(paintedCountdown(duration)));
  }
  expect(notices()).toEqual([[1, 'first']]);
  expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(68000);
  const warning = paintedCountdown('0:42');
  await scan(69, claudePermission(warning, 'cat other.txt'));
  expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(0);
  await scan(70, claudePermission(warning, 'cat other.txt', 'Allow this command?'));
  await scan(71, claudePermission(warning, 'cat other.txt', 'Allow this command?', 'Yes, once'));
  expect(notices()).toEqual([[1, 'first'], [2, 'first'], [3, 'first'], [4, 'first']]);
  await child.write('\r', { humanInput: true });
  await scan(72, claudePermission(warning, 'cat other.txt', 'Allow this command?', 'Yes, once'));
  expect(notices()).toEqual([[1, 'first'], [2, 'first'], [3, 'first'], [4, 'first'], [5, 'first']]);
}, 30_000);

it('keeps a replacement command distinct while the Claude countdown continues', async () => {
  const { show, notices } = claudeDialog();
  for (const [seconds, command] of [[41, 'cat a'], [40, 'cat a'], [40, 'cat b'], [39, 'cat b']] as const) {
    await show(claudePermission(paintedCountdown(String(seconds) + 's'), command));
  }
  expect(notices()).toEqual([[1, 'first'], [2, 'first']]);
});

it.each(['above question', 'above choices', 'below choices'])('checks the painted word-wrapped Claude countdown %s', async position => {
  const { show, notices } = claudeDialog();
  for (const token of ['1:00', '59s']) {
    const warning = paintedCountdown(token).replace('holding up', 'holding\r\n up');
    const rows = claudePermission(warning);
    if (position !== 'above question') {
      rows.splice(4, 1);
      rows.splice(position === 'above choices' ? rows.findIndex(row => row.includes('❯')) : rows.length - 1, 0, warning);
    }
    await show(rows);
  }
  expect(notices()).toEqual(position === 'above question' ? [[1, 'first']] : [[1, 'first'], [2, 'first']]);
});

it('keeps the episode when the Claude countdown appears and clears', async () => {
  const { show, notices } = claudeDialog();
  const rows = claudePermission(paintedCountdown('0:40'));
  const idle = rows.filter((_, i) => i !== 4);
  for (const frame of [idle, rows, idle]) await show(frame);
  expect(notices()).toEqual([[1, 'first']]);
});

it.each(['', ' ', '   '])('retains a multiline command containing the countdown text at margin %j', margin => {
  const f = fixture(), child = f.child();
  for (const s of ['20s', '19s']) {
    const rows = claudePermission(margin + claudeCountdown(s), 'echo preparing');
    rows.splice(3, 1); // The reviewer’s command continues directly onto this row.
    child.show(rows.join('\n'), 'claude');
  }
  expect(f.history().map(m => m.notice?.episode)).toEqual([1, 2]);
});

it('requires painted cells even when the text-only projection has the full warning layout', () => {
  const f = fixture(), child = f.child();
  for (const s of ['20s', '19s']) child.show(claudePermission(' ⚠ ' + claudeCountdown(s)).join('\n'), 'claude');
  expect(f.history().map(m => m.notice?.episode)).toEqual([1, 2]);
});

it.each(['', ' ', '  '])('recognises the captured tool-use layout at a common dialog margin %j', async margin => {
  const { show, notices } = claudeDialog();
  for (const s of ['1:48', '1:47']) {
    const rows = ['Tool use                      3 of 12', 'Example lookup (MCP)', 'id: sample', '',
      'About the lookup:', '│ Reads the sample', '', paintedCountdown(s, '').replace(' session', '\r\n' + margin + 'session'),
      '', 'Do you want to proceed?', '❯ 1. Yes', '  2. No', '', 'Esc to cancel'];
    await show(rows.map(row => row ? margin + row : ''));
  }
  expect(notices()).toEqual([[1, 'first']]);
});

it('recognises the Bash warning just below the separated Claude permission reason', async () => {
  const { show, notices } = claudeDialog();
  for (const s of ['20s', '19s']) {
    const rows = claudePermission(paintedCountdown(s));
    rows.splice(4, 0, ' │ Dangerous rm operation on working directory or its ancestor: /sample');
    await show(rows);
  }
  expect(notices()).toEqual([[1, 'first']]);
});

it('retains a countdown-shaped MCP argument when the tool description boundary is missing', async () => {
  const { show, notices } = claudeDialog();
  for (const s of ['20s', '19s']) {
    const rows = claudePermission(paintedCountdown(s));
    rows.splice(0, 3, ' Tool use', ' Example lookup (MCP)', ' argument: |');
    await show(rows);
  }
  expect(notices()).toEqual([[1, 'first'], [2, 'first']]);
});

it.each(['33', '93', '38;2;150;108;30', '38;2;255;153;0', '38;2;255;204;0'])(
  'recognises the Claude warning palette with SGR %s', async colour => {
    const { show, notices } = claudeDialog();
    for (const s of ['20s', '19s']) await show(claudePermission(paintedCountdown(s).replace(warningInk, '\x1b[' + colour + 'm')));
    expect(notices()).toEqual([[1, 'first']]);
  });

it('keeps a painted command continuation distinct from the genuine Claude countdown below it', async () => {
  const { show, notices } = claudeDialog();
  for (const [operand, clock] of [['20s', '1:01'], ['20s', '1:00'], ['19s', '1:00'], ['19s', '59s']] as const) {
    await show(claudePermission(paintedCountdown(clock), 'echo preparing\r\n' + paintedCountdown(operand, '   ')));
  }
  expect(notices()).toEqual([[1, 'first'], [2, 'first']]);
});

it.each([
  ['plain glyph', (s: string) => ' ⚠ ' + claudeCountdown(s)],
  ['yellow text without glyph', (s: string) => paintedCountdown(s).replace('⚠ ', '')],
  ['glyph only yellow', (s: string) => paintedCountdown(s).replace('⚠ ', '⚠\x1b[0m ')],
  ['wrong colour', (s: string) => paintedCountdown(s).replace(warningInk, '\x1b[31m')],
  ['inverse video', (s: string) => paintedCountdown(s).replace(warningInk, warningInk + '\x1b[7m')],
  ['unpainted duration', (s: string) => paintedCountdown(s).replace(s, '\x1b[0m' + s + warningInk)],
  ['unpainted continuation', (s: string) => paintedCountdown(s).replace(' unattended', '\x1b[0m\r\n unattended')],
] as const)('retains Claude warning-shaped data with %s', async (_name, paint) => {
  const { show, notices } = claudeDialog();
  for (const s of ['20s', '19s']) await show(claudePermission(paint(s)));
  expect(notices()).toEqual([[1, 'first'], [2, 'first']]);
});

it.each([
  { name: 'command indent', warning: '   ', command: '   ', separator: true },
  { name: 'missing separator', warning: ' ', command: '   ', separator: false },
  { name: 'left of the question', warning: '', command: '   ', separator: true },
  { name: 'flush command before a separator', warning: ' ', command: ' ', separator: true },
  { name: 'flush command without a separator', warning: ' ', command: ' ', separator: false },
])('retains a painted warning at an unverified boundary: $name', async ({ warning, command, separator }) => {
  const { show, notices } = claudeDialog();
  for (const s of ['20s', '19s']) {
    const rows = claudePermission(paintedCountdown(s, warning));
    rows[2] = command + 'echo preparing';
    if (!separator) rows.splice(3, 1);
    await show(rows);
  }
  expect(notices()).toEqual([[1, 'first'], [2, 'first']]);
});

it('keeps the warning when the question has the same ink', async () => {
  const { show, notices } = claudeDialog();
  for (const s of ['20s', '19s']) {
    const rows = claudePermission(paintedCountdown(s));
    rows[6] = warningInk + rows[6] + '\x1b[0m';
    await show(rows);
  }
  expect(notices()).toEqual([[1, 'first'], [2, 'first']]);
});

it('keeps the command, choices and near matches to the Claude warning literal', () => {
  const f = fixture(), child = f.child();
  const warning = claudeCountdown('20s');
  for (const token of ['20s', '19s']) child.show(claudePermission(warning, claudeCountdown(token)).join('\n'), 'claude');
  for (const token of ['20s', '19s']) child.show(claudePermission(warning, 'cat x', 'Allow?', claudeCountdown(token)).join('\n'), 'claude');
  for (const text of [warning + ' for job 1', warning + ' for job 2', 'echo ' + warning, 'echo ' + claudeCountdown('19s'),
    claudeCountdown('1:99'), claudeCountdown('1:98')]) child.show(claudePermission(text).join('\n'), 'claude');
  for (const token of ['20s', '19s']) child.show(claudePermission(claudeCountdown(token)).join('\n'), 'generic');
  expect(f.history().map(m => m.notice?.episode)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
});

it.each(['command', 'command beneath the question', 'quoted example'])('preserves the complete countdown sentence used as a %s', position => {
  const f = fixture(), child = f.child();
  for (const token of ['20s', '19s']) {
    const rows = claudePermission(claudeCountdown(token));
    if (position === 'quoted example') {
      rows[0] = ' Preview';
      rows[6] = ' Does the displayed example look right?';
    } else {
      rows.splice(2, 2);
      if (position === 'command beneath the question') rows.splice(2, 3, ' Do you want to proceed?', claudeCountdown(token));
    }
    child.show(rows.join('\n'), 'claude');
  }
  expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[1, 'first'], [2, 'first']]);
});

/** Put the settled scans one repaint window after the grid change. */
async function resizeBeforeScan(f: ReturnType<typeof fixture>, child: Session, time: number, cols: number, rows: number) {
  if (child.cols !== cols || child.rows !== rows) {
    f.time(time - 1000);
    await f.daemon['resizeFromClient'](child, cols, rows, false, 'cli');
  }
  f.time(time);
}

it('keeps one Grok approval and age when the left panel opens, changes and closes', async () => {
  const { f, child, scan, age } = grokApproval(112);
  const draw = async (time: number, cols: number, left: number, command?: string, last?: string) => {
    await resizeBeforeScan(f, child, time, cols, 24);
    const rows = besidePanel(sideApproval(command, last), left, 'Work ' + time);
    await scan(time, rows);
    const waiting = f.daemon['listWithPrompts']()[0]?.waitingOnPrompt;
    expect(waiting?.options).toContain('2 (•) Yes, proceed');
    expect(waiting?.question).not.toContain('Work ');
    expect(child.nudgeState(time + 2000).reason).toBe('prompt');
  };
  const sizes = [[112, 0], [140, 40], [140, 40], [160, 44], [112, 0], [130, 36], [112, 0]];
  for (const [i, size] of sizes.entries()) {
    await draw(5000 + i * 5000, size[0]!, size[1]!);
    expect(f.history().map(message => message.notice?.phase)).toEqual(['first']);
    expect(age()).toBe(i * 5000);
  }
  await draw(40000, 160, 44, 'inspect other');
  expect(age()).toBe(0);
  await draw(45000, 112, 0, 'inspect other');
  expect(age()).toBe(5000);
  await draw(50000, 140, 40, 'inspect other', 'Always allow');
  expect(age()).toBe(0);
  expect(f.history().map(message => message.notice?.phase)).toEqual(['first', 'first', 'first']);
});

it('starts wide and keeps a fully painted Grok approval when the panel closes and reopens', async () => {
  const { f, child, scan, age } = grokApproval(140);
  const draw = async (time: number, cols: number, left: number, command?: string) => {
    await resizeBeforeScan(f, child, time, cols, 24);
    await scan(time, [paintedApproval(cols, left, command)]);
  };
  await draw(5000, 140, 40);
  expect(age()).toBe(0);
  await draw(10000, 112, 0);
  expect(age()).toBe(5000);
  await draw(15000, 160, 44);
  expect(age()).toBe(10000);
  await draw(20000, 112, 0, 'inspect  sample');
  expect(age()).toBe(0);
  expect(f.history().map(message => message.notice?.phase)).toEqual(['first', 'first']);
});

it('holds Grok mail for a draft and releases it for an empty editor across panel resizes', async () => {
  const { f, child, scan } = grokApproval(112);
  let time = 5000;
  for (const [cols, left] of [[112, 0], [160, 40], [140, 40], [112, 0]] as const) {
    await resizeBeforeScan(f, child, time, cols, 24);
    for (const draft of ['unfinished', '']) {
      const rows = besidePanel(sideTurn(cols - left, draft), left);
      const input = rows.findIndex(row => row.includes('│ > '));
      rows.push('\x1b[' + (input + 1) + ';' + (left + 7 + draft.length) + 'H');
      await scan(time, rows);
      time += 5000;
      const state = child.nudgeState(child.lastChangeAt() + 2000, undefined, true);
      expect(state.ready).toBe(!draft);
      if (draft) {
        expect(state.reason).toBe('draft');
        expect(child.nudgeReadyWithLine(draft)).toBe(true);
      }
    }
  }
});

it('keeps the Muse command list out of waiting reports and parent notices', async () => {
  const f = fixture(), child = renderedChild(f, 'muse', 80);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  cleanups.push(() => { void child['renderer'].dispose(); });
  const rule = (title = '') => '\x1b[2;38;2;103;108;116m' + title.padEnd(80, '─') + '\x1b[0m';
  for (const [i, draft] of ['/', '/st', '/status'].entries()) {
    f.time(5000 + i * 5000);
    const rows = [rule('── Voice input (Alt+V to start) '), '❯ ' + draft, rule(),
      '  /start   Start a session', '❯ /status  Continue? [y/n]'];
    await child['renderer'].write('\x1b[2J\x1b[H' + rows.join('\r\n') + '\x1b[2;' + (draft.length + 3) + 'H');
    await f.daemon['scanForPromptStalls']();
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt).toBeUndefined();
    expect(child.nudgeState(child.lastChangeAt() + 2000).reason).toBe('draft');
  }
  expect(f.history()).toEqual([]);
});

it('keeps margin-filled Muse lists quiet inside and above the Voice rules', async () => {
  const f = fixture(), child = renderedChild(f, 'muse', 80);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  cleanups.push(() => { void child['renderer'].dispose(); });
  for (const [i, position] of ['clipped', 'inside', 'above'].entries()) {
    await child['renderer'].write(museSlash('/status', {
      commands: ['/start', '/status'], selected: 1, description: 'Continue? [y/n]',
      clipped: position === 'clipped', above: position === 'above',
    }));
    f.time(5000 + i * 5000);
    await f.daemon['scanForPromptStalls']();
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt).toBeUndefined();
    expect(child.nudgeState(child.lastChangeAt() + 2000).reason).toBe('draft');
  }
  expect(f.history()).toEqual([]);
});

it('keeps one first notice and age as Muse redraws a staged command at different widths', async () => {
  const f = fixture(), child = renderedChild(f, 'muse', 80);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  cleanups.push(() => { void child['renderer'].dispose(); });
  const scan = async (time: number, cols: number, rows = musePermission(cols)) => {
    await resizeBeforeScan(f, child, time, cols, cols === 80 ? 24 : 25);
    rows[0] = '\x1b[1m' + rows[0] + '\x1b[0m';
    await child['renderer'].write('\x1b[2J\x1b[H' + rows.join('\r\n'));
    await f.daemon['scanForPromptStalls']();
  };
  const age = () => f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs;
  for (const [i, cols] of [80, 83, 80, 83, 80, 120].entries()) await scan(5000 + i * 5000, cols);
  expect(f.history().map(m => [m.notice?.kind, m.notice?.phase])).toEqual([['permission', 'first']]);
  expect(age()).toBe(25000);
  for (const [i, [from, to]] of ([['quick', 'slow'], ['file', 'item'], ['1/2', '2/2'],
    ['Always allow', 'Always refuse']] as const).entries()) {
    await scan(35000 + i * 10000, 80, musePermission(80).map(line => line.replace(from, to)));
    expect(age()).toBe(0);
    await scan(40000 + i * 10000, 83);
    expect(age()).toBe(0);
  }
  expect(f.history().map(m => m.notice?.phase)).toEqual(Array(9).fill('first'));
});

function hiddenMuseCommand() {
  const f = fixture(), child = renderedChild(f, 'muse', 80);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  cleanups.push(() => { void child['renderer'].dispose(); });
  const scan = async (time: number, rows?: string[], refresh = false) => {
    f.time(time);
    if (rows) {
      // The text captures omit the bold heading of an answerable menu.
      const painted = rows.map((row, i) => i === 1 ? '\x1b[1m' + row + '\x1b[0m' : row);
      await child['renderer'].write('\x1b[2J\x1b[H' + painted.join('\r\n'));
    }
    if (refresh) f.daemon['refreshWaitingReport'](child);
    else await f.daemon['scanForPromptStalls']();
  };
  return { f, child, scan, notices: () => f.history().map(m => m.notice?.phase),
    age: () => f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs };
}

it.each(['hidden', 'visible'])('keeps one Muse wait as padding and separators change around a %s command', async mode => {
  const { f, child, scan, notices, age } = hiddenMuseCommand();
  const hidden = mode === 'hidden';
  const sizes = [[100, 40], [80, 24], [120, 34], [83, 25]] as const;
  let time = 5000;
  const draw = async (cols: number, height: number, compact: boolean, edits: readonly (readonly [string, string])[] = []) => {
    await resizeBeforeScan(f, child, time, cols, height);
    const rows = paintedMusePermission(cols, hidden, compact);
    const painted = edits.reduce((lines, [from, to]) => {
      const changed = lines.map(row => row.replace(from, to));
      expect(changed).not.toEqual(lines);
      return changed;
    }, rows);
    await scan(time, painted);
    // Check the actual cells, including spaces absent from the public screen.
    expect(child['renderer'].promptRows().slice(0, painted.length).map(row => row.text)).toEqual(painted);
    time += 5000;
  };
  for (const reverse of [false, true]) {
    for (const [cols, height] of sizes) {
      await draw(cols, height, (height === 24) !== reverse);
      expect(notices()).toEqual(['first']);
      expect(age()).toBe(time - 10000);
    }
  }
  const changes: [string, string][] = [hidden ? ['13.txt', '99.txt'] : ['bbbb', 'bbcb'], ['Stage 1/2', 'Stage 2/2'],
    ['Always allow', 'Always admit']];
  for (let i = 0; i < changes.length; i++) {
    const edits = changes.slice(0, i + 1);
    await draw(80, 24, true, edits);
    expect(age()).toBe(0);
    await draw(83, 25, false, edits);
    expect(age()).toBe(5000);
    expect(notices()).toEqual(Array(i + 2).fill('first'));
  }
});

it.each([6000, 300])('keeps one Muse wait across four partial redraws %i ms apart', async interval => {
  const { f, child, scan, notices, age } = hiddenMuseCommand();
  let previous = omittedMusePermission(80);
  await scan(5000, previous);
  expect(notices()).toEqual(['first']);
  const check = (time: number) => {
    expect(notices()).toEqual(['first']);
    expect(age()).toBe(time - 5000);
  };
  for (const [step, cols] of ([83, 80, 83, 80] as const).entries()) {
    const time = 5000 + (step + 1) * interval;
    const next = omittedMusePermission(cols);
    f.time(time);
    await child.resize(cols, cols === 83 ? 25 : 24);
    // The old rows have spare columns on growth and lose their ends on shrink.
    await scan(time, previous.map(row => row.slice(0, cols)), step === 2);
    check(time);
    await scan(time + 20, next.slice(0, -3));
    check(time + 20);
    await scan(time + 40, []);
    check(time + 40);
    await scan(time + 80, next);
    check(time + 80);
    if (interval > 1000 || step === 3) {
      await scan(time + 1000);
      check(time + 1000);
      const report = f.daemon['waitingReports'].get(child.id)!;
      expect(report.resize).toBe(child.reportResizeRevision);
      expect(report.decisionsByWidth.get(cols)).toBe(decisionForReport(child.answerablePrompt(child.getScreen())!.options));
    }
    previous = next;
  }
});

it.each([
  ['stage', 'Stage 1/2', 'Stage 2/2'],
  ['argument', '13.txt', '99.txt'],
  ['choice', 'workspace', 'directory'],
] as const)('reports a lasting Muse %s change by the resize deadline', async (_field, from, to) => {
  const { f, child, scan, notices, age } = hiddenMuseCommand();
  const before = omittedMusePermission(80), after = omittedMusePermission(83).map(row => row.replace(from, to));
  await scan(5000, before);
  f.time(11000);
  await child.resize(83, 25);
  await scan(11000, before);
  await scan(11100, after);
  await scan(11999, after, true);
  expect(notices()).toEqual(['first']);
  expect(age()).toBe(6999);
  await scan(12000);
  expect(notices()).toEqual(['first', 'first']);
  expect(age()).toBe(0);
  await scan(13000);
  expect(age()).toBe(1000);
  expect(notices()).toEqual(['first', 'first']);
});

it('does not give a changed Muse command a second grace period after an announced resize', async () => {
  const { f, child, scan, notices, age } = hiddenMuseCommand();
  await scan(5000, omittedMusePermission(80));
  f.time(11000);
  await f.daemon['resizeFromClient'](child, 83, 25, false, 'cli');
  await scan(11010, omittedMusePermission(80));
  await scan(11999, omittedMusePermission(83).map(row => row.replace('13.txt', '99.txt')));
  expect(notices()).toEqual(['first']);
  await scan(12000);
  expect(notices()).toEqual(['first', 'first']);
  expect(age()).toBe(0);
});

it.each([0, 400, 999, 1000, 5000])('uses only the time left when the first scan follows a resize by %i ms', async delay => {
  const { f, child, scan, notices, age } = hiddenMuseCommand();
  await scan(5000, omittedMusePermission(80));
  f.time(11000);
  await child.resize(80, 25);
  f.utcOffset(-3000);
  const replacement = omittedMusePermission(80).map(row => row.replace('13.txt', '99.txt'));
  await scan(11000 + delay, replacement);
  if (delay < 1000) {
    expect(notices()).toEqual(['first']);
    expect(age()).toBe(6000 + delay);
    await scan(11999);
    expect(notices()).toEqual(['first']);
    await scan(12000);
  }
  expect(notices()).toEqual(['first', 'first']);
  expect(age()).toBe(0);
  expect(f.daemon['promptGeometryGrace'].has(child.id)).toBe(false);
});

it('shares one repaint deadline across renderer resizes before the first scan', async () => {
  const { f, child, scan, notices, age } = hiddenMuseCommand();
  await scan(5000, omittedMusePermission(80));
  for (const [step, cols] of ([83, 80, 83, 80] as const).entries()) {
    f.time(11000 + step * 300);
    await child.resize(cols, 24);
  }
  await scan(11999, omittedMusePermission(80).map(row => row.replace('Stage 1/2', 'Stage 2/2')));
  expect(notices()).toEqual(['first']);
  await scan(12000);
  expect(notices()).toEqual(['first', 'first']);
  expect(age()).toBe(0);
});

it('protects a later partial resize when the first deadline passed before its timer ran', async () => {
  const { f, child, scan, notices, age } = hiddenMuseCommand();
  await scan(5000, omittedMusePermission(80));
  f.time(11000);
  await child.resize(83, 25);
  await scan(11100, omittedMusePermission(80));
  f.time(12500);
  await child.resize(80, 24);
  await scan(12600, omittedMusePermission(83).map(row => row.slice(0, 80)));
  expect(notices()).toEqual(['first']);
  expect(age()).toBe(7600);
  await scan(13500, omittedMusePermission(80));
  expect(age()).toBe(8500);
  expect(notices()).toEqual(['first']);
});

it('sends a due reminder on the first check after the resize window has elapsed', async () => {
  const { f, child, scan, notices, age } = hiddenMuseCommand();
  await scan(5000, omittedMusePermission(80));
  f.daemon['notices'].configure(1);
  f.time(60000);
  await child.resize(80, 25);
  f.time(65000);
  f.tick();
  expect(notices()).toEqual(['first', 'reminder']);
  await scan(65000);
  expect(age()).toBe(60000);
  expect(notices()).toEqual(['first', 'reminder']);
});

it.each(['client', 'renderer'])('keeps the first deadline for a new Muse stage during rapid %s resizes', async source => {
  const { f, child, scan, notices, age } = hiddenMuseCommand();
  await scan(5000, omittedMusePermission(80));
  for (const [step, cols] of ([83, 80, 83, 80] as const).entries()) {
    const time = 11000 + step * 300;
    f.time(time);
    if (source === 'client') await f.daemon['resizeFromClient'](child, cols, 24, false, 'cli');
    else await child.resize(cols, 24);
    await scan(time, omittedMusePermission(cols).map(row => row.replace('Stage 1/2', 'Stage 2/2')));
    expect(notices()).toEqual(['first']);
  }
  await scan(12000);
  expect(notices()).toEqual(['first', 'first']);
  expect(age()).toBe(0);
});

it('checks a due reminder against the settled Muse drawing when it sees the resize first', async () => {
  const { f, child, scan, notices, age } = hiddenMuseCommand();
  await scan(5000, omittedMusePermission(80));
  f.daemon['notices'].configure(1);
  f.time(65000);
  await child.resize(83, 25);
  f.tick();
  expect(notices()).toEqual(['first']);
  await scan(65100, omittedMusePermission(83));
  // The reminder timer can also beat the scheduled scan at the deadline.
  f.time(66000);
  f.tick();
  expect(notices()).toEqual(['first', 'reminder']);
  await scan(66000);
  expect(notices()).toEqual(['first', 'reminder']);
  expect(age()).toBe(61000);
});

function resizedApproval(agent: 'muse' | 'grok') {
  const f = fixture(), child = renderedChild(f, agent, 80);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  cleanups.push(() => { void child['renderer'].dispose(); });
  const draw = async (time: number, cols: number, edit?: readonly [string, string], height = 24) => {
    await resizeBeforeScan(f, child, time, cols, height);
    const omitted = cols === 80 ? 3 : cols === 83 ? 2 : 0;
    const head = cols === 80 ? 'inspect src' : 'inspect src/files';
    const tail = cols === 80 ? 'report.txt' : '--out report.txt';
    const complete = 'inspect src/files --mode safe --out report.txt';
    let rows: string[];
    if (agent === 'muse') {
      rows = musePermission(cols, omitted ? head : complete);
      if (omitted) rows.splice(3, 0, '    … ' + omitted + ' command rows omitted', '    ' + tail);
      rows[0] = '\x1b[1m' + rows[0] + '\x1b[0m';
    } else {
      rows = ['  │', '  │  >  Check the report?', '  │  │ ' + (omitted ? head : complete),
        ...(omitted ? ['  │  … +' + omitted + ' lines  Ctrl+F to expand', '  │  : ' + tail] : []),
        '  │  e edit pattern', '  │', '  │  1 (•) Allow once', '  │  2 (○) Always allow', '  │',
        '  1/2:select  │  e:edit pattern  │  Ctrl+f:' + (omitted ? 'expand' : 'collapse')];
    }
    const text = rows.join('\r\n');
    if (edit) expect(text).toContain(edit[0]);
    await child['renderer'].write('\x1b[2J\x1b[H' + (edit ? text.replace(...edit) : text));
    await f.daemon['scanForPromptStalls']();
  };
  return { draw, child, notices: () => f.history().map(m => m.notice?.phase),
    age: () => f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs };
}

it.each(['grok', 'muse'] as const)('keeps a %s approval when the viewer gains a row after a wider read', async agent => {
  const { draw, age, notices } = resizedApproval(agent);
  await draw(5000, 83, undefined, 25);
  await draw(7000, 200, undefined, 50);
  const reveal = ['inspect src/files', 'inspect src/files --mode'] as const;
  await draw(9000, 83, reveal, 26);
  expect(notices()).toEqual(['first']);
  expect(age()).toBe(4000);
  await draw(11000, 83, ['inspect src/files', 'inspect src/files --move'], 25);
  expect(notices()).toEqual(['first', 'first']);
  expect(age()).toBe(0);
});

it.each(['muse', 'grok'] as const)('keeps one %s age over eight resizes with different amounts of the command visible', async agent => {
  const { draw, age, notices } = resizedApproval(agent);
  for (const [i, cols] of [80, 83, 80, 120, 83, 120, 80, 83, 80].entries()) {
    await draw(5000 + i * 5000, cols);
    expect(notices()).toEqual(['first']);
    expect(age()).toBe(i * 5000);
  }
});

it.each(['muse', 'grok'] as const)('retains earlier %s evidence when a narrow pane hides a later edit', async agent => {
  const { draw, age, notices } = resizedApproval(agent);
  await draw(5000, 120);
  await draw(10000, 80);
  await draw(15000, 80);
  await draw(20000, 83);
  expect(notices()).toEqual(['first']);
  await draw(25000, 130, ['safe', 'fast']);
  expect(notices()).toEqual(['first', 'first']);
  expect(age()).toBe(0);
});

it.each(['muse', 'grok'] as const)('compares every visible part of a shortened %s request at a new width', async agent => {
  const edits: [string, string][] = [['inspect', 'rewrite'], ['report.txt', 'log.txt'], ['Always allow', 'Always deny']];
  if (agent === 'muse') edits.push(['1/2', '2/2'], ['file"]', 'data"]']);
  else edits.push(['Check the report?', 'Send the report?'], ['edit pattern', 'edit request']);
  for (const edit of edits) {
    const { draw, notices, age } = resizedApproval(agent);
    await draw(5000, 80);
    await draw(10000, 83, edit);
    expect(notices()).toEqual(['first', 'first']);
    expect(age()).toBe(0);
  }
});

it.each(['muse', 'grok'] as const)('does not use a %s preview to bridge input or a same-width change', async agent => {
  const { draw, child, notices } = resizedApproval(agent);
  await draw(5000, 80);
  await draw(10000, 80, ['3 ', '4 ']);
  await child.write('\r', { humanInput: true });
  await draw(15000, 83);
  expect(notices()).toEqual(['first', 'first', 'first']);
});

it('starts a new Grok wait after a disclosure key even when returning to the original width', async () => {
  const { draw, child, notices, age } = resizedApproval('grok');
  await draw(5000, 120);
  await draw(10000, 80);
  expect(notices()).toEqual(['first']);
  await child.write('\x06', { humanInput: true });
  await draw(15000, 120);
  expect(notices()).toEqual(['first', 'first']);
  expect(age()).toBe(0);
});

it('keeps a Grok permission when only the fold hint remains above the controls', async () => {
  const { f, child, frame, scan, age } = grokApproval(80);
  const draw = (command: string[], fold: boolean) =>
    frame(5, command, fold).filter(row => !row.includes('Compare the saved files'));
  await scan(5000, draw([], true));
  expect(f.inbox()[0]?.notice?.kind).toBe('permission');
  await resizeBeforeScan(f, child, 11000, 83, 24);
  await scan(11000, draw(['inspect source'], false));
  expect(f.history().map(m => m.notice?.phase)).toEqual(['first']);
  expect(age()).toBe(6000);
});

it('keeps a clipped Grok command waiting until a visible ending contradicts it', async () => {
  const { f, child, scan, age } = grokApproval(80);
  const show = async (time: number, cols: number, command: string) => {
    await resizeBeforeScan(f, child, time, cols, 24);
    await scan(time, [command, '  │  e edit pattern', '  │', '  │  1 (•) Allow once', '  │  2 (○) Deny', '  │',
      '  1/2:select  │  e:edit pattern  │  Ctrl+f:expand']);
  };
  await show(5000, 80, '  │  : result.txt');
  await show(10000, 83, '  │  : --out result.txt');
  await show(15000, 120, '  │  │ inspect src --out result.txt');
  expect(age()).toBe(10000);
  await show(20000, 85, '  │  : --out other.txt');
  expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first']);
  expect(age()).toBe(0);
});

it.each(['', '  │'])('keeps the activity above a separated Grok title out of the approval with edge %j', async edge => {
  const { f, scan, age } = grokApproval();
  const draw = (tick: number, command = 'inspect sample', label = 'Remember this choice') => [
    '  ⠋ Checking files ' + tick + 's  6m' + tick + 's ↓80k', '',
    '  │  >  Check the generated files', '  │  │ ' + command, '  │  … Ctrl+F to expand',
    '  │  Approval required', '  │  2 (•) Yes, proceed', '  │  3 (○) No, reject', '  │    (○) ' + label,
    edge, '  2/3:select  │  Tab:next option  │  Ctrl+f:expand  │  Ctrl+c:cancel [unified]',
  ];
  await scan(5000, draw(13));
  await scan(10000, draw(18));
  expect(age()).toBe(5000);
  await scan(10100, draw(18, 'inspect samples'));
  await scan(10200, draw(18, 'inspect samples', 'Remember this folder'));
  expect(f.history().map(m => m.notice?.episode)).toEqual([1, 2, 3]);
});

it.each(['  │', ''])('keeps a clipped Grok box with edge %j waiting through ten activity scans', async edge => {
  const { f, child, scan, age } = grokApproval(112);
  const frame = (time: number, target = 'summary') => [
    '   ♦ Running checks… ' + time + 's', '  │  : --report ' + target, '  │  e edit pattern', '  │',
    '  │  1 (○) Always allow', '  │  2 (•) Yes, proceed', '  │  3 (○) Cancel', edge,
    '  Waiting ' + time + 's', '  2/3:select  │  e:edit pattern  │  Ctrl+f:expand',
  ];
  for (let i = 1; i <= 10; i++) {
    if (i === 1 || i === 6) await child.resize(112, i === 1 ? 40 : 25);
    await scan(i * 5000, frame(i * 5));
  }
  expect(f.history().map(m => [m.notice?.kind, m.notice?.phase])).toEqual([['permission', 'first']]);
  expect(age()).toBe(45000);
  await resizeBeforeScan(f, child, 55000, 100, 25);
  await scan(55000, frame(55, 'detail'));
  expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first']);
  expect(age()).toBe(0);
});

const grokSizes = [[83, 25], [83, 24], [83, 25], [200, 50], [105, 25], [83, 26], [83, 25]] as const;

function grokFolder(cols: number, height: number, step: number) {
  const command = '  │  │ Remove-Item -LiteralPath', path = 'D:/example/garden/no-such-folder -Recurse -Force';
  return ['   ♦ Remove the sample folder… ' + step + '.0s           7.5s ↓21.6k [↓][stop]', '',
    ...(height === 24 ? [] : ['  │']), '  │  >  Remove the sample folder',
    ...(cols === 83 ? [command + '·', '  │  : ' + path] : [command + ' ' + path]),
    '  │  ←/→ widen/narrow scope · e edit pattern', ...(height > 25 || cols > 83 ? ['  │'] : []),
    '  │  Auto-review blocked this action.  Ctrl+F to view explanation',
    '  │  1 (○) Always allow: Remove-Item -LiteralPath', '  │  3 (•) Yes, proceed',
    '  │  4 (○) No, reject (type to add feedback)', '  │  5 (○) Never allow: Remove-Item -LiteralPath',
    "  │    (○) Yes, and don't ask again for anything (always-approve mode)", '',
    '  1/5:select  │  Tab:next option  │  ←/→:scope  │  e:edit pattern' +
      (cols > 83 ? '  │  Ctrl+f:expand' : '') + '       [unified]'];
}

it('ignores separators inside the Grok drawing but keeps a literal middle dot', async () => {
  const { draw, notices } = approvalScans('grok', 83);
  const rows = grokFolder(83, 25, 0);
  expect(await draw(83, 25, rows)).toBe(0);
  rows.splice(5, 0, '  │', '');
  rows.splice(-4, 0, '', '  │');
  rows.splice(-1, 0, '  │');
  expect(await draw(83, 25, rows)).toBe(2000);
  const changed = rows.map(row => row.replace('folder -Recurse', 'folder·-Recurse'));
  expect(await draw(83, 25, changed)).toBe(0);
  expect(notices()).toEqual(['first', 'first']);
});

it('keeps the Grok folder approval through a wider snapshot, empty repaints and changing bars', async () => {
  const { draw, notices } = approvalScans('grok', 83);
  const ages = [];
  for (const [step, [cols, height]] of grokSizes.entries()) {
    ages.push(await draw(cols, height, grokFolder(cols, height, step)));
  }
  expect(ages).toEqual([0, 2000, 4000, 6000, 8000, 10000, 12000]);
  expect(notices()).toEqual(['first']);
});

it.each(['garden', 'widen/narrow', 'Yes, proceed', 'always-approve'])(
  'starts a new Grok wait when %s changes in any drawing', async part => {
    const { draw, notices } = approvalScans('grok', 83);
    for (const [step, [cols, height]] of grokSizes.entries()) {
      const rows = grokFolder(cols, height, step).map(line => line.replace(part, part + step));
      expect(await draw(cols, height, rows)).toBe(0);
      expect(await draw(cols, height, rows)).toBe(2000);
    }
    expect(notices()).toEqual(grokSizes.map(() => 'first'));
  });

it('uses a painted space only where a Grok colon continues the command', async () => {
  const { draw, notices } = approvalScans('grok', 83);
  expect(await draw(83, 25, grokFolder(83, 25, 0))).toBe(0);
  const wide = grokFolder(105, 25, 1);
  expect(await draw(105, 25, wide)).toBe(2000);
  const literal = wide.map(row => row.replace('Path D:', 'Path·D:'));
  expect(await draw(105, 25, literal)).toBe(0);
  expect(await draw(83, 25, grokFolder(83, 25, 2))).toBe(0);
  expect(await draw(105, 25, wide.map(row => row.replace('-Force', '-Force·')))).toBe(0);
  expect(notices()).toEqual(['first', 'first', 'first', 'first']);
});

it('counts one first notice while a Grok activity row ticks and another when the command changes', async () => {
  const f = fixture(), child = renderedChild(f, 'grok', 120);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  cleanups.push(() => { void child['renderer'].dispose(); });
  const frame = (marker: string, timer: string, tokens: string, command: string) => [
    `   ${marker} Run sample checks… ${timer}          ${timer} ↓${tokens} [↓][stop]`,
    '  │',
    '  │  Auto-review cannot approve this action on its own',
    '  │  │ ' + command,
    '  │',
    '  │  1 (○) Always allow this folder',
    '  │  2 (•) Yes, proceed',
    '  │  3 (○) No, reject',
    '  │',
    '  2/3:select  │  Tab:next option  │  Ctrl+f:expand  │  Ctrl+c:cancel [unified]',
  ];
  const scan = async (time: number, rows: string[]) => {
    f.time(time);
    await child['renderer'].write('\x1b[2J\x1b[H' + rows.join('\r\n'));
    await f.daemon['scanForPromptStalls']();
  };
  const notices = () => f.history().map(message => [message.notice?.episode, message.notice?.phase]);
  await scan(5000, frame('♦', '2h17m', '175k', 'inspect sample'));
  await scan(10000, frame('♦', '2h18m', '175k', 'inspect sample'));
  await scan(15000, frame('|', '1m29s', '175k', 'inspect sample'));
  await scan(20000, frame('-', '1m34s', '176k', 'inspect sample'));
  expect(notices()).toEqual([[1, 'first']]);
  expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(15000);
  await scan(25000, frame('-', '1m34s', '176k', 'remove sample'));
  expect(notices()).toEqual([[1, 'first'], [2, 'first']]);
  expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(0);
});

it('sends one first notice for a blank-edged Grok box through several timer scans', async () => {
  const { f, scan, age } = grokApproval();
  const frame = (seconds: number, command = 'Set-Content sample.txt', choice = 'Yes, remember this choice') => [
    `   ♦ Checking sample files… ${seconds}s          4m${seconds}s ↓82k [↓][stop]`, '',
    '  │  >  Check the generated files', '  │  │ ' + command, '  │  … Ctrl+F to expand',
    '  │  Approval is required for this action.', '  │  2 (•) Yes, proceed', '  │  3 (○) No, reject',
    '  │    (○) ' + choice, '',
    '  2/3:select  │  Tab:next option  │  Ctrl+f:expand  │  Ctrl+c:cancel [unified]',
  ];
  const notices = () => f.history().map(message => [message.notice?.episode, message.notice?.phase]);
  const ages = [];
  for (const elapsed of [0, 5, 10, 15]) {
    await scan(5000 + elapsed * 1000, frame(13 + elapsed));
    ages.push(age());
  }
  expect(notices()).toEqual([[1, 'first']]);
  expect(ages).toEqual([0, 5000, 10000, 15000]);
  await scan(25000, frame(33, 'Remove-Item sample.txt'));
  expect(notices()).toEqual([[1, 'first'], [2, 'first']]);
  await scan(30000, frame(38, 'Remove-Item sample.txt', 'Always allow this command'));
  expect(notices()).toEqual([[1, 'first'], [2, 'first'], [3, 'first']]);
});

it.each([80, 100, 120])('sends a new first notice when a wrapped Grok destination changes on row zero at %i columns', async cols => {
  const { f, child, scan, age } = grokApproval(cols);
  const draw = async (time: number, file: string) => {
    await scan(time, [
      '   ♦ Checking sample files… 13s          4m13s ↓82k [↓][stop]', '',
      '  │  >  Check the generated files',
      "  │  │ Copy-Item -LiteralPath 'D:\\build\\artifacts\\release\\assets\\manifest.json'" +
        ` -Destination 'D:\\services\\deployment\\config\\overrides\\${file}' -Force`,
      ...Array.from({ length: 16 }, (_, i) => `  │  │ Get-FileHash .\\checks\\sample-${i + 1}.txt`),
      '  │  … Ctrl+F to expand', '  │  Approval is required for this action.',
      '  │  2 (•) Yes, proceed', '  │  3 (○) No, reject', '  │    (○) Yes, remember this choice', '',
      '  2/3:select  │  Tab:next option  │  Ctrl+f:expand  │  Ctrl+c:cancel [unified]',
    ]);
    const rows = child['renderer'].promptRows();
    expect(rows[0]?.wrapped).toBe(true);
    expect(rows[0]?.text).toContain(file);
    return rows;
  };
  const before = await draw(5000, 'alpha.json');
  expect(f.history()).toHaveLength(1);
  const after = await draw(10000, 'bravo.json');
  expect(after[0]?.text).toBe(before[0]!.text.replace('alpha.json', 'bravo.json'));
  expect(after.slice(1)).toEqual(before.slice(1));
  expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[1, 'first'], [2, 'first']]);
  expect(age()).toBe(0);
});

it('keeps one Grok permission episode as its action timer ticks on successive scans', async () => {
  const { f, frame, scan, age } = grokApproval();
  // The command's first-row bars remain on screen when the headline scrolls away.
  const commands = Array.from({ length: 10 }, (_, i) => 'inspect file-' + i);
  for (const seconds of [5, 10, 15, 20]) {
    const rows = frame(seconds, commands);
    await scan(seconds * 1000, [rows[0]!, ...rows.slice(3)]);
  }
  expect(f.history().map(m => [m.notice?.kind, m.notice?.phase])).toEqual([['permission', 'first']]);
  expect(age()).toBe(15000);
  f.daemon['notices'].configure(1);
  f.time(65000); f.tick();
  const episode = f.history()[0]!.notice!.episode;
  expect(f.history().map(m => [m.notice?.episode, m.notice?.phase])).toEqual([[episode, 'first'], [episode, 'reminder']]);
  await scan(66000, []);
  await scan(67500, []);
  expect(f.inbox()).toEqual([]);
  expect(f.history().at(-1)).toMatchObject({ state: 'withdrawn', withdrawalReason: 'pause-ended' });
});

it('opens a new Grok permission episode when a written space before a hard line break is removed', async () => {
  const { f, frame, scan, age } = grokApproval();
  await scan(5000, frame(5, ['echo "foo ', 'bar"']));
  await scan(10000, frame(5, ['echo "foo', 'bar"']));
  expect(f.history()).toMatchObject([
    { state: 'withdrawn', notice: { kind: 'permission', phase: 'first', episode: 1 } },
    { state: 'waiting', notice: { kind: 'permission', phase: 'first', episode: 2 } },
  ]);
  expect(age()).toBe(0);
});

it('separates changed Grok command contents across disclosure and resize', async () => {
  const { f, child, frame, scan, age } = grokApproval();
  const preview = ['compare left.txt'], full = [...preview, 'compare right.txt'];
  await scan(5000, frame(5, preview, true));
  await child.write('\x06', { humanInput: true });
  await scan(9000, []);
  await child.resize(45, 25);
  await scan(9200, frame(9, full));
  await scan(10000, frame(10, full));
  await child.writeBinary(Buffer.from([6]));
  await scan(15000, frame(15, preview, true));
  expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first', 'first']);
  expect(age()).toBe(0);
});

it('distinguishes navigating a Grok approval from replacement and answering', async () => {
  const { f, child, frame, scan, age } = grokApproval();
  const menu = frame(5, ['inspect sample.txt']);
  await scan(5000, menu);
  await child.write('\x1b[B', { humanInput: true });
  const moved = menu.map(row => row.replace('2 (•)', '2 (○)').replace('3 (○)', '3 (•)'));
  await scan(10000, moved);
  expect(age()).toBe(5000);
  const next = moved.map(row => row.replace('Compare the saved files', 'Compare the selected folders'));
  await scan(15000, next);
  const fewerPermissions = next.map(row => row.replace('Always allow', 'Allow this folder'));
  await scan(20000, fewerPermissions);
  await child.write('\r', { humanInput: true });
  await scan(21000, ['Finished']);
  await scan(22000, fewerPermissions);
  expect(f.history().map(m => [m.notice?.phase, m.notice?.episode])).toEqual([
    ['first', 1], ['first', 2], ['first', 3], ['first', 4],
  ]);
  expect(age()).toBe(0);
});

it.each([
  ['no input', ['inspect file', 'remove secrets']],
  ['no input', ['inspect file']],
  ['Ctrl+F', ['inspect file', 'remove secrets']],
  ['Ctrl+F', ['inspect another file', 'remove secrets']],
  ['Ctrl+F on the previous scan', ['inspect file', 'remove secrets']],
  ['resize', ['inspect other', 'remove secrets']],
  ['Ctrl+F and resize', ['inspect file', 'remove secrets']],
] as const)('opens a new report for the exposed Grok decision after %s with %j', async (change, command) => {
  const { f, child, frame, scan, age } = grokApproval();
  const folded = frame(5, ['inspect file'], true);
  await scan(5000, folded);
  const first = f.inbox()[0]!;
  if (change.startsWith('Ctrl+F')) await child.write('\x06', { humanInput: true });
  if (change === 'Ctrl+F on the previous scan') await scan(7000, folded);
  if (change.endsWith('resize')) await resizeBeforeScan(f, child, 10000, 90, 25);
  await scan(10000, frame(10, [...command]));
  const history = f.history();
  expect(history.map(m => [m.notice?.phase, m.state])).toEqual([['first', 'withdrawn'], ['first', 'waiting']]);
  expect(f.inbox()).toHaveLength(1);
  expect(f.inbox()[0]!.notice!.episode).not.toBe(first.notice!.episode);
  expect(age()).toBe(0);
});

it('reports the visible command on each fold and reveal without input', async () => {
  const { f, frame, scan, age } = grokApproval();
  const full = ['inspect file', 'compare results'];
  await scan(5000, frame(5, full));
  await scan(10000, frame(10, full.slice(0, 1), true));
  await scan(15000, frame(15, full));
  expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first', 'first']);
  expect(age()).toBe(0);
});

it('opens distinct Grok episodes for a different command behind the same preview', async () => {
  const { f, child, frame, scan, age } = grokApproval();
  const first = ['inspect 15s', 'compare first.txt'];
  await scan(5000, frame(5, first));
  await child.write('\x06');
  await scan(10000, frame(10, first.slice(0, 1), true));
  await child.write('\x06');
  await scan(15000, frame(15, [first[0]!, 'compare second.txt']));
  expect(f.history().map(m => [m.notice?.phase, m.state])).toEqual([['first', 'withdrawn'], ['first', 'withdrawn'], ['first', 'waiting']]);
  expect(age()).toBe(0);
  await child.write('\r');
  await scan(16000, frame(16, [first[0]!, 'compare second.txt']));
  expect(f.history()).toHaveLength(4);
});

it('keeps timer-like command operands, alternative choices and mixed input significant', async () => {
  const { f, child, frame, scan } = grokApproval();
  await scan(5000, frame(5, ['inspect --wait 15s']));
  await scan(10000, frame(10, ['inspect --wait 20s']));
  const changed = frame(15, ['inspect --wait 20s']).map(line => line.replace('Always allow', 'Allow this project'));
  await scan(15000, changed);
  await child.writeBinary(Buffer.from([6, 13]));
  await scan(20000, changed);
  expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first', 'first', 'first']);
});

it('opens a new episode when a labelled Grok disclosure reveals the whole command', async () => {
  const { f, child, frame, scan } = grokApproval();
  const folded = frame(5, [], true).map(line => line.replace('… +1 lines  Ctrl+F to expand', 'Ctrl+F to view command'));
  await scan(5000, folded);
  await child.write('\x06');
  await scan(9000, frame(9, ['inspect private-file']));
  expect(f.history().map(m => [m.notice?.kind, m.notice?.phase])).toEqual([['permission', 'first'], ['permission', 'first']]);
});

it('keeps the Hermes approval while only the seconds in its navigation hint change', async () => {
  const f = fixture(), child = renderedChild(f, 'hermes', 105);
  const capture = readFileSync(new URL('../fixtures/hermes/approval.ansi', import.meta.url), 'utf8');
  try {
    await child.resize(105, 37);
    for (const seconds of [268, 273, 278]) {
      f.time((seconds - 263) * 1000);
      await child['renderer'].write('\x1b[2J\x1b[H' + capture.replace('(268s)', '(' + seconds + 's)'));
      f.daemon['updatePromptState'](child, child.answerablePrompt(child.getScreen()));
    }
    expect(f.history().map(m => [m.notice?.kind, m.notice?.phase])).toEqual([['permission', 'first']]);
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(10000);
  } finally { await child['renderer'].dispose(); }
});

it('ignores a changing status below the closing bar of the recorded Grok action box', async () => {
  const f = fixture(), child = renderedChild(f, 'grok', 196);
  const capture = readFileSync(new URL('../fixtures/reasoning/grok-permission-edit-pattern.ansi', import.meta.url), 'utf8');
  try {
    await child.resize(196, 99);
    await child['renderer'].write(capture);
    for (const seconds of [5, 10, 15]) {
      f.time(seconds * 1000);
      await child['renderer'].write('\x1b[97;1H\x1b[2K  Waiting ' + seconds + 's');
      f.daemon['updatePromptState'](child, child.answerablePrompt(child.getScreen()));
    }
    expect(f.history().map(m => [m.notice?.kind, m.notice?.phase])).toEqual([['permission', 'first']]);
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(10000);
  } finally { await child['renderer'].dispose(); }
});

it.each(['opencode', 'mimo'])('keeps the %s approval when activity above the dialog repaints', agent => {
  const f = fixture(), child = f.child();
  const frame = readFileSync(new URL('../fixtures/dialogs/opencode-permission-dialog.txt', import.meta.url), 'utf8');
  for (const seconds of [5, 10, 15]) {
    f.time(seconds * 1000);
    child.show(frame.replace('2.3s', seconds + 's').replace('⠙', seconds === 10 ? '⠹' : '⠙'), agent);
  }
  expect(f.history().map(m => [m.notice?.kind, m.notice?.phase])).toEqual([['permission', 'first']]);
  expect(child.age()).toBe(10000);
});

it.each([
  { cols: 29, before: '$ echo aaaaaaaaaaa', after: 'rm file.txt', join: ' ', reverse: false },
  { cols: 40, before: '$ echo ' + 'a'.repeat(21), after: 'second command', join: ' ', reverse: false },
  { cols: 34, before: '$ cat "/project/release-', after: 'notes.txt"', join: '', reverse: false },
  { cols: 29, before: '$ echo aaaaaaaaaaa', after: 'rm file.txt', join: ' ', reverse: true },
  { cols: 34, before: '$ cat "/project/release-', after: 'notes.txt"', join: '', reverse: true },
])('separates an OpenCode command break on resize at $cols columns (join "$join", reverse $reverse)', ({
  cols, before, after, join, reverse,
}) => {
  const f = fixture(), child = f.child();
  const frame = (width: number, rows: string[]) => {
    Object.assign(child.session, { cols: width });
    child.show(['  ┃  △ Permission required', ...rows.map(row => '  ┃  ' + row),
      '  ┃   Allow once   Reject'].join('\n'), 'opencode');
  };
  const separate = [before, after], together = [before + join + after];
  frame(reverse ? 60 : cols, reverse ? together : separate);
  f.time(10000); child.session.reportResizeRevision++;
  frame(reverse ? cols : 60, reverse ? separate : together);
  expect(f.history()).toMatchObject([
    { state: 'withdrawn', withdrawalReason: 'episode-replaced', notice: { phase: 'first', episode: 1 } },
    { state: 'waiting', notice: { phase: 'first', episode: 2 } },
  ]);
  expect(child.age()).toBe(0);
});

it.each([true, false])('compares the recorded OpenCode command break across a resize (soft %s)', async soft => {
  const f = fixture(), child = renderedChild(f, 'opencode', 34);
  const renderer = child['renderer'];
  const first = '  ┃  $ cat "/project/' + 'a'.repeat(13);
  const rest = 'notes.txt"';
  const draw = async (command: string) => {
    await renderer.write('\x1b[2J\x1b[H' +
      ['  ┃  △ Permission required', command, '  ┃   Allow once   Reject'].join('\r\n'));
    const prompt = child.answerablePrompt(child.getScreen())!;
    f.daemon['updatePromptState'](child, prompt);
    return prompt.options;
  };
  try {
    const narrow = await draw(first + (soft ? '' : '\r\n') + rest);
    expect(renderer.promptRows()[2]?.wrapped).toBe(soft);
    f.time(10000); await child.resize(60, 24);
    const wide = await draw(first + rest);
    expect(matchingButtonReflow(narrow, 34, wide, 60)).toBe(soft);
    expect(f.history().map(m => m.notice?.episode)).toEqual(soft ? [1] : [1, 2]);
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(soft ? 5000 : 0);
    f.time(15000); await draw(first + 'other.txt"');
    expect(f.history().at(-1)?.notice?.episode).toBe(soft ? 2 : 3);
  } finally { await renderer.dispose(); }
});

it('recognises a repainted OpenCode gutter on a row previously used as a soft wrap', () => {
  const rows = ['  ┃  △ Permission required', '  ┃  $ inspect', '  ┃  another operand', '  ┃   Allow once   Reject'];
  const identity = (wrapped: boolean) => {
    const cells = rows.map((text, i) => ({ text, wrapped: wrapped && i === 2 }));
    const prompt = detectPrompt(rows.join('\n'), 'opencode', undefined, undefined, true, () => cells)!;
    return decisionForReport(prompt.options);
  };
  expect(identity(true)).toBe(identity(false));
});

it('retains a custom rule after a budget fault during deferred mail and resize recognition', async () => {
  const f = fixture(), live = renderedChild(f, 'generic', 70);
  const rule = compileDialogs([{ name: 'Generated', title: '^Sample approval$', choices: '^Keep +Cancel$' }]).dialogs[0]!;
  const overBudget = vi.fn();
  try {
    await readingContext.run({ dialogs: () => [rule], agents: () => [], overBudget }, async () => {
      f.box.configure(false, () => true, new Set());
      await live['renderer'].write('Sample approval\r\nKeep   Cancel');
      f.daemon['updatePromptState'](live, live.answerablePrompt(live.getScreen()));
      expect(f.daemon['waitingReports'].has(live.id)).toBe(true);
      const fault = vi.spyOn(rule.choices, 'exec').mockImplementation(() => { throw new RegexBudgetError('generated', 1); });
      f.box.configure(true, () => true, new Set()); f.daemon['notices'].configure(15);
      live.answerablePrompt(live.getScreen(false), Date.now(), undefined, false);
      fault.mockRestore();
      expect(rule.overBudgetAt).toBeNull();
      expect(overBudget).not.toHaveBeenCalled();
      expect(live.answerablePrompt(live.getScreen())?.question).toBe('Sample approval');
    });
  } finally { await live['renderer'].dispose(); }
});

it('publishes the final stall clear after the exit flag is set', () => {
  const f = fixture(), c = f.child();
  c.stall({ reason: 'server-lost', description: 'Generated stall', since: new Date(5000).toISOString() });
  Object.assign(c.session, { exited: true });
  c.stall();
  expect(f.events).toEqual(['session-stalled', 'session-stall-clear']);
  expect(f.viewer).toEqual(f.events);
  expect(f.audit.filter(row => Array.isArray(row) && row[1] === 'session-stall-clear')).toHaveLength(1);
});

it.each([
  ['OpenCode target before a separate sidebar', 'opencode', (file: string) => [
    '  ┃  △ Permission required'.padEnd(42) + 'Target'.padEnd(19) + '│ Activity',
    '  ┃  $ inspect'.padEnd(42) + ('"' + file + '"').padEnd(19) + '│ Idle',
    '  ┃   Allow once   Reject'.padEnd(61) + '│']],
  ['target above letter choices', 'generic', (file: string) => ['Target ' + file, 'Apply change?', '[Y] Yes', '[N] No']],
  ['description below pointer choices', 'generic', (file: string) =>
    ['Apply change?', '❯ Accept', '  Decline', 'Affected file ' + file, 'Press enter to confirm']],
] as const)('restarts the age for a changed %s', (_layout, agent, frame) => {
  const f = fixture(), c = f.child();
  c.show(frame('first.txt').join('\n'), agent);
  f.time(8500);
  c.show(frame('next.txt').join('\n'), agent);
  expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first']);
  expect(c.age()).toBe(0);
});

it('preserves one versus two written spaces at a real Grok command wrap', async () => {
  const f = fixture(), live = renderedChild(f, 'grok', 34);
  const renderer = live['renderer'];
  try {
    const identities: (string | undefined)[] = [];
    for (const count of [1, 2]) {
      if (count === 2) { f.time(8500); await live.resize(35, 24); }
      const prefix = '  │  │ inspect "';
      await renderer.write('\x1b[2J\x1b[H' + ['  │', '  │  > Allow?',
        '\x1b[48;2;64;64;64m' + prefix + 'x'.repeat(33 - prefix.length) + ' '.repeat(count) + 'z"\x1b[0m',
        '  │  a Apply', '  │', '  │  1 (●) Once', '  │  2 (○) Deny', '  │', '  1/2:select  │  a:Apply'].join('\r\n'));
      expect(renderer.styledLines().lines.find(row => row.wrapPadding)?.wrapPadding).toBe(count);
      f.daemon['updatePromptState'](live, live.answerablePrompt(live.getScreen()));
      identities.push(f.daemon['waitingReports'].get(live.id)?.decision?.exact);
    }
    expect(identities[0]).toBeDefined();
    expect(identities[1]).not.toBe(identities[0]);
    expect(f.history().map(m => [m.notice?.kind, m.notice?.phase])).toEqual([['permission', 'first'], ['permission', 'first']]);
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(0);
  } finally { await renderer.dispose(); }
});

it('uses a neutral Grok notice when the command boundary scrolls out of view', () => {
  const f = fixture(), c = f.child();
  const radios = ['  │  1 (●) Allow', '  │  2 (○) Deny'];
  const command = ['  │  $ inspect sample', '  │', ...radios];
  c.show(['  │', ...command].join('\n'), 'grok');
  c.show(command.join('\n'), 'grok');
  c.show(radios.join('\n'), 'grok');
  expect(f.history().map(m => m.notice?.kind)).toEqual(['permission', 'prompt', 'prompt']);
});

it('keeps cropped Grok prose out of the filtered screen and waiting headline', async () => {
  const prose = '$HOME contains the configuration for this profile.';
  const f = fixture(), child = renderedChild(f, 'grok', 100);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  try {
    await child['renderer'].write(['  │  ' + prose, '  │', '  │  1 (●) Compact', '  │  2 (○) Detailed'].join('\r\n'));
    await f.daemon['scanForPromptStalls']();
    const lines = child['renderer'].styledLines().lines;
    expect(lines.some(line => line.text.includes(prose))).toBe(true);
    const screen = hideReasoning(lines, signatureFor('grok')!)!.lines.join('\n');
    expect(screen).not.toContain(prose);
    expect(screen).toContain('Compact');
    const question = f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.question;
    expect(question).toContain('Compact');
    expect(question).not.toContain(prose);
    expect(f.inbox().map(m => [m.notice?.kind, m.notice?.phase])).toEqual([['prompt', 'first']]);
  } finally { await child['renderer'].dispose(); }
});

it('uses the original characters at a verified soft wrap and declines a padding count alone', () => {
  const first = 'Target: alpha', rest = 'beta', choices = ['Apply change?', '[Y] Yes', '[N] No'];
  const read = (rows: string[], wrapped = false, padding = 0) => {
    const styles = rows.map((text, row) => ({ text: text.trimEnd(), spans: [], confirmedWrap: row === 1 && wrapped,
      wrapPadding: row === 0 ? padding : 0 }));
    const prompt = detectPrompt(rows.join('\n'), 'generic', undefined, styles)!;
    return visibleDecision(prompt.options);
  };
  const wide = read([first + '  ' + rest, ...choices])!;
  const soft = read([first + '  ', rest, ...choices], true, 2)!;
  expect(soft.exact).not.toBe(wide.exact);
  expect(decisionAtNewWidth(soft, wide)).toBeDefined();
  expect(read([first, rest, ...choices], true, 2)).toBeUndefined();
  expect(decisionAtNewWidth(read([first + ' \u00a0', rest, ...choices], true, 2)!, wide)).toBeUndefined();
  expect(decisionAtNewWidth(read([first + '  ', rest, ...choices])!, wide)).toBeUndefined();
  expect(decisionAtNewWidth(read([first + '  ' + rest + '   ', ...choices])!, wide)).toBeUndefined();
});

it('keeps the last scanned decision age when admission retires its report', () => {
  const f = fixture(), c = f.child();
  const show = (name: string) => c.show(['  ┃  △ Permission required', '  ┃  $ inspect ' + name,
    '  ┃   Allow once   Reject'].join('\n'), 'opencode');
  show('first.txt'); f.time(55000); show('second.txt');
  expect(c.age()).toBe(0);
  f.time(115000); c.session.reportInputRevision++;
  c.session.getScreen = () => '';
  f.daemon['notices'].configure(1);
  expect(f.daemon['waitingReports'].has(c.session.id)).toBe(false);
  expect(c.age()).toBe(60000);
  c.clear(); expect(c.age()).toBe(60000);
});

it('publishes parent loss with the detector age last observed by the scanner', () => {
  const f = fixture(), c = f.child();
  const feed = f.daemon['sessionFeed'];
  feed.add(c.session.summary() as ReturnType<Session['summary']>);
  f.box.configure(false, () => true, new Set(), 1);
  f.time(5003); f.box.touchClaim(f.parent.claimId);
  f.time(45000); c.prompt(); f.time(64000); c.prompt();
  const ages: (number | undefined)[] = [];
  const off = f.daemon.subscribeDashboardFeed(frame => {
    if (frame.type === 'session-updated' && frame.changed.includes('parent')) ages.push(frame.session.waitingOnPrompt?.detectorMs);
  });
  const read = c.session.answerablePrompt;
  c.session.answerablePrompt = screen => { const prompt = read(screen); f.time(65010); return prompt; };
  f.time(65000); f.box.configure(true, () => true, new Set(), 1); f.daemon['notices'].configure();
  off(); expect(c.session.parent).toBeUndefined();
  expect(ages).toEqual([19000]);
  c.clear(); f.time(70000); c.clear(); expect(f.events).toEqual([]);
});

it('checks the selected parent again when an expiry sweep finishes at publication', async () => {
  const f = fixture();
  f.box.configure(true, () => true, new Set(), 1);
  const earlier = f.box.claim('earlier-' + randomUUID().slice(0, 8));
  f.time(5010); f.box.touchClaim(f.parent.claimId);
  const c = f.child(f.parent.claimId, false), child = c.session as unknown as Session;
  c.session.getScreen = () => 'Generated decision? [y/n]';
  vi.spyOn(f.daemon['manager'], 'finishStart').mockResolvedValue(child);
  const record = f.daemon['audit'].record.bind(f.daemon['audit']);
  vi.spyOn(f.daemon['audit'], 'record').mockImplementation((...args) => {
    record(...args);
    if (args[1] === 'msg-lapse' && args[2] === earlier.claimId) f.time(65011);
  });
  const added: unknown[] = [];
  const off = f.daemon.subscribeDashboardFeed(frame => {
    if (frame.type === 'session-added') added.push([frame.session.parent, f.box.participant(f.parent.claimId)?.kind]);
  });
  try {
    const published = await f.daemon['programStarted'](child, { command: 'generated', cwd: child.cwd, parent: f.parent.claimId },
      {} as ServerResponse, 'generated start', { name: child.id, autoSuffixed: false }, undefined, () => {
        expect(f.box.inbox(f.parent.claimId, { markRead: false }).map(m => m.notice?.phase)).toEqual(['first']);
        f.time(65000);
      });
    expect(published).toBe(child);
    expect(added).toEqual([[undefined, undefined]]);
    expect(child.parent).toBeUndefined();
    expect(f.audit.filter(row => Array.isArray(row) && row[1] === 'parent-ended' && row[2] === child.id)).toHaveLength(1);
  } finally { off(); }
});

it.each([
  ['MiMo logged folder question', 'mimo', 70, (pass: number) => [
    '●  Generated folder ' + (pass ? 'two' : 'one'), '│  Check this folder.', '◆', '│  ● Continue', '│  ○ Leave', '└']],
  ['literal selection annotation', 'generic', 70, (pass: number) => [
    (pass ? '⟦SP:selected⟧ ' : '') + 'Generated target', 'Apply change?', '[Y] Yes', '[N] No']],
  ['ASCII and non-breaking space at a wrap', 'generic', 34, (pass: number) => [
    'Target: "' + 'x'.repeat(24) + (pass ? '\u00a0' : ' ') + 'z"', 'Apply change?', '[Y] Yes', '[N] No']],
  ['em and en spaces at a wrap', 'generic', 34, (pass: number) => [
    'Target: "' + 'x'.repeat(24) + (pass ? '\u2002' : '\u2003') + 'z"', 'Apply change?', '[Y] Yes', '[N] No']],
] as const)('starts a new report for changed terminal cells in %s', async (_case, agent, cols, frame) => {
  const f = fixture(), live = renderedChild(f, agent, cols);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  try {
    for (const pass of [0, 1]) {
      f.time(5000 + pass * 3500);
      await live['renderer'].write('\x1b[2J\x1b[H' + frame(pass).join('\r\n'));
      await f.daemon['scanForPromptStalls']();
    }
    expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first']);
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(0);
  } finally { await live['renderer'].dispose(); }
});

it('uses the raw cells captured with the scanned frame when output changes before recognition', async () => {
  const f = fixture(), live = renderedChild(f, 'generic', 34);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  const draw = (space: string) => live['renderer'].write('\x1b[2J\x1b[H' +
    ['Target: "' + 'x'.repeat(24) + space + 'z"', 'Apply change?', '[Y] Yes', '[N] No'].join('\r\n'));
  try {
    await draw('\u2002');
    const snapshot = live.snapshot.bind(live);
    vi.spyOn(live, 'snapshot').mockImplementationOnce(async (...args) => {
      const captured = await snapshot(...args);
      await draw('\u2003');
      return captured;
    });
    await f.daemon['scanForPromptStalls']();
    f.time(8500); await f.daemon['scanForPromptStalls']();
    expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first']);
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(0);
  } finally { await live['renderer'].dispose(); }
});

it.each([false, true])('keeps each subscriber badge unchanged on parent loss during grace %s', missing => {
  const f = fixture(), c = f.child();
  f.daemon['sessionFeed'].add(c.session.summary() as ReturnType<Session['summary']>);
  f.time(45000); c.prompt();
  f.time(64000); c.prompt();
  const parents: (string | undefined)[] = [];
  const watch = (states: (number | undefined)[]) => f.daemon.subscribeDashboardFeed(frame => {
    const row = frame.type === 'snapshot' ? frame.sessions[0] : frame.type === 'session-updated' ? frame.session : undefined;
    if (row) states.push(row.waitingOnPrompt?.detectorMs);
    if (frame.type === 'session-updated') parents.push(frame.session.parent);
  });
  const early: (number | undefined)[] = [], late: (number | undefined)[] = [];
  const offEarly = watch(early);
  f.time(65050);
  if (missing) c.clear();
  const offLate = watch(late);
  try {
    f.time(65051); f.daemon['endMailboxParticipant'](f.parent.claimId);
    expect(parents).toEqual([undefined, undefined]);
    expect(early).toEqual([19000, 19000]);
    const lateAge = missing ? 19000 : 20050;
    expect(late).toEqual([lateAge, lateAge]);
    expect(c.session.parent).toBeUndefined();
    expect(f.events).toEqual([]);
  } finally { offEarly(); offLate(); }
});

it('keeps the displayed question and its own age together when admission opens the next report', () => {
  const f = fixture(), c = f.child();
  f.daemon['notices'].configure(1);
  const list = () => {
    const row = f.daemon['listWithPrompts']()[0]?.waitingOnPrompt;
    return [row?.question, row?.waitingMs];
  };
  const first = 'Generated first? [y/n]', second = 'Generated second? [y/n]';
  c.show(first, 'generic'); f.time(64000); c.show(first, 'generic');
  expect(list()).toEqual([first, 59000]);
  f.time(65000); c.session.getScreen = () => second; f.tick();
  expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first']);
  expect(list()).toEqual([first, 60000]);
  f.time(66000); c.show(second, 'generic');
  expect(list()).toEqual([second, 1000]);
});

it('keeps a Grok price question neutral when the dollar sign occurs inside the question', () => {
  const f = fixture(), c = f.child();
  const radios = ['  │', '  │  1 (●) Basic', '  │  2 (○) Standard'];
  for (const text of ['Choose a budget?', 'Choose a budget under $25?', '$25 or less?', '$ inspect sample', '$sample = 1']) {
    c.show(['  │', '  │  ' + text, ...radios].join('\n'), 'grok');
  }
  expect(f.history().map(m => m.notice?.kind)).toEqual(['prompt', 'prompt', 'prompt', 'permission', 'permission']);
});

it('keeps the displayed question and its own age paired while the previous alert is retracted', () => {
  const f = fixture(), c = f.child();
  const first = 'Generated first? [y/n]', second = 'Generated second? [y/n]';
  c.show(first, 'generic'); f.time(35000); c.show(first, 'generic');
  const duringClear: unknown[] = [];
  vi.spyOn(f.daemon as unknown as { emitEvent(e: { type: string }): void }, 'emitEvent').mockImplementation(event => {
    if (event.type === 'prompt-clear') {
      const row = f.daemon['listWithPrompts']()[0]?.waitingOnPrompt;
      duringClear.push([row?.question, row?.waitingMs]);
    }
  });
  c.show(second, 'generic');
  expect(duringClear).toEqual([[first, 30000]]);
  expect(c.age()).toBe(0);
});

it.each(['after capture', 'queued press and release'])('counts accepted mouse input at the observed frame: %s', async timing => {
  const f = fixture(), child = renderedChild(f, 'generic', 70);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  const question = 'Continue with the generated item? [y/n]';
  const draw = (line: string) => child['renderer'].write('\x1b[2J\x1b[H' + line);
  const click = (button: number) => child.writeBinary(Buffer.from([27, 91, 77, button, 33, 33]), { terminalReport: true });
  try {
    await draw(question);
    if (timing === 'after capture') {
      const snapshot = child.snapshot.bind(child);
      vi.spyOn(child, 'snapshot').mockImplementationOnce(async (...args) => {
        const captured = await snapshot(...args);
        await click(32);
        return captured;
      });
      await f.daemon['scanForPromptStalls']();
    } else {
      await Promise.all([click(32), click(35), f.daemon['scanForPromptStalls']()]);
    }
    expect(child.reportInputRevision).toBe(timing === 'after capture' ? 1 : 2);
    expect(f.inbox().map(m => m.notice?.phase)).toEqual(['first']);
    await draw('Processing the generated item');
    f.time(10000);
    await draw(question);
    await f.daemon['scanForPromptStalls']();
    expect(f.history().map(m => m.notice?.phase)).toEqual(['first', 'first']);
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(0);
  } finally { await child['renderer'].dispose(); }
});

it.each(['$sample = 1', '$env:SAMPLE = 1', '$sample += 1', '$env:SAMPLE ??= 1'])(
  'keeps the command visible for a Grok assignment %s', async command => {
    const f = fixture(), child = renderedChild(f, 'grok', 75);
    Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
    try {
      const draw = (text: string) => child['renderer'].write('\x1b[2J\x1b[H' +
        ['  │', '  │  ' + text, '  │', '  │  1 (●) Allow once', '  │  2 (○) Cancel'].join('\r\n'));
      for (const text of [command, command.replace('1', '2')]) {
        await draw(text);
        await f.daemon['scanForPromptStalls']();
        expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.question).toContain(text);
        expect(hideReasoning(child['renderer'].styledLines().lines, signatureFor('grok')!)?.lines.join('\n')).toContain(text);
        f.time(8500);
      }
      expect(f.history().map(m => [m.notice?.kind, m.notice?.phase])).toEqual([['permission', 'first'], ['permission', 'first']]);
      expect(f.inbox().some(m => m.text.includes(command))).toBe(false);
    } finally { await child['renderer'].dispose(); }
});

it('preserves each waiting navigation target on watcher and label updates during a repaint', async () => {
  const f = fixture(), child = renderedChild(f, 'generic', 70);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  const scan = async (line: string) => {
    await child['renderer'].write('\x1b[2J\x1b[H' + line);
    await f.daemon['scanForPromptStalls']();
  };
  const watch = (ages: (number | undefined)[]) => f.daemon.subscribeDashboardFeed(frame => {
    const row = frame.type === 'snapshot' ? frame.sessions[0] : frame.type === 'session-updated' ? frame.session : undefined;
    if (row) ages.push(row.waitingOnPrompt?.detectorMs);
  });
  const off: (() => void)[] = [];
  try {
    f.daemon['sessionFeed'].add(child.summary());
    const question = 'Proceed with the generated item? [y/n]';
    await scan(question);
    f.time(24000); await scan(question);
    const early: (number | undefined)[] = [], late: (number | undefined)[] = [];
    off.push(watch(early));
    f.time(25040); off.push(watch(late));
    f.time(25050); await scan('');
    off.push(child.onData(() => {}));
    f.daemon['updateFeedSession'](child.id);
    child.label = 'new-label'; f.daemon['updateFeedSession'](child.id);
    expect(early).toEqual([19000, 19000, 19000]);
    expect(late).toEqual([20040, 20040, 20040]);
    expect(f.events).toEqual([]);
    f.time(25210); await scan(question);
    f.time(25300); await scan('');
    f.time(28000); await scan('');
    expect(early.at(-1)).toBeUndefined();
    expect(late.at(-1)).toBeUndefined();
  } finally { for (const unsubscribe of off) unsubscribe(); await child['renderer'].dispose(); }
});

it.each(['resize', 'restore', 'clear'])('installs the current grid after a scan overlaps a %s', async change => {
  const f = fixture(), child = renderedChild(f, 'generic', 70);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  const draw = (line: string) => child['renderer'].write('\x1b[2J\x1b[H' + line);
  const first = 'Continue with the generated item? [y/n]';
  const second = 'Continue with another item? [y/n]';
  try {
    await draw(first);
    await f.daemon['scanForPromptStalls']();
    const capture = child.snapshot.bind(child);
    vi.spyOn(child, 'snapshot').mockImplementationOnce(async (...args) => {
      const observed = await capture(...args);
      await child.resize(80, 12);
      if (change === 'restore') await child.resize(70, 24);
      await draw(change === 'clear' ? '' : second);
      return observed;
    });
    f.time(7000);
    await f.daemon['scanForPromptStalls']();
    expect(f.history().map(m => m.notice?.phase)).toEqual(['first']);
    f.time(8000);
    await f.daemon['scanForPromptStalls']();
    const held = f.daemon['waitingReports'].get(child.id);
    if (change === 'clear') {
      expect(held?.missing).toBe(true);
      f.time(9000);
      await f.daemon['scanForPromptStalls']();
    } else {
      expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.question).toContain('another item');
      expect(held?.resize).toBe(child.reportResizeRevision);
    }
    f.time(11000);
    await draw(first);
    await f.daemon['scanForPromptStalls']();
    expect(f.history().map(m => m.notice?.phase)).toEqual(change === 'clear' ? ['first', 'first'] : ['first', 'first', 'first']);
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.waitingMs).toBe(0);
  } finally { await child['renderer'].dispose(); }
});

it.each(['$settings[0] = 10', '$settings.Timeout = 10', '$settings.Timeout += 10', '$items.Clear()',
  "$settings['group'].Limits[0] ??= 10", '$settings | Sort-Object', '$count++', '$options', '$(Get-Date)',
  'Write-Output $settings', 'Test-Path -LiteralPath $configPath', '++$counter', '"Current value: $counter"',
  '$?', '$status = $?'])('retains a Grok operation in the permission box: %s', async command => {
  const f = fixture(), child = renderedChild(f, 'grok', 95);
  Object.defineProperty(f.daemon, 'schedules', { value: { read: () => [] } });
  try {
    await child['renderer'].write(['  │', '  │  ' + command, '  │', '  │  1 (●) Allow once', '  │  2 (○) Cancel'].join('\r\n'));
    await f.daemon['scanForPromptStalls']();
    expect(hideReasoning(child['renderer'].styledLines().lines, signatureFor('grok')!)?.lines.join('\n')).toContain(command);
    expect(f.daemon['listWithPrompts']()[0]?.waitingOnPrompt?.question).toContain(command);
    expect(f.inbox().map(m => [m.notice?.kind, m.notice?.phase])).toEqual([['permission', 'first']]);
    expect(f.inbox()[0]?.text).not.toContain(command);
  } finally { await child['renderer'].dispose(); }
});

it.each(['list', 'feed snapshot', 'notice', 'watcher update'])('settles claim expiry at the first %s read', firstRead => {
  const f = fixture(), a = f.child(), b = f.child();
  const ids = [a.session.id, b.session.id];
  f.box.configure(true, () => true, new Set(), 1);
  for (const child of [a, b]) f.daemon['sessionFeed'].add((child.session as unknown as Session).summary());
  const seen: (string | undefined)[][] = [];
  const off = f.daemon.subscribeDashboardFeed(frame => {
    if (frame.type === 'session-updated' && frame.changed.includes('parent')) {
      seen.push(f.daemon['listWithPrompts']().map(row => row.parent));
    }
  });
  try {
    f.time(65_000);
    expect(f.box.claimExpired(f.parent.claimId)).toBe(true);
    if (firstRead === 'list') {
      expect(f.daemon['listWithPrompts']().map(row => row.parent)).toEqual([undefined, undefined]);
    } else if (firstRead === 'feed snapshot') {
      let parents: (string | undefined)[] = [];
      f.daemon.subscribeDashboardFeed(frame => {
        if (frame.type === 'snapshot') parents = frame.sessions.map(row => row.parent);
      })();
      expect(parents).toEqual([undefined, undefined]);
    } else if (firstRead === 'notice') {
      a.prompt();
      expect(f.audit).toContainEqual(expect.arrayContaining(['parent-notice', a.session.id,
        expect.objectContaining({ reason: 'no-live-parent', recipient: null, parentRevision: 2 })]));
    } else {
      a.session.label = 'new-label';
      f.daemon['updateFeedSession'](a.session.id);
    }
    expect(f.box.participant(f.parent.claimId)).toBeUndefined();
    expect([a.session.parentRevision, b.session.parentRevision]).toEqual([2, 2]);
    expect(seen).toEqual([[undefined, undefined], [undefined, undefined]]);
    expect(f.audit.flatMap(entry => Array.isArray(entry) && entry[1] === 'parent-ended' ? [String(entry[2])] : []).sort()).toEqual(ids);
  } finally { off(); }
});

it('settles claims that expire during another retirement before returning the list', () => {
  const f = fixture();
  f.box.configure(true, () => true, new Set(), 1);
  f.child();
  f.time(5020);
  const later = f.box.claim('later-' + randomUUID().slice(0, 8));
  f.child(later.claimId);
  const audit = f.daemon['audit'].record.bind(f.daemon['audit']);
  vi.spyOn(f.daemon['audit'], 'record').mockImplementation((...args) => {
    audit(...args);
    if (args[1] === 'msg-lapse' && args[2] === f.parent.claimId) f.time(65021);
  });
  f.time(65001);
  expect(f.box.claimExpired(later.claimId)).toBe(false);
  expect(f.daemon['listWithPrompts']().map(row => row.parent)).toEqual([undefined, undefined]);
  expect(f.box.participant(later.claimId)).toBeUndefined();
});

it.each(['$25 or less?', '$budget remaining?'])('keeps an ordinary Grok price question neutral: %s', question => {
  const f = fixture(), child = f.child();
  child.show(['  │', '  │  ' + question, '  │', '  │  1 (●) Basic', '  │  2 (○) Standard'].join('\n'), 'grok');
  expect(f.inbox().map(m => m.notice?.kind)).toEqual(['prompt']);
});
