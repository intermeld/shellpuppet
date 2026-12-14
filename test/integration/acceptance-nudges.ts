import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished, vi } from 'vitest';
import { createAuditor } from '../../src/daemon/audit.js';
import { parseDaemonConfig, type MessagingConfig } from '../../src/daemon/config.js';
import { api, connectWs, eventually, makeTempHome, repoRoot, startTestDaemon, type ApiOptions } from './helpers.js';
import { echoBeforeSubmit, stopNudgeFixtures } from './nudge-fixture.js';

export const peers: MessagingConfig = { enabled: true, nudgeIntervalMs: 250,
  allow: [{ group: 'peers', members: ['sender'], roles: ['chair'] }] };
const poll = { timeout: 12_000, interval: 40 };

export function read(file: string) {
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

export function line(id: string) {
  return '[ShellPuppet] Message ' + id + ' from sender is waiting. Read it with the session_inbox tool.';
}

export type Proof = Record<string, string>;
type Audit = { action: string; session?: string; time: string; meta?: { data?: string; reason?: string } };
type Reload = { revision: number; outcome: string; lastAccepted: string | null };

export async function station(mode = 'acceptance-idle', initial = peers, manualScans = false) {
  const home = makeTempHome('acceptance-nudges-');
  const input = join(home, 'recipient.input');
  const readSignal = join(home, 'recipient.read');
  const hermes = mode === 'busy-resized';
  const fixtures = join(repoRoot, 'test/fixtures');
  const programme = hermes ? [join(fixtures, 'hermes/composer.mjs'), input, mode]
    : [join(fixtures, 'nudge-tui.mjs'), mode, input, readSignal];
  const settings = { viewer: { launchMode: 'no-window' }, launcher: { sessionLaunch: ['sender', 'desk'],
    profiles: [{ name: 'recipient', role: 'chair', agent: hermes ? 'hermes' : 'claude', shell: false,
      command: process.execPath, cwd: home, args: ['--import',
        new URL('../fixtures/nudge-fixture-exit.mjs', import.meta.url).href, ...programme] }] } };
  const save = (messaging: unknown) => writeFileSync(join(home, 'config.json'), JSON.stringify({ ...settings, messaging }));
  save(initial);
  const { config, problems } = parseDaemonConfig({ ...settings, messaging: initial });
  expect(problems).toEqual([]);
  let clockOffset = 0;
  const td = await startTestDaemon({ home, viewer: config.viewer, messaging: config.messaging,
    now: () => Date.now() + clockOffset, launchProfiles: config.launcher, audit: createAuditor(home, { captureContent: true }),
    promptScanIntervalMs: manualScans ? 120_000 : 250 });
  const viewers: Awaited<ReturnType<typeof connectWs>>[] = [];
  onTestFinished(async () => {
    for (const viewer of viewers) viewer.close();
    await stopNudgeFixtures(td, 250);
  });
  const request = (path: string, options?: ApiOptions) => api(td.port, td.token, path, options);
  async function claim(name: string): Promise<Proof> {
    const { status, body } = await request('/messages/claims', { body: { name } });
    expect(status, 'claim ' + name).toBe(201);
    return { 'x-shellpuppet-claim': String(body['claimId']), 'x-shellpuppet-claim-secret': String(body['secret']) };
  }
  const sender = await claim('sender');
  const launched = await request('/launcher/launch', { headers: sender, body: { profile: 'recipient' } });
  expect(launched.status, JSON.stringify(launched.body)).toBe(200);
  const session = String(launched.body['id']);
  const recipient = td.daemon['manager'].get(session)!;
  // Place the other participant's action within the paste. The production
  // drain deadline still bounds this wait and can yield to another scan.
  function holdSubmitUntil(received: () => boolean, timeout: number) {
    const renderer = recipient['renderer'];
    const flush = renderer.flush.bind(renderer);
    const drain = vi.spyOn(renderer, 'flush').mockImplementation(async () => {
      if (recipient.hasUnconfirmedMail && !received()) await eventually(received, timeout, 5);
      await flush();
    });
    onTestFinished(() => drain.mockRestore());
  }
  if (mode === 'acceptance-wait' || mode === 'acceptance-wait-only') {
    holdSubmitUntil(() => existsSync(input + '.wait'), poll.timeout);
  }
  const scan = async (advanceMs = 0) => {
    clockOffset += advanceMs;
    await td.daemon['nudges'].tick();
  };
  const afterScan = <T>(sample: () => T) => async () => { await scan(); return sample(); };
  const firstSubmit = () => expect.poll(afterScan(() => recipient['unconfirmedNudge']?.lastKey), poll).toBeDefined();
  async function scanAfterInputSettles() {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11_000);
    try {
      expect(recipient.recentInput).toBe(false);
      await scan();
    } finally { clock.mockRestore(); }
  }
  function observeSubmit(onPaste: () => void, received: () => boolean, timeout: number) {
    const pty = recipient['pty'];
    const write = pty.write.bind(pty);
    let pasted = false;
    let receivedBeforeEnter = false;
    holdSubmitUntil(received, timeout);
    const spy = vi.spyOn(pty, 'write').mockImplementation(data => {
      if (pasted && data === '\r') {
        receivedBeforeEnter = received();
        spy.mockRestore();
      }
      write(data);
      if (data.toString().startsWith('[ShellPuppet]')) {
        pasted = true;
        onPaste();
      }
    });
    onTestFinished(() => spy.mockRestore());
    return () => receivedBeforeEnter;
  }
  const size = hermes ? { cols: 105, rows: 37 } : { cols: 120, rows: 34 };
  expect((await request('/sessions/' + session + '/resize', { body: { ...size, hold: true } })).status).toBe(200);
  const screen = async () => (await request('/sessions/' + session + '/snapshot')).body['screen'];
  async function paint(options?: { echoBeforeSubmit: boolean }) {
    if (options?.echoBeforeSubmit) echoBeforeSubmit(recipient, hermes);
    writeFileSync(input + '.start', '');
    await expect.poll(screen, poll).toContain(hermes ? 'Tab queues it' : 'Opus 5.5');
  }
  const send = (text: string, headers = sender) => request('/messages', { headers, body: { to: 'recipient', text } });
  async function accepted(text: string) {
    const result = await send(text);
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(result.body['id']).toEqual(expect.any(String));
    return String(result.body['id']);
  }
  const bytes = () => read(input);
  async function consumeAfterIgnoredSubmits(count: number) {
    const ignored = () => read(input + '.decisions').split('\n').filter(decision => decision === 'ignore').length;
    await expect.poll(ignored, poll).toBeGreaterThanOrEqual(count);
    writeFileSync(input + '.consume', '');
  }
  const typed = (expected: string, timeout = poll.timeout) =>
    expect.poll(bytes, { ...poll, timeout }).toBe(expected);
  async function state(id: string) {
    const outbox = await request('/messages/outbox', { headers: sender });
    expect(outbox.status).toBe(200);
    return (outbox.body['messages'] as { id: string; state: string }[]).find(entry => entry.id === id)?.state;
  }
  async function inbox(markRead = true) {
    writeFileSync(readSignal, markRead ? 'read' : 'peek');
    await expect.poll(() => existsSync(readSignal + '.result'), poll).toBe(true);
    return JSON.parse(read(readSignal + '.result')) as { messages: { id: string; text: string }[] };
  }
  async function viewer() {
    const socket = await connectWs(td.port, session, td.token);
    viewers.push(socket);
    return socket.ws;
  }
  const audits = (action: string) => read(join(home, 'audit.log')).trim().split('\n').filter(Boolean)
    .map(row => JSON.parse(row) as Audit).filter(entry => entry.session === session && entry.action === action);
  const events = () => read(input + '.events').trimEnd().split('\n').filter(Boolean)
    .map(row => JSON.parse(row) as { at: number; data: string });
  const environment = async () => (await request('/environment?include=config')).body;
  const reload = async () => (await environment())['configReload'] as Reload;
  async function revise(messaging: unknown, valid = true) {
    const before = await reload();
    save(messaging);
    const window = { timeout: 8000, interval: 80 };
    if (valid) {
      // A baseline daemon can accept the file but defer applying it until
      // restart. Wait for the watcher, then exercise the actual routes.
      await expect.poll(async () => (await reload()).lastAccepted, window)
        .not.toBe(before.lastAccepted);
    } else {
      await expect.poll(reload, window).toMatchObject({ revision: before.revision, outcome: 'rejected' });
    }
  }
  return { home, port: td.port, token: td.token, input, session, sender, claim, request, paint, recipient, audit: td.daemon['audit'],
    accepted, send, state, bytes, consumeAfterIgnoredSubmits, typed, audits, events, viewer, inbox, environment, revise, screen,
    scan, afterScan, firstSubmit, scanAfterInputSettles, holdSubmitUntil, observeSubmit };
}
