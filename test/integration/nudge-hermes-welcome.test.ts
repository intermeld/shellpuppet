import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildNudge } from '../../src/core/mailbox.js';
import { auditLogPath, createAuditor } from '../../src/daemon/audit.js';
import { api, eventually, makeTempHome, repoRoot, startTestDaemon } from './helpers.js';
import { echoBeforeSubmit, scansForNudge } from './nudge-fixture.js';

it.each([
  ['welcome-long', 129, 47],
  ['initial-top-112', 112, 25],
  ['initial-transcript-112', 112, 25],
] as const)('starts ready and submits waiting mail with Enter on the %s Hermes PTY', async (state, cols, rows) => {
  const home = makeTempHome('nudge-hermes-welcome-');
  const td = await startTestDaemon({ home, audit: createAuditor(home), promptScanIntervalMs: 120_000,
    messaging: { enabled: true, allow: ['parent-child'] } });
  try {
    const input = join(home, 'received.input');
    const receiver = join(repoRoot, 'test', 'fixtures', 'hermes', 'composer.mjs');
    const parent = [
      "const cli = (...args) => require('node:child_process').execFileSync(process.execPath, [process.env.SHELLPUPPET_CLI, ...args]);",
      "cli('start', '--no-shell', '--no-viewer', '--label', 'recipient', '--agent', 'hermes',",
      `  '--cols', '${cols}', '--rows', '${rows}', '--wait-ready', '--ready-timeout', '5000', process.execPath, ...process.argv.slice(1));`,
      "cli('msg', 'send', 'recipient', 'ok');",
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const sender = await api(td.port, td.token, '/sessions', { body: { command: process.execPath,
      args: ['-e', parent, receiver, input, state], label: 'sender', shell: false, openViewer: false } });
    expect(sender.status).toBe(200);
    const manager = td.daemon['manager'];
    await eventually(() => manager.list().some(s => s.label === 'recipient'), 10_000);
    const recipient = manager.get(manager.list().find(s => s.label === 'recipient')!.id)!;
    echoBeforeSubmit(recipient);
    const scan = scansForNudge(td, recipient);
    const started = await recipient.waitUntilReady(5000);
    expect(started.reason, recipient.nudgeState(Date.now()).reason).toBe('condition-met');
    const nudges = () => readFileSync(auditLogPath(home), 'utf8').trimEnd().split('\n').map(row =>
      JSON.parse(row) as { action: string; meta: { messageIds: string[] } })
      .filter(entry => entry.action === 'nudge');
    await eventually(async () => { await scan(); return nudges().length > 0; }, 20_000);
    expect(nudges()).toHaveLength(1);
    const line = buildNudge([{ id: nudges()[0]!.meta.messageIds[0]!,
      from: { name: 'sender', id: String(sender.body['id']) } }]);
    await eventually(() => existsSync(input) && readFileSync(input, 'utf8') === line + '\r');
  } finally {
    await td.stop();
  }
}, 60_000);
