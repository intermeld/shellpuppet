import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { recordedSession } from '../integration/recorded-nudge.js';
import { frame } from '../integration/nudge-frame.js';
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

function hiddenEditor(agent: 'agy' | 'grok') {
  const f = recordedSession(agent, { cols: 129, rows: 16 });
  f.paint(agent === 'agy' ? 'nudge/agy-after-empty' : 'nudge/grok-after-empty');
  f.bytes(agent === 'agy' ? '\x1b[14;3H' : '\x1b[12;7H');
  return f;
}

async function viewerDraft(agent: 'agy' | 'grok') {
  const f = hiddenEditor(agent);
  await f.session.snapshot();
  const span = f.session['agentModule']?.nudge?.inputProof?.(f.session['nudgeView']()).span;
  expect(span).toBeDefined();
  await f.session.write('x', { humanInput: true });
  const row = span!.editable[0]!;
  f.bytes(`\x1b[?25l\x1b[${row.row + 1};${row.from + 1}H${agent === 'agy' ? '\x1b[K' : ''}x`);
  await f.session.snapshot();
  return { f, row };
}

async function afterRecentInput<T>(run: () => Promise<T>): Promise<T> {
  const now = Date.now.bind(Date);
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 10_001);
  try { return await run(); }
  finally { clock.mockRestore(); }
}

it.each(['agy', 'grok'] as const)('keeps a visible %s viewer draft after recent input ends', async agent => {
  const { f } = await viewerDraft(agent);
  await afterRecentInput(async () => {
    const result = await f.session.writeWithResult('automatic', { submitMode: 'off' });
    expect(result).toMatchObject({ inputBytes: 0, writeWithheld: 'draft' });
    expect(f.writes).toEqual(['x']);
  });
}, 10_000);

it('keeps mail and a schedule behind a visible viewer draft after recent input ends', async () => {
  const mail = (await viewerDraft('agy')).f;
  vi.spyOn(mail.session, 'nudgeState').mockReturnValue({ ready: true, queued: false, paneQuiet: true, regionKey: '' });
  const schedule = (await viewerDraft('agy')).f;
  await afterRecentInput(async () => {
    expect(await mail.deliver()).toMatchObject({ outcome: 'wait', reason: 'draft' });
    expect(await schedule.session.writeNudgeWithReason('automatic\r', () => true)).toEqual({
      outcome: 'aborted', reason: 'line-not-seen',
    });
    expect(mail.writes).toEqual(['x']);
    expect(schedule.writes).toEqual(['x']);
  });
}, 10_000);

it.each(['claude', 'agy', 'grok'] as const)(
  'lets automatic text through a hidden empty %s box during and after recent input', async agent => {
    for (const later of [false, true]) {
      const f = agent === 'claude' ? recordedSession('claude') : hiddenEditor(agent);
      if (agent === 'claude') f.paint('reasoning/claude-answered');
      await f.session.snapshot();
      await f.session.write('x', { humanInput: true });
      f.bytes('\x1b[?25l');
      await f.session.snapshot();
      const run = async () => {
        const result = await f.session.writeWithResult('automatic', { submitMode: 'off' });
        expect(result.inputBytes).toBe(9);
        expect(f.writes).toEqual(['x', 'automatic']);
      };
      if (later) await afterRecentInput(run);
      else await run();
    }
  }, 10_000);

it('releases the hidden draft as soon as its text is cleared', async () => {
  const { f, row } = await viewerDraft('agy');
  await afterRecentInput(async () => {
    expect((await f.session.writeWithResult('automatic', { submitMode: 'off' })).writeWithheld).toBe('draft');
    f.bytes(`\x1b[${row.row + 1};${row.from + 1}H\x1b[K`);
    await f.session.snapshot();
    expect((await f.session.writeWithResult('automatic', { submitMode: 'off' })).inputBytes).toBe(9);
    expect(f.writes).toEqual(['x', 'automatic']);
  });
}, 10_000);

it('treats the Antigravity placeholder in its captured ink as an empty hidden box', async () => {
  for (const later of [false, true]) {
    const f = hiddenEditor('agy');
    await f.session.snapshot();
    await f.session.write('x', { humanInput: true });
    f.paint('nudge/agy-empty');
    f.bytes('\x1b[?25l');
    await f.session.snapshot();
    const composer = f.session['viewerComposer']();
    expect(composer).toMatchObject({ occupied: false, cursorless: true });
    const run = async () => {
      expect((await f.session.writeWithResult('automatic', { submitMode: 'off' })).inputBytes).toBe(9);
      expect(f.writes).toEqual(['x', 'automatic']);
    };
    if (later) await afterRecentInput(run);
    else await run();
  }
}, 10_000);

