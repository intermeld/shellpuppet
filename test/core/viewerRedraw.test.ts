import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { recordedSession } from '../integration/recorded-nudge.js';
import { barFrame } from '../fixtures/opencodeMimoFrames.js';

const agents = ['claude', 'codex', 'agy', 'qoder', 'muse', 'hermes', 'opencode', 'mimo', 'grok'] as const;

function codexFrame() {
  const rule = '\x1b[38;2;128;128;128m' + '─'.repeat(80) + '\x1b[0m';
  const at = (y: number, x = 0) => `\x1b[${y + 1};${x + 1}H`;
  const above = ['  \x1b[38;2;99;168;248m>_ \x1b[0;1mOpenAI Codex\x1b[0;2m (v0.174.0)\x1b[0m',
    '     D:\\scratch', ''];
  const input = above.length + 1;
  return '\x1b[2J\x1b[H' + above.join('\r\n') + at(input - 1) + rule + '\x1b[1m›\x1b[0m ' +
    '\r\n' + rule + at(input + 2) + '  GPT-6.2-Sol default · D:\\scratch' + at(input, 2);
}

for (const agent of agents) {
  it(`waits for an undrawn ${agent} viewer edit before automatic text`, async () => {
    const size = agent === 'agy' || agent === 'grok' ? { cols: 129, rows: 16 }
      : agent === 'qoder' ? { cols: 194, rows: 101 }
        : agent === 'muse' ? { cols: 120, rows: 34 }
          : agent === 'codex' ? { cols: 80, rows: 24 }
            : agent === 'opencode' || agent === 'mimo' ? { cols: 155, rows: 24 } : undefined;
    const f = recordedSession(agent, size);
    if (agent === 'codex') f.bytes(codexFrame());
    else if (agent === 'opencode' || agent === 'mimo') f.bytes(barFrame(agent).bytes);
    else {
      const fixture = {
        claude: 'reasoning/claude-answered', agy: 'nudge/agy-after-empty',
        qoder: 'reasoning/qoder-answered-first-turn', muse: 'reasoning/muse-amber',
        hermes: 'hermes/welcome', grok: 'nudge/grok-after-empty',
      }[agent];
      f.paint(fixture);
      const caret = { agy: [14, 3], qoder: [40, 4], muse: [18, 2], grok: [12, 7] }[agent as
        'agy' | 'qoder' | 'muse' | 'grok'];
      if (caret) f.bytes(`\x1b[${caret[0]};${caret[1]}H`);
    }
    await f.session.snapshot();
    const view = f.session['nudgeView']();
    const span = f.session['agentModule']?.nudge?.inputProof?.(view).span;
    expect(span, `fixture must show the ${agent} input box`).toBeDefined();
    const person = f.session.write('x', { humanInput: true });
    await person;
    const automatic = f.session.writeWithResult('automatic', { submitMode: 'off' });
    await delay(30);
    expect(f.writes).toEqual(['x']);
    const row = span!.editable[0]!;
    const draft = agent === 'muse' ? ' x' : 'x';
    const erase = agent === 'grok' || agent === 'muse' ? '' : '\x1b[K';
    f.bytes(`\x1b[${row.row + 1};${row.from + 1}H\x1b[0m${erase}${draft}`);
    const result = await automatic;
    expect(result.inputBytes ?? 0).toBe(0);
    expect(f.writes).toEqual(['x']);
  }, 10_000);
}

it.each([50, 500])('waits for a viewer redraw after %i ms', async ms => {
  const f = recordedSession('claude');
  f.paint('reasoning/claude-answered');
  await f.session.snapshot();
  await f.session.write('x', { humanInput: true });
  const automatic = f.session.writeWithResult('automatic', { submitMode: 'off' });
  await delay(ms);
  expect(f.writes).toEqual(['x']);
  f.bytes('\x1b[31;3H\x1b[0m\x1b[Kx');
  expect((await automatic).inputBytes ?? 0).toBe(0);
}, 10_000);

