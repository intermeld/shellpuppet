import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IPty } from 'node-pty';
import { afterEach, expect, it, vi } from 'vitest';
import { Session, submitOutcome } from '../../src/core/session.js';

const sessions: Session[] = [];

function terminal(agent: string, rows = 24, command = 'pwsh') {
  let output!: (value: string) => void;
  const writes: string[] = [];
  const pty = {
    pid: 0, cols: 80, rows, process: 'conpty', handleFlowControl: false,
    onData(listener) { output = listener; return { dispose() {} }; },
    onExit() { return { dispose() {} }; },
    write(data: string) { writes.push(data); }, resize() {}, kill() {}, clear() {}, pause() {}, resume() {},
  } satisfies IPty;
  const session = new Session('s1', { command, agent, rows, cols: 80 }, { platform: 'win32', spawn: () => pty });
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
