import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IPty } from 'node-pty';
import { afterEach, expect, it, vi } from 'vitest';
import { Session, submitOutcome } from '../../src/core/session.js';

const clear = '\x1b[2J\x1b[H';
const editor = (text: string) => clear + '› ' + text + '\x1b[s\r\n\r\n  ? for shortcuts\x1b[u';
const sessions: Session[] = [];

function terminal(agent: string, rows = 24, command = 'pwsh', platform: 'linux' | 'win32' = 'win32') {
  let output!: (value: string) => void;
  const writes: string[] = [];
  const pty = {
    pid: 0, cols: 80, rows, process: 'conpty', handleFlowControl: false,
    onData(listener) { output = listener; return { dispose() {} }; },
    onExit() { return { dispose() {} }; },
    write(data: string) { writes.push(data); }, resize() {}, kill() {}, clear() {}, pause() {}, resume() {},
  } satisfies IPty;
  const session = new Session('s1', { command, agent, rows, cols: 80, shell: true }, { platform, spawn: () => pty });
  sessions.push(session);
  return { session, writes, pty, output,
    paint: async (value: string) => { output(value); await session['renderer'].flush(); } };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const session of sessions.splice(0)) await session['renderer'].dispose();
});

it.each([false, true])('protects the 80x10 Codex editor with its footer clipped, handoff %s', async handoff => {
  const f = terminal('codex', 10);
  const capture = readFileSync(join(__dirname, '../fixtures/nudge/codex-date-10.ansi'), 'utf8');
  const body = handoff ? 'x'.repeat(2050) : 'replacement';
  await f.paint(handoff ? 'PS D:\\work> ' : capture);
  if (handoff) vi.spyOn(f.pty, 'write').mockImplementationOnce(data => { f.writes.push(data); f.output(capture); });
  const result = await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.session['agentModule']!.input!.composerVisible!(f.session['nudgeView']())).toBe(true);
  expect(f.writes.join('')).toBe(body);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
}, 20_000);

it('protects a Claude editor with a grey titled rule', async () => {
  const f = terminal('claude');
  const rule = (text: string) => '\x1b[38;2;136;136;136m' + text + '\x1b[0m';
  await f.paint([rule('─'.repeat(50) + ' review-title ' + '─'.repeat(13)), '❯ existing draft',
    rule('─'.repeat(77)), '  Opus 5.5 ░░░░░░░░░░ 0%', '  ? for shortcuts'].join('\r\n') + '\x1b[2;17H');
  expect(f.session.nudgeReadyWithLine('existing draft')).toBe(true);
  const result = await f.session.writeWithResult('new text', { submitMode: 'on' });
  expect(f.writes).toEqual(['new text']);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
}, 10_000);

it('drains the next PTY event received as the shell echo finishes rendering', async () => {
  const f = terminal('codex');
  const body = 'new review text';
  await f.paint('PS D:\\work> ');
  vi.spyOn(f.pty, 'write').mockImplementationOnce(data => {
    f.writes.push(data);
    f.output(data);
    void f.session['renderer'].flush().then(() => f.output(editor('existing draft')));
  });
  const result = await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual([body]);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
}, 10_000);

it('withholds Enter if the post-body renderer drain stalls', async () => {
  const f = terminal('codex');
  await f.paint('review> ');
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(f.pty, 'write').mockImplementationOnce(data => {
    f.writes.push(data);
    f.output(data);
    vi.spyOn(f.session['renderer'], 'flush').mockReturnValue(stalled);
  });
  const timer = setTimeout(release, 4500);
  try {
    const result = await f.session.writeWithResult('example', { submitMode: 'on' });
    expect(submitOutcome(result, true)).toMatchObject({ outcome: 'withheld' });
    expect(f.writes).toEqual(['example']);
  } finally { clearTimeout(timer); release(); }
}, 8000);

it('keeps an independently painted prompt after the shell echoes the body', async () => {
  const f = terminal('codex');
  await f.paint('review> ');
  const body = "echo 'Press enter to continue'";
  vi.spyOn(f.pty, 'write').mockImplementationOnce(data => {
    f.writes.push(data);
    f.output(data + '\r\nPress enter to continue');
  });
  const result = await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(submitOutcome(result, true)).toMatchObject({ outcome: 'withheld' });
  expect(f.writes).toEqual([body]);
}, 10_000);