it('does not mistake a status repaint for the viewer key’s echo', async () => {
  const f = recordedSession('claude');
  f.paint('reasoning/claude-answered');
  await f.session.snapshot();
  await f.session.write('x', { humanInput: true });
  const automatic = f.session.writeWithResult('automatic', { submitMode: 'off' });
  f.bytes('\x1b[1;1Hstatus changed');
  await f.session.snapshot();
  await delay(80);
  expect(f.writes).toEqual(['x']);
  f.bytes('\x1b[31;3H\x1b[0m\x1b[Kx');
  expect((await automatic).inputBytes ?? 0).toBe(0);
}, 10_000);

it('keeps automatic text behind a viewer character when only the caret moves first', async () => {
  const f = recordedSession('claude');
  f.paint('reasoning/claude-answered');
  await f.session.snapshot();
  await f.session.write('x', { humanInput: true });
  const automatic = f.session.writeWithResult('automatic', { submitMode: 'off' });
  await delay(40);
  expect(f.writes).toEqual(['x']);
  f.bytes('\x1b[31;4H');
  await f.session.snapshot();
  await delay(40);
  f.bytes('\x1b[31;4Hx');
  await f.session.snapshot();
  const result = await automatic;
  expect(result.inputBytes ?? 0).toBe(0);
  expect(f.writes).toEqual(['x']);
  expect((await f.session.snapshot()).screen.split('\n').find(line => line.includes('❯\u00a0'))).toContain('x');
}, 10_000);

it('holds automatic text when a hidden Claude cursor leaves a visible viewer draft', async () => {
  const f = recordedSession('claude');
  f.paint('reasoning/claude-answered');
  await f.session.snapshot();
  await f.session.write('x', { humanInput: true });
  const automatic = f.session.writeWithResult('automatic', { submitMode: 'off' });
  await delay(40);
  f.bytes('\x1b[?25l');
  f.bytes('\x1b[31;3H\x1b[0m\x1b[Kx');
  await f.session.snapshot();
  expect((await f.session.snapshot()).screen).toContain('❯\u00a0x');
  expect((await automatic).inputBytes ?? 0).toBe(0);
  expect(f.writes).toEqual(['x']);
}, 10_000);

it.each(['agy', 'grok'] as const)('holds automatic text when the %s cursor is hidden over a viewer draft', async agent => {
  const f = recordedSession(agent, { cols: 129, rows: 16 });
  f.paint(agent === 'agy' ? 'nudge/agy-after-empty' : 'nudge/grok-after-empty');
  f.bytes(agent === 'agy' ? '\x1b[14;3H' : '\x1b[12;7H');
  await f.session.snapshot();
  const span = f.session['agentModule']?.nudge?.inputProof?.(f.session['nudgeView']()).span;
  expect(span).toBeDefined();
  await f.session.write('x', { humanInput: true });
  const automatic = f.session.writeWithResult('automatic', { submitMode: 'off' });
  await delay(40);
  const row = span!.editable[0]!;
  f.bytes(`\x1b[?25l\x1b[${row.row + 1};${row.from + 1}Hx`);
  await f.session.snapshot();
  expect((await automatic).inputBytes ?? 0).toBe(0);
  expect(f.writes).toEqual(['x']);
}, 10_000);

it('lets an unchanged editor proceed after a viewer key is typed and deleted', async () => {
  const f = recordedSession('claude');
  f.paint('reasoning/claude-answered');
  await f.session.snapshot();
  await f.session.write('x', { humanInput: true });
  const automatic = f.session.writeWithResult('automatic', { submitMode: 'off' });
  f.bytes('\x1b[31;3Hx\x1b[31;3H \x1b[31;3H');
  await f.session.snapshot();
  expect((await automatic).inputBytes).toBe(9);
  expect(f.writes).toEqual(['x', 'automatic']);
}, 10_000);

