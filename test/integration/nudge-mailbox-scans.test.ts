import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Session } from '../../src/core/session.js';
import { Daemon } from '../../src/daemon/server.js';
import { NudgeScheduler } from '../../src/daemon/nudgeScheduler.js';
import { Mailbox } from '../../src/core/mailbox.js';
import { parseDaemonConfig } from '../../src/daemon/config.js';
import { api, eventually, makeTempHome, repoRoot, startTestDaemon } from './helpers.js';
import { line, peers } from './acceptance-nudges.js';
import { echoBeforeSubmit, mailFixture, mailReceiptClock, nudgeExitArgs, stopNudgeFixtures } from './nudge-fixture.js';

function replay(agent: 'claude' | 'codex' | 'generic', write: (data: string) => void) {
  let output: (frame: string) => void = () => {};
  const cols = agent === 'codex' ? 194 : 120, rows = agent === 'codex' ? 101 : 34;
  const pty = { pid: 0, cols, rows, process: 'fixture', handleFlowControl: false,
    onData(fn: typeof output) { output = fn; return { dispose() {} }; },
    onExit() { return { dispose() {} }; }, write, resize() {}, kill() {}, clear() {}, pause() {}, resume() {} };
  const session = new Session('recipient', { command: process.execPath, shell: false, agent, cols, rows },
    { platform: 'linux', spawn: () => pty, pidWaitMs: 0 });
  const paint = (name: string) => output('\x1b[2J\x1b[H' +
    readFileSync(join(repoRoot, 'test/fixtures/reasoning', name + '.ansi'), 'utf8'));
  return { session, paint, paintText: (text: string) => output('\x1b[2J\x1b[H' + text) };
}

it('leaves a template picker that replaces the composer during paste for the user', async () => {
  let selected = false;
  const f = replay('claude', data => {
    if (data === '\r') selected = true;
    else f.paintText('? Select a template: (Use arrow keys)\r\n> minimal\r\n  full');
  });
  const box = new Mailbox({ enabled: true, policy: () => true });
  box.register({ kind: 'session', id: f.session.id, name: 'recipient' });
  box.send(box.claim('sender').claimId, 'recipient', 'mail');
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { manager: { get: () => f.session }, mailbox: box, now: () => f.session.lastChangeAt() + 2000,
    audit: { record() {} }, nudges: { queue() {} }, options: {} });
  try {
    f.paint('claude-answered');
    await f.session.snapshot();
    await daemon['deliverNudge'](f.session.id);
    const screen = (await f.session.snapshot()).screen;
    const prompt = f.session.answerablePrompt(screen);
    expect(prompt?.options).toEqual(['minimal', 'full']);
    expect(selected).toBe(false);
  } finally { await f.session.kill(); }
});

it.each(['generic', 'unpainted', 'draft'] as const)('continues the scan past a %s recipient with a busy input queue', async kind => {
  const { session, paint } = replay(kind === 'generic' ? 'generic' : 'claude', () => {});
  const box = new Mailbox({ enabled: true, policy: () => true });
  box.register({ id: session.id, name: 'generic', kind: 'session' });
  box.send(box.claim('sender').claimId, 'generic', 'mail');
  const daemon = Object.create(Daemon.prototype) as Daemon;
  let release!: () => void;
  let visited = false;
  const scheduler = new NudgeScheduler({ now: Date.now, intervalMs: 1, perMinute: 20, deliver: async id => {
    if (id === session.id) return daemon['deliverNudge'](id);
    visited = true;
    return 'done';
  } });
  const held: string[] = [];
  Object.assign(daemon, { manager: { get: () => session }, mailbox: box, now: Date.now, nudges: scheduler,
    audit: { record(_actor: string, action: string, _id: string, meta: { reason: string }) {
      if (action === 'nudge-held') held.push(meta.reason);
    } } });
  Object.assign(session, { writeChain: new Promise<void>(resolve => { release = resolve; }) });
  try {
    if (kind === 'generic') paint('claude-answered');
    if (kind === 'draft') paint('claude-prompt-typed');
    await session.snapshot();
    if (kind === 'draft') expect(session.nudgeState(Date.now()).reason).toBe('draft');
    scheduler.queue(session.id);
    scheduler.queue('next-recipient');
    const scan = scheduler.tick();
    try { await expect.poll(() => visited, { timeout: 150, interval: 5 }).toBe(true); }
    finally { release(); await scan; }
    if (kind !== 'generic') expect(held).toEqual([kind]);
  } finally { release(); await session.kill(); }
});

it('protects a buffered person draft when a busy Codex turn ends', async () => {
  let buffer = '', submitted = '';
  const f = replay('codex', data => {
    if (data === '\r') submitted = buffer;
    else buffer += data;
  });
  try {
    f.paint('codex-working');
    await f.session.snapshot();
    await f.session.write('unfinished', { humanInput: true });
    f.paint('codex-answered');
    await f.session.snapshot();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(f.session.lastChangeAt() + 1650);
    try {
      const ready = f.session.nudgeState(Date.now(), undefined, true).ready;
      if (ready) await f.session.deliverMailNudge({ line: line('m1'), ids: ['m1'] }, Date.now);
      expect(ready).toBe(false);
      expect(submitted).toBe('');
    } finally { clock.mockRestore(); }
  } finally { await f.session.kill(); }
});

