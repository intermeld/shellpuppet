import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildNudge } from '../../src/core/mailbox.js';
import { auditLogPath, createAuditor } from '../../src/daemon/audit.js';
import { api, eventually, makeTempHome, repoRoot, startTestDaemon } from './helpers.js';
import { nudgeExitArgs, echoBeforeSubmit, scansForNudge, stopNudgeFixtures } from './nudge-fixture.js';

it.each([
  ['post-turn-clipped', 99, 35],
  ['post-turn-review', 112, 26],
  ['post-turn-live-cache', 112, 26],
] as const)('nudges a waiting message on the %s frame through a recording PTY', async (state, cols, rows) => {
  const home = makeTempHome('nudge-hermes-post-turn-');
  const td = await startTestDaemon({ home, audit: createAuditor(home), promptScanIntervalMs: 120_000,
    messaging: { enabled: true, allow: ['parent-child'] } });
  try {
    const input = join(home, 'received.input');
    const receiver = join(repoRoot, 'test', 'fixtures', 'hermes', 'composer.mjs');
    const parent = [
      "const cli = (...args) => require('node:child_process').execFileSync(process.execPath, [process.env.SHELLPUPPET_CLI, ...args]);",
      "cli('start', '--no-shell', '--no-viewer', '--label', 'recipient', '--agent', 'hermes',",
      `  '--cols', '${cols}', '--rows', '${rows}', process.execPath, ...process.argv.slice(1));`,
      "cli('msg', 'send', 'recipient', 'ok');",
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const sender = await api(td.port, td.token, '/sessions', { body: { command: process.execPath,
      args: [...nudgeExitArgs, '-e', parent, '--', ...nudgeExitArgs, receiver, input, state],
      label: 'sender', shell: false, openViewer: false } });
    expect(sender.status).toBe(200);
    const manager = td.daemon['manager'];
    await eventually(() => manager.list().some(s => s.label === 'recipient'), 10_000);
    const recipient = manager.get(manager.list().find(s => s.label === 'recipient')!.id)!;
    echoBeforeSubmit(recipient);
    const scan = scansForNudge(td, recipient);
    const nudges = () => readFileSync(auditLogPath(home), 'utf8').trimEnd().split('\n').map(row =>
      JSON.parse(row) as { action: string; meta: { messageIds: string[] } })
      .filter(entry => entry.action === 'nudge');
    await eventually(async () => { await scan(); return nudges().length > 0; }, 20_000);
    expect(nudges()).toHaveLength(1);
    const line = buildNudge([{ id: nudges()[0]!.meta.messageIds[0]!,
      from: { name: 'sender', id: String(sender.body['id']) } }]);
    await eventually(() => existsSync(input) && readFileSync(input, 'utf8') === line + '\r');
  } finally {
    await stopNudgeFixtures(td);
  }
}, 60_000);
