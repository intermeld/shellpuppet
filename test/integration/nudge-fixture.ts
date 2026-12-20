import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { DaemonOptions } from '../../src/daemon/server.js';
import { parseLauncher } from '../../src/daemon/launchProfiles.js';
import { expect, onTestFinished, vi } from 'vitest';
import type { Session } from '../../src/core/session.js';
import { buildNudge } from '../../src/core/mailbox.js';
import { auditLogPath, createAuditor } from '../../src/daemon/audit.js';
import { DEFAULT_NUDGE_INTERVAL_MS } from '../../src/daemon/config.js';
import { api, eventually, makeTempHome, repoRoot, startTestDaemon } from './helpers.js';
import type { TestDaemon } from './helpers.js';

export const nudgeExitArgs = ['--import', new URL('../fixtures/nudge-fixture-exit.mjs', import.meta.url).href];

/** Advance monotonic receipt deadlines between scans while a real PTY keeps its normal timers. */
export function mailReceiptClock() {
  const now = performance.now.bind(performance);
  let offset = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + offset);
  onTestFinished(() => clock.mockRestore());
  return (ms: number) => { offset += ms; };
}

/** Set up the visibly echoed draft required by the clear-on-submit scenarios. */
export function echoBeforeSubmit(session: Session, queued = false) {
  const write = session['writeData'].bind(session);
  const spy = vi.spyOn(session as unknown as { writeData: typeof write }, 'writeData')
    .mockImplementation(async (data, ...options) => {
      await write(data, ...options);
      if (data.startsWith('[ShellPuppet]')) {
        await eventually(async () => {
          await session['renderer'].flush();
          return session.nudgeReadyWithLine(data, queued);
        }, undefined, 5);
      }
    });
  onTestFinished(() => spy.mockRestore());
}

/** Drive a default-interval recording PTY through a deferred scan without ageing its screen. */
export function scansForNudge(td: TestDaemon, session: Session) {
  const scheduler = td.daemon['nudges'];
  let offset = 0;
  const clock = vi.spyOn(scheduler['options'], 'now').mockImplementation(() => Date.now() + offset);
  onTestFinished(() => clock.mockRestore());
  return async () => {
    if (session.hasUnconfirmedMail) offset += DEFAULT_NUDGE_INTERVAL_MS;
    await scheduler.tick();
  };
}

export async function stopNudgeFixtures(td: TestDaemon, graceMs = 2_000): Promise<void> {
  try {
    writeFileSync(join(td.home, 'nudge-fixture-finished'), '');
    const until = performance.now() + graceMs;
    while (td.daemon['manager'].liveCount() && performance.now() < until) await delay(25);
  } finally {
    // Normal daemon teardown also handles any programme that missed the signal.
    await td.stop();
  }
}

/** The sender is an outside group member. Each recipient gets its chair role from an owner launch profile. */
export async function startNudgeDaemon(options: Partial<DaemonOptions> & { home: string },
  recipients: Record<string, string>, channelProfile?: string) {
  const profiles = Object.entries(recipients).map(([name, mode]) => ({
    name, role: 'chair', command: process.execPath, shell: false, cwd: options.home,
    args: [...nudgeExitArgs, join(repoRoot, 'test/fixtures', mode.startsWith('codex-') ? 'buffered-codex.mjs' : 'nudge-tui.mjs'), mode,
      join(options.home, name + '.input'), join(options.home, name + '.read')],
    ...(name === channelProfile && { mailboxChannel: 'development', mailboxChannelAfter: join(options.home, name + '.read') }),
    ...(mode === 'shell' ? {} : { agent: mode.startsWith('codex-') ? 'codex' : 'claude' }),
  }));
  const { launcher, problems } = parseLauncher({ profiles }, new Set(['claude', 'codex']));
  if (problems.length) throw new Error(problems.join('\n'));
  // Keep the file watched by the daemon in step with this fixture's live options.
  // A recovered config read otherwise restores messaging's off default.
  const configFile = join(options.home, 'config.json');
  const config = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>;
  writeFileSync(configFile, JSON.stringify({ ...config, messaging: options.messaging, launcher: { profiles } }));
  const td: TestDaemon = await startTestDaemon({ ...options, launchProfiles: launcher,
    dashboardSessionFactory: session => td.daemon['manager'].create({ ...session, cols: 120, rows: 34 }),
  });
  const tokens = td.daemon['tokens'];
  const cookie = 'sp_dash=' + tokens.redeemDashboardGrant(tokens.mintDashboardGrant())!.token;
  const headers = { cookie, origin: 'http://127.0.0.1:' + String(td.port), 'x-shellpuppet-csrf': tokens.issueDashboardProof()!,
    'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' };
  return { ...td, stop: () => stopNudgeFixtures(td),
    launch: (name: string) => api(td.port, null, '/dashboard/launch', { headers, body: { profile: name } }) };
}

/** One private recipient and an outside sender. Tests drive individual scans explicitly. */
export async function mailFixture(mode = 'ready', options: { now?: () => number; channelProfile?: boolean; messageIdLimit?: number } = {}) {
  const home = makeTempHome('mail-delivery-');
  const messaging = { enabled: true, allow: [{ group: 'peers', members: ['sender'], roles: ['chair' as const] }],
    nudgeIntervalMs: 1, nudgesPerMinute: 20 };
  const td = await startNudgeDaemon({ home, messaging, now: options.now, messageIdLimit: options.messageIdLimit, audit: createAuditor(home),
    promptScanIntervalMs: 120_000 }, { recipient: mode }, options.channelProfile ? 'recipient' : undefined);
  onTestFinished(() => td.stop());
  const launched = await td.launch('recipient');
  expect(launched.status).toBe(200);
  const id = String(launched.body['id']);
  const session = td.daemon['manager'].get(id)!;
  const recipient = { 'x-shellpuppet-session': id,
    'x-shellpuppet-session-token': td.daemon['manager']['identities'].get(id)!.token };
  const claim = await api(td.port, td.token, '/messages/claims', { body: { name: 'sender' } });
  expect(claim.status).toBe(201);
  const from = { id: String(claim.body['claimId']), name: 'sender' };
  const headers = { 'x-shellpuppet-claim': from.id, 'x-shellpuppet-claim-secret': String(claim.body['secret']) };
  const send = async (text = 'private body') => {
    const response = await api(td.port, td.token, '/messages', { headers, body: { to: 'recipient', text } });
    expect(response.status).toBe(201);
    const messageId = String(response.body['id']);
    return { id: messageId, line: buildNudge([{ id: messageId, from }]) };
  };
  const file = join(home, 'recipient.input');
  const input = () => existsSync(file) ? readFileSync(file, 'utf8') : '';
  const audit = (action: string) => readFileSync(auditLogPath(home), 'utf8').trim().split('\n')
    .map(row => JSON.parse(row) as { action: string; meta: { messageIds: string[]; reason?: string } })
    .filter(row => row.action === action);
  const tick = () => td.daemon['nudges'].tick();
  const scanUntil = (decided: () => boolean) => eventually(async () => {
    if (!decided()) await tick();
    return decided();
  });
  const unconfirmed = (id: string) => scanUntil(() =>
    audit('nudge-unconfirmed').some(entry => entry.meta.messageIds.includes(id)));
  const confirmed = (id: string) => scanUntil(() => audit('nudge').some(entry => entry.meta.messageIds.includes(id)));
  await eventually(() => session.nudgeReady(Date.now()));
  return { td, session, home, messaging, headers, recipient, file, input, audit, send, tick, scanUntil, unconfirmed, confirmed };
}
