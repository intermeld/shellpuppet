import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildNudge } from '../../src/core/mailbox.js';
import type { Session } from '../../src/core/session.js';
import { auditLogPath, createAuditor } from '../../src/daemon/audit.js';
import { api, eventually, makeTempHome, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';
import { echoBeforeSubmit, nudgeExitArgs, scansForNudge } from './nudge-fixture.js';

async function finishRecordings(td: TestDaemon): Promise<void> {
  try {
    writeFileSync(join(td.home, 'nudge-fixture-finished'), '');
    await eventually(() => td.daemon.liveSessions === 0, 10_000, 25, 'both recording programmes to exit normally');
  } finally { await td.stop(); }
}

describe.each([
  ['cold-welcome', 129, 47],
  ['welcome-long', 129, 47],
  ['initial-top-112', 112, 25],
  ['initial-transcript-112', 112, 25],
] as const)('the %s Hermes PTY', (state, cols, rows) => {
  let td: TestDaemon;
  let recipient: Session;
  let senderId: string;
  let input: string;
  let sendMail: string;

  beforeAll(async () => {
    const home = makeTempHome('nudge-hermes-welcome-');
    td = await startTestDaemon({ home, audit: createAuditor(home), promptScanIntervalMs: 120_000,
      messaging: { enabled: true, allow: ['parent-child'] } });
    input = join(home, 'received.input');
    sendMail = join(home, 'send-mail');
    const receiver = join(repoRoot, 'test', 'fixtures', 'hermes', 'composer.mjs');
    // Arm the sender after the test observes readiness and attaches its echo check.
    const parent = [
      "const cli = (...args) => require('node:child_process').execFileSync(process.execPath, [process.env.SHELLPUPPET_CLI, ...args]);",
      "cli('start', '--no-shell', '--no-viewer', '--label', 'recipient', '--agent', 'hermes',",
      `  '--cols', '${cols}', '--rows', '${rows}', '--wait-ready', '--ready-timeout', '5000', process.execPath, ...process.argv.slice(2));`,
      'let sent = false;',
      "setInterval(() => { if (!sent && require('node:fs').existsSync(process.argv[1])) { sent = true; cli('msg', 'send', 'recipient', 'ok'); } }, 50);",
    ].join('\n');
    const sender = await api(td.port, td.token, '/sessions', { body: { command: process.execPath,
      args: [...nudgeExitArgs, '-e', parent, '--', sendMail, ...nudgeExitArgs, receiver, input, state, '--wait-for-paint'],
      label: 'sender', shell: false, openViewer: false } });
    expect(sender.status).toBe(200);
    senderId = String(sender.body['id']);
    const manager = td.daemon['manager'];
    await eventually(() => manager.list().some(s => s.label === 'recipient'), 10_000);
    recipient = manager.get(manager.list().find(s => s.label === 'recipient')!.id)!;
    // The native child has loaded the recording and installed its input handler.
    await eventually(() => existsSync(input + '.armed'), 15_000, 25, 'the recording programme to start');
  }, 60_000);

  afterAll(async () => { if (td) await finishRecordings(td); }, 60_000);

  it('starts ready and submits waiting mail with Enter', async () => {
    echoBeforeSubmit(recipient);
    const scan = scansForNudge(td, recipient);
    writeFileSync(input + '.start', '');
    const started = await recipient.waitUntilReady(5000);
    expect(started.reason, recipient.nudgeState(Date.now()).reason).toBe('condition-met');
    const nudges = () => readFileSync(auditLogPath(td.home), 'utf8').trimEnd().split('\n').map(row =>
      JSON.parse(row) as { action: string; meta: { messageIds: string[] } })
      .filter(entry => entry.action === 'nudge');
    writeFileSync(sendMail, '');
    await eventually(async () => { await scan(); return nudges().length > 0; }, 20_000);
    expect(nudges()).toHaveLength(1);
    const line = buildNudge([{ id: nudges()[0]!.meta.messageIds[0]!, from: { name: 'sender', id: senderId } }]);
    await eventually(() => existsSync(input) && readFileSync(input, 'utf8') === line + '\r');
  }, 60_000);
});
