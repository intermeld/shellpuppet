import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { buildNudge } from '../../src/core/mailbox.js';
import { NUDGE_QUIET_MS } from '../../src/core/nudge.js';
import { auditLogPath, createAuditor } from '../../src/daemon/audit.js';
import { api, eventually, makeTempHome, repoRoot, startTestDaemon } from './helpers.js';
import { echoBeforeSubmit, nudgeExitArgs, scansForNudge, stopNudgeFixtures } from './nudge-fixture.js';
import { batch, recordedMailbox, recordedSession } from './recorded-nudge.js';

const reportedHint = 'Explain this error and how to fix it';
const greyHint = '\x1b[38;2;136;136;136;3m';
const cream = '\x1b[38;2;255;248;220m';

/** Synthetic 112 by 25 welcome frame, with the cursor placed independently of the ink. */
function welcomeFrame(text: string, ink: string, cursorX = 2): string {
  const rule = '\x1b[38;2;139;134;130m' + '─'.repeat(111);
  return '\x1b[2J\x1b[19;1HWelcome to Hermes Agent! Type your message or /help for commands.' +
    '\x1b[20;1H✦ Tip: Synthetic tip.\x1b[22;1H' + rule + '\x1b[23;1H' + cream + '❯ ' + ink + text +
    '\x1b[0m\x1b[24;1H' + rule + '\x1b[25;1H\x1b[38;2;192;192;192m ☤ \x1b[1;38;2;255;215;0mexample' +
    '\x1b[22;38;2;138;122;74m · ctx -- · [░░░░░░░░░░] -- · 7s · ⏲ 7s · test  / commands · @ files · ! shell' +
    '\x1b[0m\x1b[23;' + (cursorX + 1) + 'H';
}

it.each([reportedHint, 'Summarise the example in one sentence'])('nudges the grey placeholder "%s" with Enter', async hint => {
  const f = recordedSession('hermes', { cols: 112, rows: 25, waitReady: true });
  const idle = welcomeFrame(hint, greyHint);
  f.bytes(idle);
  await f.session.snapshot();
  f.observed.write = data => {
    f.bytes(data === '\r' ? idle : welcomeFrame(data, cream, data.length + 2));
    if (data === '\r') {
      // The Enter reaches the PTY now, but this repaint drains after the scan returns.
      const renderer = f.session['renderer'];
      const flush = renderer.flush.bind(renderer);
      vi.spyOn(renderer, 'flush').mockImplementationOnce(() => f.session['writeChain'].then(flush));
    }
  };
  await f.expectSent();
  expect(f.writes).toEqual([batch.line, '\r']);
  expect((await f.session.waitUntilReady(1000)).reason).toBe('condition-met');
});

it('leaves the same words in cream as a draft, even with the cursor at the prefix', async () => {
  const f = recordedSession('hermes', { cols: 112, rows: 25, waitReady: true });
  f.bytes(welcomeFrame(reportedHint, cream));
  await f.session.snapshot();
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000).reason).toBe('draft');
  expect((await f.deliver()).outcome).toBe('wait');
  expect(f.writes).toEqual([]);
  expect((await f.session.waitUntilReady(200)).reason).toBe('timeout');
});

it('audits each waiting ID once after an unknown composer persists', async () => {
  const f = recordedSession('hermes', { cols: 112, rows: 25 });
  f.bytes(welcomeFrame(reportedHint, greyHint, 3));
  await f.session.snapshot();
  let now = f.session.lastChangeAt();
  const mail = recordedMailbox(f.session, () => now);
  const ids = Array.from({ length: 4 }, () => mail.send());
  await mail.tick();
  now += NUDGE_QUIET_MS - 1;
  await mail.tick();
  expect(mail.audits).toEqual([]);
  now++;
  await mail.tick();
  const held = (id: string) => ({ action: 'nudge-held', meta: {
    reason: 'input-box-not-found', messageIds: [id], count: 1,
  } });
  expect(mail.audits).toEqual(ids.map(held));
  ids.push(mail.send());
  await mail.tick();
  now += NUDGE_QUIET_MS;
  await mail.tick();
  await mail.tick();
  expect(mail.audits).toEqual(ids.map(held));
  expect(mail.mailbox.inbox(f.session.id, { markRead: false }).every(m => m.state === 'waiting')).toBe(true);
  expect(f.writes).toEqual([]);
});