it('waits for the rest of a wrapped shell echo before sending Enter', async () => {
  const f = terminal('codex', 10);
  const body = 'echo ' + 'a'.repeat(780) + ' Press enter to continue';
  await f.paint('old output\r\nreview> ');
  const screensAtEnter: string[] = [];
  vi.spyOn(f.pty, 'write').mockImplementation(data => {
    f.writes.push(data);
    if (data === '\r') screensAtEnter.push(f.session.getScreen().replaceAll('\n', ''));
    else f.output(data.slice(0, 320));
  });
  const submitting = f.session.writeWithResult(body, { submitMode: 'on' });
  await vi.waitFor(() => expect(f.session.getScreen()).toContain('a'.repeat(70)));
  await f.paint(body.slice(320));
  const result = await submitting;
  expect(submitOutcome(result, true)).toEqual({ outcome: 'submitted' });
  expect(screensAtEnter).toEqual([expect.stringContaining(' Press enter to continue')]);
  expect(f.writes).toEqual([body, '\r']);
});

it('withholds Enter when only a prefix ever echoes at the shell caret', async () => {
  const f = terminal('codex');
  await f.paint('review> ');
  vi.spyOn(f.pty, 'write').mockImplementationOnce(data => { f.writes.push(data); f.output('lau'); });
  const result = await f.session.writeWithResult('launch', { submitMode: 'on' });
  expect(f.session.getScreen()).toBe('review> lau');
  expect(f.writes).toEqual(['launch']);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'shell-echo-timeout' });
});

it('rechecks the foreground agent when the shell echo completes', async () => {
  const f = terminal('codex', 24, 'pwsh', 'linux');
  f.pty.process = 'pwsh';
  await f.paint('review> ');
  vi.spyOn(f.pty, 'write').mockImplementationOnce(data => { f.writes.push(data); f.output('lau'); });
  const submitting = f.session.writeWithResult('launch', { submitMode: 'on' });
  await vi.waitFor(() => expect(f.session.getScreen()).toBe('review> lau'));
  f.pty.process = '/usr/bin/codex';
  await f.paint('nch');
  expect(submitOutcome(await submitting, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  expect(f.writes).toEqual(['launch']);
}, 10_000);

it('withholds a shell Enter if an unrecognised screen replaces the prompt', async () => {
  const f = terminal('codex');
  await f.paint('review> ');
  vi.spyOn(f.pty, 'write').mockImplementationOnce(data => { f.writes.push(data); f.output(clear + 'Loading'); });
  const result = await f.session.writeWithResult('example', { submitMode: 'on' });
  expect(submitOutcome(result, true)).toMatchObject({ outcome: 'withheld' });
  expect(f.writes).toEqual(['example']);
}, 10_000);

it.each([32, 2050])('immediately delivers a %i-character bracketed paste and following viewer keys', async size => {
  const f = terminal('codex', 24, 'codex');
  await f.paint('\x1b[?2004h' + editor('Ask Codex to do anything'));
  let sent!: () => void;
  const entered = new Promise<void>(resolve => { sent = resolve; });
  vi.spyOn(f.pty, 'write').mockImplementation(data => {
    f.writes.push(data);
    if (f.writes.length === 1) f.output(editor(data));
    if (f.writes.length === 2 && data === '\r') { f.output(editor('Ask Codex to do anything')); sent(); }
  });
  const submitting = f.session.writeWithResult('fresh line', { submitMode: 'on' });
  await entered;
  const keys = ['\x1b[200~' + 'v'.repeat(size) + '\x1b[201~', 'z', '\r', '\x1b', '\x03'];
  const pending = keys.map(key => f.session.write(key, { humanInput: true }));
  const immediateWrites = [...f.writes];
  await Promise.all([submitting, ...pending]);
  expect(immediateWrites).toEqual(['fresh line', '\r', ...keys]);
  expect(f.writes).toEqual(immediateWrites);
}, 10_000);