it('retains ownership of an exact untouched line across an empty input request', async () => {
  const advanceReceipt = mailReceiptClock();
  const f = await mailFixture('withhold');
  echoBeforeSubmit(f.session);
  const mail = await f.send();
  await f.unconfirmed(mail.id);
  const first = mail.line + '\r';
  await expect.poll(f.input).toBe(first);
  const empty = await api(f.td.port, f.td.token, '/sessions/' + f.session.id + '/input', { body: { data: '' } });
  expect(empty.status).toBe(200);
  writeFileSync(f.file + '.accept', '');
  advanceReceipt(31_000);
  await f.confirmed(mail.id);
  const recovered = first + '\x15' + first;
  await expect.poll(f.input).toBe(recovered);
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[mail.id]]);
  // Restore withholding before the second message can trigger a scan.
  unlinkSync(f.file + '.accept');
  expect(existsSync(f.file + '.accept')).toBe(false);
  const later = await f.send();
  await eventually(async () => {
    if (!f.audit('nudge-unconfirmed').some(entry => entry.meta.messageIds.includes(later.id))) await f.tick();
    return f.audit('nudge-unconfirmed').some(entry => entry.meta.messageIds.includes(later.id));
  }, 40_000, 100, 'second mail to remain unconfirmed after its Enter',
  () => ({ audits: f.audit('nudge').concat(f.audit('nudge-unconfirmed')),
    input: f.input(), pending: f.session.hasUnconfirmedMail,
    accepted: existsSync(f.file + '.accept'),
    states: f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false }).map(m => [m.id, m.state]) }));
  const second = later.line + '\r';
  await expect.poll(f.input).toBe(recovered + second);
  writeFileSync(f.file + '.accept', '');
  advanceReceipt(31_000);
  await f.confirmed(later.id);
  const states = f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false }).map(m => [m.id, m.state]);
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[mail.id], [later.id]]);
  await expect.poll(f.input).toBe(recovered + second + '\x15' + second);
  expect(states).toEqual([[mail.id, 'nudged'], [later.id, 'nudged']]);
}, 90_000);

it('names each ID marked by a confirmed nudge', async () => {
  const f = await mailFixture('ready');
  echoBeforeSubmit(f.session);
  const items: Awaited<ReturnType<typeof f.send>>[] = [];
  for (let i = 0; i < 4; i++) items.push(await f.send());
  await f.confirmed(items[0]!.id);
  const named = items.map(m => f.input().includes(m.id + ' from'));
  const marked = f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false }).map(m => m.state);
  expect(named).toEqual([true, true, true, false]);
  expect(marked).toEqual(['nudged', 'nudged', 'nudged', 'waiting']);
  await f.confirmed(items[3]!.id);
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([
    items.slice(0, 3).map(item => item.id), [items[3]!.id],
  ]);
  await expect.poll(() => f.input().endsWith(items[3]!.line + '\r')).toBe(true);
});

it('delivers a due schedule after the recipient reads the idle nudge between mail scans', async () => {
  const home = makeTempHome('mail-schedule-');
  const file = join(home, 'received');
  const { config } = parseDaemonConfig({ viewer: { launchMode: 'no-window' }, messaging: peers, launcher: {
    sessionLaunch: ['sender'], profiles: [{ name: 'recipient', role: 'chair', command: process.execPath, agent: 'claude',
      args: [...nudgeExitArgs, join(repoRoot, 'test/fixtures/mail-late-clear.mjs'), file], cwd: home, shell: false }] } });
  const td = await startTestDaemon({ home, messaging: peers, viewer: config.viewer, launchProfiles: config.launcher, promptScanIntervalMs: 120_000 });
  try {
    const claim = td.daemon['mailbox'].claim('sender');
    const headers = { 'x-shellpuppet-claim': claim.claimId, 'x-shellpuppet-claim-secret': claim.secret };
    const request = await api(td.port, td.token, '/launcher/launch', { headers, body: { profile: 'recipient' } });
    expect(request.status).toBe(200);
    const id = String(request.body['id']);
    const s = td.daemon['manager'].get(id)!;
    await s.resize(120, 34, { hold: true });
    writeFileSync(file + '.start', '');
    await eventually(() => s.nudgeReady(Date.now()), 10_000);
    td.daemon['mailbox'].send(claim.claimId, 'recipient', 'mail');
    await eventually(async () => {
      await td.daemon['nudges'].tick();
      return s['unconfirmedNudge']?.lastKey?.draftSeen === true;
    });
    writeFileSync(file + '.dismiss', '');
    await eventually(() => !s.nudgeReadyWithLine(line('m1')) && s.nudgeReady(Date.now()), 10_000);
    const due = () => td.daemon['deliverScheduled']({ name: 'scheduled', session: 'recipient', message: 'ordinary schedule',
      enabled: true, whenBusy: 'skip', cron: '* * * * *' }, () => true);
    expect(await due()).toMatchObject({ outcome: 'skipped', reason: 'pending' });
    const recipient = { 'x-shellpuppet-session': id,
      'x-shellpuppet-session-token': td.daemon['manager']['identities'].get(id)!.token };
    const read = await api(td.port, td.token, '/messages/inbox', { headers: recipient });
    expect(read.body['messages']).toMatchObject([{ id: 'm1', state: 'read' }]);
    expect((await due()).outcome).toBe('sent');
  } finally { await stopNudgeFixtures(td); }
});