it.each(['idle', 'busy', 'finishing', 'deferred finishing'] as const)('delivers one fixed line with the measured keys on the %s Hermes PTY', async scenario => {
  const state = scenario === 'deferred finishing' ? 'finishing' : scenario;
  const home = makeTempHome('nudge-hermes-');
  const td = await startTestDaemon({ home, audit: createAuditor(home), promptScanIntervalMs: 120_000,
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
    args: [...nudgeExitArgs, '-e', parent, '--', ...nudgeExitArgs, receiver, input, state,
      ...(scenario === 'deferred finishing' ? ['--slow-finishing-paint'] : [])],
    label: 'sender', shell: false, openViewer: false } });
  expect(sender.status).toBe(200);
  const manager = td.daemon['manager'];
  await eventually(() => manager.list().some(s => s.label === 'recipient'), 10_000);
  const session = manager.get(manager.list().find(s => s.label === 'recipient')!.id)!;
  const tick = scansForNudge(td, session);
  let scan = tick;
  if (state !== 'finishing') echoBeforeSubmit(session, state === 'busy');
  if (scenario === 'deferred finishing') {
    const pty = session['pty'];
    const write = pty.write.bind(pty);
    // The first write must be the message, not the daemon's answer to the
    // Windows console, which comes before the program paints.
    await eventually(() => session.getScreen().trim() !== '', 10_000, 10, 'first Hermes paint');
    const writes = vi.spyOn(pty, 'write').mockImplementationOnce(data => { pty.pause(); write(data); });
    onTestFinished(() => { if (scan !== tick) pty.resume(); writes.mockRestore(); });
    scan = async () => {
      await tick();
      const pending = session['unconfirmedNudge'];
      if (!pending?.lastKey) return;
      const line = pending.line;
      expect(session.nudgeReadyWithLine(line)).toBe(false);
      // Release the deferred repaint before scanning again. A silent Tab is
      // eligible for another delivery after its grace period expires.
      expect(writes.mock.calls.map(([data]) => data)).toEqual([line, '\t']);
      pty.resume();
      await eventually(async () => {
        await session.snapshot();
        return session.nudgeReadyWithLine(line);
      }, 10_000, 10, 'deferred Hermes repaint');
      scan = tick;
    };
  }
  const nudges = () => readFileSync(auditLogPath(home), 'utf8').trimEnd().split('\n').map(row =>
    JSON.parse(row) as { action: string; meta: { messageIds: string[]; queued?: boolean } })
    .filter(entry => entry.action === 'nudge');
  const inbox = () => td.daemon['mailbox'].inbox(session.id, { markRead: false });
  await eventually(async () => {
    await scan();
    return nudges().length > 0;
  }, 20_000, 100, 'Hermes nudge confirmation', () => {
    const messages = inbox();
    return {
      inputBytes: existsSync(input) ? readFileSync(input).length : 0,
      recipient: session.nudgeState(Date.now()).reason, pending: session.hasUnconfirmedMail,
      exactIdleLine: session.nudgeReadyWithLine(buildNudge(messages)),
      messages: messages.map(entry => entry.state),
    };
  });
  expect(nudges()).toHaveLength(1);
  const meta = nudges()[0]!.meta;
  expect(inbox().map(entry => [entry.id, entry.state])).toEqual([[meta.messageIds[0], 'nudged']]);
  expect(meta.queued).toBe(state === 'busy' ? true : undefined);
  const line = buildNudge([{ id: meta.messageIds[0]!, from: { name: 'sender', id: String(sender.body['id']) } }]);
  const keys = { idle: '\r', busy: '\t', finishing: '\t\r' };
  const expected = line + keys[state];
  // The fixture records each key before painting the frame that confirms it.
  expect(readFileSync(input, 'utf8')).toBe(expected);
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
  await f.expectSent();
  expect(f.writes).toEqual([batch.line, '\t', '\r']);
});

it('keeps one body in the finishing composer while its Tab repaint is in flight', async () => {
  const f = recordedSession('hermes');
  await f.prepare('hermes/busy');
  // The PTY has buffered both writes. The renderer still shows the original empty composer.
  await eventually(async () => {
    expect((await f.deliver()).outcome).toBe('wait');
    return f.writes.includes('\t');
  });
  expect(f.writes).toEqual([batch.line, '\t']);
  // A due schedule may also inspect the pending delivery before the next mail scan.
  await f.session.deliverMailNudge(null, Date.now);
  expect((await f.deliver()).outcome).toBe('wait');
  expect(f.writes).toEqual([batch.line, '\t']);

  f.paint('hermes/welcome');
  f.bytes('\x1b[35;3H\x1b[0m\x1b[K' + batch.line);
  await f.session.snapshot();
  expect(f.session.nudgeReadyWithLine(batch.line)).toBe(true);
  f.observed.write = data => { if (data === '\r') f.paint('hermes/welcome'); };
  await f.expectSent();
  expect(f.writes).toEqual([batch.line, '\t', '\r']);
});
