import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { buildNudge } from '../../src/core/mailbox.js';
import { auditLogPath, createAuditor } from '../../src/daemon/audit.js';
import { api, eventually, makeTempHome, repoRoot, startTestDaemon } from './helpers.js';
import { nudgeExitArgs, stopNudgeFixtures } from './nudge-fixture.js';
import { batch, recordedSession } from './recorded-nudge.js';

it.each(['idle', 'busy', 'finishing'] as const)('delivers one fixed line with the measured keys on the %s Hermes PTY', async state => {
  const home = makeTempHome('nudge-hermes-');
  const td = await startTestDaemon({ home, audit: createAuditor(home),
    messaging: { enabled: true, allow: ['parent-child'] } });
  onTestFinished(() => stopNudgeFixtures(td));
  const input = join(home, 'received.input');
  const receiver = join(repoRoot, 'test', 'fixtures', 'hermes', 'composer.mjs');
  const parent = [
    "const cli = (...args) => require('node:child_process').execFileSync(process.execPath, [process.env.SHELLPUPPET_CLI, ...args]);",
    "cli('start', '--no-shell', '--no-viewer', '--label', 'recipient', '--agent', 'hermes',",
    "  '--cols', '105', '--rows', '37', process.execPath, ...process.argv.slice(1));",
    "cli('msg', 'send', 'recipient', 'ok');",
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const sender = await api(td.port, td.token, '/sessions', { body: { command: process.execPath,
    args: [...nudgeExitArgs, '-e', parent, '--', ...nudgeExitArgs, receiver, input, state], label: 'sender', shell: false, openViewer: false } });
  expect(sender.status).toBe(200);
  const manager = td.daemon['manager'];
  await eventually(() => manager.list().some(s => s.label === 'recipient'), 10_000);
  const session = manager.get(manager.list().find(s => s.label === 'recipient')!.id)!;
  const nudges = () => readFileSync(auditLogPath(home), 'utf8').trimEnd().split('\n').map(row =>
    JSON.parse(row) as { action: string; meta: { messageIds: string[]; queued?: boolean } })
    .filter(entry => entry.action === 'nudge');
  await eventually(() => nudges().length > 0, 20_000, 100, 'Hermes nudge confirmation', () => ({
    inputBytes: existsSync(input) ? readFileSync(input).length : 0,
    recipient: session.nudgeState(Date.now()).reason,
    messages: td.daemon['mailbox'].inbox(session.id, { markRead: false }).map(entry => entry.state),
  }));
  expect(nudges()).toHaveLength(1);
  const meta = nudges()[0]!.meta;
  expect(meta.queued).toBe(state === 'busy' ? true : undefined);
  const line = buildNudge([{ id: meta.messageIds[0]!, from: { name: 'sender', id: String(sender.body['id']) } }]);
  const keys = { idle: '\r', busy: '\t', finishing: '\t\r' };
  const expected = line + keys[state];
  await eventually(() => existsSync(input) && readFileSync(input, 'utf8') === expected);
  const typed = await session.writeWithResult('sample\r');
  expect(typed.submitted).toBe(state !== 'busy');
  expect(typed.submitRetried).toBe(false);
  await expect.poll(() => readFileSync(input, 'utf8')).toBe(expected + (state === 'busy' ? 'sample' : 'sample\r'));
}, 45_000);

it('resumes a genuinely deferred finishing turn with Enter after the renderer drains', async () => {
  const f = recordedSession('hermes');
  await f.prepare('hermes/busy');
  const renderer = f.session['renderer'];
  const flush = renderer.flush.bind(renderer);
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  f.observed.write = data => {
    if (data === batch.line) f.bytes('\x1b[35;5H\x1b[0m\x1b[K' + data);
    if (data === '\t') {
      f.paint('hermes/welcome');
      f.bytes('\x1b[35;3H\x1b[0m\x1b[K' + batch.line);
    }
    if (data === '\r') f.paint('hermes/welcome');
  };
  const drain = vi.spyOn(renderer, 'flush').mockImplementation(() => f.writes.includes('\t') ? blocked : flush());
  try {
    expect((await f.deliver()).outcome).toBe('wait');
    expect(f.writes).toEqual([batch.line, '\t']);
  } finally { release(); drain.mockRestore(); }
  expect((await f.deliver()).outcome).toBe('sent');
  expect(f.writes).toEqual([batch.line, '\t', '\r']);
});
