import { readFileSync } from 'node:fs';
import type { IPty } from 'node-pty';
import { expect, it } from 'vitest';
import { Session } from '../../src/core/session.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { STALL_SETTLE_MS } from '../../src/core/reasoning.js';
import { advance, settleStall, useStallClock } from './stallClock.js';

const fixture = readFileSync(new URL('../fixtures/stalls/server-lost-over-permission.ansi', import.meta.url), 'utf8');
const rows = Array.from({ length: 24 }, () => '');
rows[11] = '  ┃  △ Permission required';
rows[13] = '  ┃  $ example command';
rows[20] = '  ┃   Allow once   Always allow   Reject  ctrl+f fullscreen  ⇆ select  enter confirm';
const prompt = '\x1b[2J\x1b[H' + rows.join('\r\n');

it('keeps a settled server-lost stall over a detected prompt and restores that prompt on reconnection', async () => {
  let output: (data: string) => void = () => {};
  const pty = {
    pid: 0, cols: 80, rows: 24, process: 'synthetic', handleFlowControl: false,
    onData: (fn: (data: string) => void) => { output = fn; return { dispose() {} }; },
    onExit: () => ({ dispose() {} }), resize() {}, write() {}, clear() {}, kill() {}, pause() {}, resume() {},
  } satisfies IPty;
  const session = new Session('server-lost-over-prompt',
    { command: process.execPath, agent: 'opencode', cols: 80, rows: 24 },
    { platform: 'linux', spawn: () => pty, pidWaitMs: 0 });
  const draw = useStallClock(session, output);
  try {
    await draw(prompt);
    expect(session.answerablePrompt((await session.snapshot()).screen)).not.toBeNull();
    await draw(fixture + '\x1b[16;1H  ┃  △ Permission required\x1b[K');
    const obscured = await session.snapshot();
    expect(detectPrompt(obscured.screen, 'opencode', 24)).not.toBeNull();
    await settleStall();
    expect(session.getStalled()?.reason).toBe('server-lost');
    expect(session.answerablePrompt(obscured.screen)).toBeNull();
    await draw('\x1b[17;1H  ┃  $ another example command\x1b[K');
    await advance(500);
    expect(session.getStalled()?.reason).toBe('server-lost');
    await draw(prompt);
    await advance(500);
    expect(session.getStalled()).toBeUndefined();
    expect(session.answerablePrompt((await session.snapshot()).screen)).not.toBeNull();
  } finally { await session.kill(); }
});

it.each([
  { input: '\r', kind: 'a key', when: 'after settle', delay: STALL_SETTLE_MS + 1 },
  { input: '\r', kind: 'a key', when: 'during settle', delay: 250 },
  { input: 'example text', kind: 'typed text', when: 'during settle', delay: 250 },
])('keeps server-lost through $kind sent $when and clears it when the banner leaves', async ({ input, delay }) => {
  let output: (data: string) => void = () => {};
  const pty = {
    pid: 0, cols: 80, rows: 24, process: 'synthetic', handleFlowControl: false,
    onData: (fn: (data: string) => void) => { output = fn; return { dispose() {} }; },
    onExit: () => ({ dispose() {} }), resize() {}, write() {}, clear() {}, kill() {}, pause() {}, resume() {},
  } satisfies IPty;
  const session = new Session(`server-lost-input-${delay}`,
    { command: process.execPath, agent: 'opencode', cols: 80, rows: 24 },
    { platform: 'linux', spawn: () => pty, pidWaitMs: 0 });
  const draw = useStallClock(session, output);
  try {
    await draw(prompt);
    await draw(fixture + '\x1b[16;1H  ┃  △ Permission required\x1b[K');
    await advance(delay);
    if (delay > STALL_SETTLE_MS) expect(session.getStalled()?.reason).toBe('server-lost');
    else expect(session.getStalled()).toBeUndefined();
    await session.write(input);
    if (delay > STALL_SETTLE_MS) expect(session.getStalled()?.reason).toBe('server-lost');
    await settleStall();
    expect(session.getStalled()?.reason).toBe('server-lost');
    expect(session.answerablePrompt((await session.snapshot()).screen)).toBeNull();
    await draw('\x1b[17;1H  ┃  $ another example command\x1b[K');
    await advance(300);
    expect(session.getStalled()?.reason).toBe('server-lost');
    await draw(prompt);
    await advance(300);
    expect(session.getStalled()).toBeUndefined();
    expect(session.answerablePrompt((await session.snapshot()).screen)).not.toBeNull();
  } finally { await session.kill(); }
});