it.each(['claude', 'agy', 'grok'] as const)('holds mail behind a hidden %s viewer draft', async agent => {
  const f = recordedSession(agent, agent === 'claude' ? undefined : { cols: 129, rows: 16 });
  f.paint({ claude: 'reasoning/claude-answered', agy: 'nudge/agy-after-empty',
    grok: 'nudge/grok-after-empty' }[agent]);
  if (agent !== 'claude') f.bytes(agent === 'agy' ? '\x1b[14;3H' : '\x1b[12;7H');
  await f.session.snapshot();
  const span = f.session['agentModule']?.nudge?.inputProof?.(f.session['nudgeView']()).span;
  expect(span).toBeDefined();
  await f.session.write('x', { humanInput: true });
  const row = span!.editable[0]!;
  f.bytes(`\x1b[?25l\x1b[${row.row + 1};${row.from + 1}Hx`);
  await f.session.snapshot();
  vi.spyOn(f.session, 'nudgeState').mockReturnValue({ ready: true, queued: false, paneQuiet: true, regionKey: '' });
  expect(await f.deliver()).toMatchObject({ outcome: 'wait', reason: 'draft' });
  expect(f.writes).toEqual(['x']);
}, 10_000);

it.each(['claude', 'agy', 'grok'] as const)('holds a schedule behind a hidden %s viewer draft', async agent => {
  const f = recordedSession(agent, agent === 'claude' ? undefined : { cols: 129, rows: 16 });
  f.paint({ claude: 'reasoning/claude-answered', agy: 'nudge/agy-after-empty',
    grok: 'nudge/grok-after-empty' }[agent]);
  if (agent !== 'claude') f.bytes(agent === 'agy' ? '\x1b[14;3H' : '\x1b[12;7H');
  await f.session.snapshot();
  const span = f.session['agentModule']?.nudge?.inputProof?.(f.session['nudgeView']()).span;
  expect(span).toBeDefined();
  await f.session.write('x', { humanInput: true });
  const row = span!.editable[0]!;
  f.bytes(`\x1b[?25l\x1b[${row.row + 1};${row.from + 1}Hx`);
  await f.session.snapshot();
  expect(await f.session.writeNudgeWithReason('automatic\r', () => true)).toEqual({
    outcome: 'aborted', reason: 'line-not-seen',
  });
  expect(f.writes).toEqual(['x']);
}, 10_000);

it('withholds automatic text when a recent viewer key leaves no recognisable input box', async () => {
  const f = recordedSession('generic');
  await f.session.write('x', { humanInput: true });
  const result = await f.session.writeWithResult('automatic', { submitMode: 'off' });
  expect(result).toMatchObject({ writeWithheld: 'other-input-arrived', inputBytes: 0 });
  expect(f.writes).toEqual(['x']);
  const now = Date.now.bind(Date);
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 10_001);
  try {
    expect((await f.session.writeWithResult('automatic', { submitMode: 'off' })).inputBytes).toBe(9);
    expect(f.writes).toEqual(['x', 'automatic']);
  } finally { clock.mockRestore(); }
}, 10_000);

it('bounds a viewer key whose input box never redraws', async () => {
  const f = recordedSession('claude');
  f.paint('reasoning/claude-answered');
  await f.session.snapshot();
  await f.session.write('\x1b[C', { humanInput: true });
  const started = performance.now();
  const automatic = f.session.writeWithResult('automatic', { submitMode: 'off' });
  await delay(40);
  expect(f.writes).toEqual(['\x1b[C']);
  await automatic;
  expect(performance.now() - started).toBeLessThan(1_200);
  expect(f.writes).toContain('automatic');
}, 10_000);

it.each(['reply', 'mouse'] as const)('does not treat a viewer %s report as a person’s key', async kind => {
  const f = recordedSession('claude');
  f.paint('reasoning/claude-answered');
  await f.session.snapshot();
  const report = kind === 'reply' ? '\x1b[0n' : '\x1b[M !!';
  if (kind === 'reply') await f.session.write(report, { terminalReport: true });
  else await f.session.writeBinary(Buffer.from(report), { terminalReport: true });
  const result = await f.session.writeWithResult('automatic', { submitMode: 'off' });
  expect(result.inputBytes).toBe(9);
  expect(f.writes).toEqual([report, 'automatic']);
}, 10_000);