it('releases a sent viewer draft when the captured editor returns empty', async () => {
  const { f } = await viewerDraft('grok');
  await f.session.write('\r', { humanInput: true });
  f.paint('nudge/grok-after-empty');
  f.bytes('\x1b[?25l');
  await f.session.snapshot();
  await afterRecentInput(async () => {
    expect((await f.session.writeWithResult('automatic', { submitMode: 'off' })).inputBytes).toBe(9);
    expect(f.writes).toEqual(['x', '\r', 'automatic']);
  });
}, 10_000);

it.each([true, false])('uses Claude suggestion ink to decide whether a hidden box is empty (%s)', async dim => {
  const f = recordedSession('claude');
  f.paint('reasoning/claude-answered');
  await f.session.snapshot();
  await f.session.write('x', { humanInput: true });
  f.bytes(`\x1b[31;3H\x1b[0m${dim ? '\x1b[2m' : ''}Try "write a test for <filepath>"\x1b[0m\x1b[K\x1b[?25l`);
  await f.session.snapshot();
  expect(f.session['viewerComposer']()).toMatchObject({ occupied: !dim });
  await afterRecentInput(async () => {
    const result = await f.session.writeWithResult('automatic', { submitMode: 'off' });
    expect(result.inputBytes ?? 0).toBe(dim ? 9 : 0);
    expect(f.writes).toEqual(dim ? ['x', 'automatic'] : ['x']);
  });
}, 10_000);

it('writes automatic text promptly when no viewer key was typed', async () => {
  const f = recordedSession('generic');
  const started = performance.now();
  const result = await f.session.writeWithResult('automatic', { submitMode: 'off' });
  expect(result.inputBytes).toBe(9);
  expect(f.writes).toEqual(['automatic']);
  expect(performance.now() - started).toBeLessThan(200);
}, 10_000);

it('sends an explicitly requested bare Enter when no viewer key was typed', async () => {
  const f = recordedSession('claude');
  f.paint('reasoning/claude-answered');
  await f.session.snapshot();
  await f.session.write('\r');
  expect(f.writes).toEqual(['\r']);
}, 10_000);

it('lets a person submit a visible Codex reply with an explicit bare Enter', async () => {
  const f = recordedSession('codex', { cols: 128, rows: 24 });
  await f.session.write('my reply', { humanInput: true });
  f.bytes(frame('codex', 128, 'word', 'my reply'));
  await f.session.snapshot();
  await f.session.write('\r');
  expect(f.writes).toEqual(['my reply', '\r']);
}, 10_000);

it('holds an automatic submit but keeps explicit Enter after a hidden draft outlives recent input', async () => {
  const { f } = await viewerDraft('agy');
  await afterRecentInput(async () => {
    const automatic = await f.session.writeWithResult('automatic', { submitMode: 'auto' });
    expect(automatic).toMatchObject({ inputBytes: 0, writeWithheld: 'draft' });
    const explicit = await f.session.writeWithResult('\r');
    expect(explicit.inputBytes).toBe(1);
    expect(f.writes).toEqual(['x', '\r']);
  });
}, 10_000);

it.each([
  ['PowerShell', 'generic', 'pwsh', 'review> '],
  ['cmd', 'generic', 'cmd', 'D:\\work> '],
  ['bash', 'generic', 'bash', 'user@host:~/work$ '],
  ['agent shell mode', 'codex', 'bash', 'user@host:~/work$ '],
] as const)('resumes at a fresh %s prompt after the viewer submits a line', async (_name, agent, command, prompt) => {
  const f = recordedSession(agent);
  Reflect.set(f.session, 'command', command);
  await f.session.write('viewer text\r', { humanInput: true });
  f.bytes(`\x1b[2J\x1b[H${prompt}viewer text\r\n${prompt}\x1b[2;${prompt.length + 1}H`);
  await f.session.snapshot();
  expect(f.session.shellPromptBeforeAgent()).toBe(true);
  const result = await f.session.writeWithResult('automatic', { submitMode: 'off' });
  expect(result.inputBytes).toBe(9);
  expect(f.writes).toEqual(['viewer text\r', 'automatic']);
}, 10_000);
