import { execFile, fork, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { IPty } from 'node-pty';
import { afterEach, expect, it, vi } from 'vitest';
import { codex } from '../../src/agents/codex/index.js';
import { powerShellInputOwner, queriedProcessImage } from '../../src/core/powerShellInputOwner.js';
import { acquireProcessNameReader } from '../../src/core/windowsProcessName.js';
import { Session, submitOutcome } from '../../src/core/session.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return {
    ...actual,
    fork: vi.fn(actual.fork),
    execFile: Object.assign(actual.execFile.bind(undefined), {
      [promisify.custom]: vi.fn(promisify(actual.execFile)),
    }),
  };
});

const clear = '\x1b[2J\x1b[H';
const editor = (text: string) => clear + '› ' + text + '\x1b[s\r\n\r\n  ? for shortcuts\x1b[u';
const idleEditor = editor('\x1b[2mAsk Codex to do anything\x1b[0m') + '\x1b[1;3H';
const sessions: Session[] = [];

it.runIf(process.platform === 'win32')('shares the Windows image reader while keeping timed-out and cancelled requests separate', async () => {
  const first = acquireProcessNameReader();
  const second = acquireProcessNameReader();
  const deadline = performance.now() + 10_000;
  const image = basename(process.execPath).replace(/\.exe$/iu, '').toLowerCase();
  try {
    const abort = new AbortController();
    const cancelled = first.read(process.pid, deadline, abort.signal);
    abort.abort();
    expect(await cancelled).toBeUndefined();
    expect(await first.read(process.pid, performance.now() - 1)).toBeUndefined();
    const [current, missing] = await Promise.all([first.read(process.pid, deadline), second.read(2147483647, deadline)]);
    expect(current).toBe(image);
    expect(missing).toBe('');
    first.release();
    expect(await first.read(process.pid, deadline)).toBeUndefined();
    expect(await second.read(process.pid, deadline)).toBe(image);
  } finally {
    first.release();
    second.release();
  }
}, 15_000);

it('reads the complete image for the requested Windows console PID', () => {
  const query = (row: string) => queriedProcessImage('USERNAME  SESSIONNAME  ID  PID  IMAGE\r\n' + row + '\r\n', 4056);
  expect(query('>a user       console       1    4056  PWSH.EXE')).toBe('pwsh.exe');
  expect(query('>a user       console       1    4056  other pwsh.exe')).toBe('other pwsh.exe');
  expect(query('>a user       console       1    4080  pwsh.exe')).toBeUndefined();
  expect(query('>a user       console       1    4056  other 4056 pwsh.exe')).toBeUndefined();
});

function terminal(agent: string | undefined, rows = 24, command = 'pwsh', platform: 'linux' | 'win32' = 'win32') {
  let output!: (value: string) => void;
  const writes: string[] = [];
  const pty = {
    pid: 0, cols: 80, rows, process: 'conpty', handleFlowControl: false,
    onData(listener) { output = listener; return { dispose() {} }; },
    onExit() { return { dispose() {} }; },
    write(data: string) { writes.push(data); }, resize() {}, kill() {}, clear() {}, pause() {}, resume() {},
  } satisfies IPty;
  const owner = vi.fn<typeof powerShellInputOwner>().mockResolvedValue(42);
  const session = new Session('s1', { command, ...(agent ? { agent } : {}), rows, cols: 80, shell: true },
    { platform, spawn: () => pty, powerShellInputOwner: owner });
  sessions.push(session);
  return { session, writes, pty, output, owner,
    paint: async (value: string) => { output(value); await session['renderer'].flush(); } };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(fork).mockReset();
  vi.mocked(promisify(execFile)).mockReset();
  for (const session of sessions.splice(0)) await session['renderer'].dispose();
});

// Signal the exact drain being held so the viewer frame cannot miss that window.
function stallRenderer(session: Session) {
  let start!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { start = resolve; });
  const stalled = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(session['renderer'], 'flush').mockImplementation(() => { start(); return stalled; });
  return { entered, release };
}

const viewerFrames = ['\x03', 'person text', '\x1b[200~' + 'p'.repeat(2050) + '\x1b[201~', '\r', '\x1b'];

it.each(['claude', 'codex', 'opencode', 'generic'])(
  'withholds ordinary writes queued between a %s submit and viewer frames', async agent => {
    const f = terminal(agent);
    await f.paint('review> ');
    // A generic shell has no pre-body renderer check. Interrupt its body-to-Enter delay.
    const drain = agent === 'generic' ? undefined : stallRenderer(f.session);
    const submitting = f.session.writeWithResult('first', { submitMode: 'on' });
    if (drain) await drain.entered;
    else await vi.waitFor(() => expect(f.writes).toEqual(['first']), { interval: 1 });
    const ordinary = ['second', 'third'].map(text => f.session.writeWithResult(text, { submitMode: 'off' }));
    const viewer = viewerFrames.map(key => f.session.write(key, { humanInput: true }));
    const expected = drain ? viewerFrames : ['first', ...viewerFrames];
    try {
      await vi.waitFor(() => expect(f.writes).toEqual(expected), { timeout: 300, interval: 5 });
    } finally {
      drain?.release();
      await Promise.all([submitting, ...ordinary, ...viewer]);
    }
    const withheld = { outcome: 'withheld', reason: 'other-input-arrived' };
    expect(submitOutcome(await submitting, true)).toEqual(withheld);
    for (const result of await Promise.all(ordinary)) {
      expect(submitOutcome(result, true)).toEqual(withheld);
      expect(result.inputBytes).toBe(0);
    }
    expect(f.writes).toEqual(expected);
  });

it('releases an ordinary OpenCode stall check to viewer frames before the drain settles', async () => {
  const f = terminal('opencode');
  await f.paint('review> ');
  const drain = stallRenderer(f.session);
  const ordinary = f.session.writeWithResult('daemon', { submitMode: 'off' });
  await drain.entered;
  const viewer = viewerFrames.map(key => f.session.write(key, { humanInput: true }));
  try {
    await vi.waitFor(() => expect(f.writes).toEqual(viewerFrames), { timeout: 300, interval: 5 });
  } finally {
    drain.release();
    await Promise.all([ordinary, ...viewer]);
  }
  expect(submitOutcome(await ordinary, true)).toEqual({ outcome: 'withheld', reason: 'other-input-arrived' });
  expect((await ordinary).inputBytes).toBe(0);
  expect(f.writes).toEqual(viewerFrames);
});

it('bounds optional OpenCode stall discovery when nobody interrupts', async () => {
  const f = terminal('opencode');
  await f.paint('review> ');
  const drain = stallRenderer(f.session);
  const ordinary = f.session.writeWithResult('daemon', { submitMode: 'off' });
  await drain.entered;
  try {
    await vi.waitFor(() => expect(f.writes).toEqual(['daemon']), { timeout: 3000 });
  } finally { drain.release(); await ordinary; }
  expect(f.writes).toEqual(['daemon']);
});

it.each(['tail', '\na second line\r'])('reports the accepted prefix when binary viewer input interrupts before %j', async tail => {
  const f = terminal('generic');
  const firstChunk = 'v'.repeat(1024);
  let accepted!: () => void;
  const started = new Promise<void>(resolve => { accepted = resolve; });
  vi.spyOn(f.pty, 'write').mockImplementation(data => { f.writes.push(data); accepted(); });
  const ordinary = f.session.writeWithResult(firstChunk + tail, { submitMode: 'off' });
  await started;
  const key = Buffer.from([3]);
  await f.session.writeBinary(key);
  const result = await ordinary;
  expect(f.writes).toEqual([firstChunk, key]);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'other-input-arrived' });
  expect(result.inputBytes).toBe(firstChunk.length);
});

it('gives Ctrl+C priority during a stalled pre-body drain', async () => {
  const f = terminal('codex');
  await f.paint('review> ');
  const drain = stallRenderer(f.session);
  const submitting = f.session.writeWithResult('launch', { submitMode: 'on' });
  await drain.entered;
  const viewer = f.session.write('\x03', { humanInput: true });
  await new Promise(resolve => setTimeout(resolve, 100));
  const beforeRelease = [...f.writes];
  const result = await submitting.finally(drain.release);
  await viewer;
  expect({ beforeRelease, writes: f.writes, ...submitOutcome(result, true) }).toEqual({
    beforeRelease: ['\x03'], writes: ['\x03'], outcome: 'withheld', reason: 'other-input-arrived',
  });
});

it('gives a long raw viewer frame priority during a stalled echo wait', async () => {
  const f = terminal('codex');
  await f.paint('review> ');
  let drain!: ReturnType<typeof stallRenderer>;
  let released = false;
  let stalledAtFirstViewerWrite = false;
  vi.spyOn(f.pty, 'write').mockImplementation(data => {
    f.writes.push(data);
    if (f.writes.length === 1) drain = stallRenderer(f.session);
    if (f.writes.length === 2) stalledAtFirstViewerWrite = !released;
  });
  const submitting = f.session.writeWithResult('launch', { submitMode: 'on' });
  await vi.waitFor(() => expect(drain).toBeDefined());
  await drain.entered;
  const frame = 'v'.repeat(2050) + '\r';
  const viewer = [frame, '\x1b', '\x03'].map(key => f.session.write(key, { humanInput: true }));
  const result = await submitting.finally(() => { released = true; drain.release(); });
  await Promise.all(viewer);
  expect(f.writes[0]).toBe('launch');
  expect(f.writes.slice(1).join('')).toBe(frame + '\x1b\x03');
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'other-input-arrived' });
  // The person's keys go out while the submit is still waiting, not after it.
  expect(stalledAtFirstViewerWrite).toBe(true);
});

it('releases a stalled drain to the viewer even with a second submit queued', async () => {
  const f = terminal('codex');
  await f.paint('review> ');
  const drain = stallRenderer(f.session);
  const first = f.session.writeWithResult('first', { submitMode: 'on' });
  await drain.entered;
  const second = f.session.writeWithResult('second', { submitMode: 'on' });
  const viewer = f.session.write('\x1b', { humanInput: true });
  try {
    await vi.waitFor(() => expect(f.writes).toEqual(['\x1b']), { timeout: 100, interval: 5 });
  } finally { drain.release(); await viewer; }
  for (const result of await Promise.all([first, second])) {
    expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'other-input-arrived' });
  }
  expect(f.writes).toEqual(['\x1b']);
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
  await f.paint([rule('─'.repeat(50) + ' review-title ' + '─'.repeat(15)), '❯ existing draft',
    rule('─'.repeat(79)), '  Opus 5.5 ░░░░░░░░░░ 0%', '  ? for shortcuts'].join('\r\n') + '\x1b[2;17H');
  expect(f.session.nudgeReadyWithLine('existing draft')).toBe(true);
  const result = await f.session.writeWithResult('new text', { submitMode: 'on' });
  expect(f.writes).toEqual([]);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'draft' });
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

it('confirms ownership again when a resize restores the original dimensions', async () => {
  const f = terminal('codex');
  await f.paint('PS D:\\work> ');
  vi.spyOn(f.pty, 'write').mockImplementation(value => { f.writes.push(value); f.output(value); });
  f.owner.mockResolvedValueOnce(42).mockImplementationOnce(async (...args) => {
    args[6]?.();
    await f.session.resize(80, 25);
    await f.session.resize(80, 24);
    return 42;
  });
  const result = await f.session.writeWithResult('example', { submitMode: 'on' });
  expect(submitOutcome(result, true)).toMatchObject({ outcome: 'submitted' });
  expect(f.owner).toHaveBeenCalledTimes(3);
  expect(f.writes).toEqual(['example', '\r']);
});

it.each([
  { rows: 11, outcome: 'submitted' },
  { rows: 10, outcome: 'withheld' },
])('waits for the full wrapped shell echo and reports $outcome in $rows rows', async ({ rows, outcome }) => {
  const f = terminal('codex', rows);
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
  expect(submitOutcome(result, true)).toMatchObject({ outcome });
  expect(screensAtEnter).toEqual(outcome === 'submitted' ? [expect.stringContaining(' Press enter to continue')] : []);
  expect(f.writes).toEqual(outcome === 'submitted' ? [body, '\r'] : [body]);
}, 10_000);

it.each([
  ['short command', 'D:\\Temp\\rp', 'short'],
  ['wrapped command', 'D:\\Temp\\rp', 'x'.repeat(134)],
  ['wrapped prompt', 'D:\\Temp\\' + 'long-folder-'.repeat(7), 'short'],
])('submits a %s at the default PowerShell prompt', async (_, cwd, value) => {
  const f = terminal('codex');
  const prompt = 'PS ' + cwd + '> ';
  const body = "Write-Output '" + value + "'";
  const paintedPrompt = '\x1b[?25l\x1b[2J\x1b[m\x1b[H' + prompt.trimEnd() + '\x1b[1C\x1b[?25h';
  // ConPTY enables its modes before drawing anything. A wrapped prompt also
  // needs a valid anchor when the client arrives after the first paint.
  await f.paint('\x1b[?9001h\x1b[?1004h');
  if (prompt.length > 80) await f.paint(paintedPrompt);
  // PSReadLine repaints from the prompt's '>' when it recolours a string.
  const marker = prompt.length - 2;
  const repaint = `\x1b[${Math.floor(marker / 80) + 1};${marker % 80 + 1}H> \x1b[93mWrite-Output \x1b[36m`;
  const atBody: string[] = [];
  const atEnter: string[] = [];
  vi.spyOn(f.pty, 'write').mockImplementation(data => {
    f.writes.push(data);
    if (data === body) {
      atBody.push(f.session.getScreen().replaceAll('\n', '').trimEnd());
      f.output(repaint + "'" + value + '\x1b[?25h');
    } else if (data === '\r') atEnter.push(f.session.getScreen().replaceAll('\n', ''));
  });
  const submitting = f.session.writeWithResult(body, { submitMode: 'on' });
  if (prompt.length <= 80) {
    await new Promise(resolve => setImmediate(resolve));
    await f.paint(paintedPrompt);
  }
  await vi.waitFor(() => expect(f.writes).toContain(body));
  await f.paint('\x1b[m' + repaint + "'" + value + "'\x1b[?25h");
  const result = await submitting;
  expect({ atBody, atEnter, writes: f.writes, outcome: submitOutcome(result, true) }).toEqual({
    atBody: [prompt.trimEnd()], atEnter: [prompt + body], writes: [body, '\r'], outcome: { outcome: 'submitted' },
  });
}, 10_000);

const locationPath = "'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\" +
  'shellpuppet-test-uY67jR\\.\\' + 'wrapped-prompt-'.repeat(5);
const paintedLocation = 'Set-Location \x1b[90m-LiteralPath \x1b[36m' + locationPath;

it.each([
  {
    command: 'short command', row: 0, body: "Write-Output 'short'",
    // Windows CI on Node 24. The red delimiter returns the caret to the
    // input start while the earlier `Write-Output ` is still visible.
    frames: [
      '\x1b[?25l',
      '\x1b[93mWrite-Outp\x1b[?25h',
      '\x1b[?25l\x1b[m\x1b[93m\x1b[1;34HWrite-Output \x1b[?25h',
      '\x1b[m\x1b[?25l',
      '\x1b[91m\x1b[1;32H> ',
      "\x1b[m\x1b[93mWrite-Output \x1b[36m'",
      "\x1b[m\x1b[1;32H> \x1b[93mWrite-Output \x1b[36m'short'\x1b[?25h",
    ],
  },
  {
    command: 'wrapped command', row: 8, body: 'Set-Location -LiteralPath ' + locationPath + "'",
    // Windows CI on Node 22. The earlier echo remains across three rows.
    frames: ['\x1b[m\x1b[93m\x1b[9;34H' + paintedLocation, '\x1b[m\x1b[9;32H> ', '\x1b[93m' + paintedLocation + "'"],
  },
])('waits through a PowerShell delimiter redraw during a $command', async ({ row, body, frames }) => {
  const f = terminal('codex');
  const prompt = 'PS D:\\a\\shellpuppet\\shellpuppet> ';
  await f.paint('\r\n'.repeat(row) + prompt);
  vi.spyOn(f.pty, 'write').mockImplementation(data => {
    f.writes.push(data);
    if (data === body) f.output(frames[0]!);
  });
  const renderer = f.session['renderer'];
  const track = renderer.trackInputEcho.bind(renderer);
  const states: string[] = [];
  vi.spyOn(renderer, 'trackInputEcho').mockImplementation((...args) => {
    const echo = track(...args)!;
    return { prompt: echo.prompt, read: () => {
      const state = echo.read();
      states.push(state);
      const next = frames[states.length];
      if (next !== undefined) f.output(next);
      return state;
    } };
  });
  const result = await f.session.writeWithResult(body, { submitMode: 'on' });
  expect({ states, writes: f.writes, bytes: result.inputBytes, outcome: submitOutcome(result, true) }).toEqual({
    states: [...frames.slice(0, -1).map(() => 'partial'), 'complete'],
    writes: [body, '\r'], bytes: body.length + 1, outcome: { outcome: 'submitted' },
  });
  expect(f.owner).toHaveBeenCalledTimes(2);
}, 10_000);

it('submits the recorded complete PowerShell repaint with a slow process-name reader', async () => {
  const f = terminal('codex');
  const prompt = 'PS D:\\a\\shellpuppet\\shellpuppet> ';
  const body = "Write-Output 'short'";
  const root = 9320;
  const shellPid = 8036;
  const probes: string[] = [];
  const consoleSnapshot = vi.mocked(fork).mockImplementation(() => {
    probes.push('console snapshot');
    const child = new EventEmitter() as ChildProcess;
    queueMicrotask(() => child.emit('message', { consoleProcessList: [root, shellPid] }));
    return child;
  });
  const slowReader = vi.fn(async (_pid: number, deadline: number) => {
    probes.push('shared reader');
    while (performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, Math.ceil(deadline - performance.now())));
    }
    return undefined;
  });
  vi.mocked(promisify(execFile)).mockImplementation(file => {
    probes.push('one-shot image lookup');
    const stdout = basename(file) === 'qprocess.exe' ? `SESSIONNAME ID PID IMAGE\nconsole 1 ${shellPid} pwsh.exe` : 'pwsh';
    return Object.assign(Promise.resolve({ stdout, stderr: '' }), { child: new EventEmitter() as ChildProcess });
  });
  f.owner.mockImplementation((_pid, shell, wrapped, deadline, signal, knownShell, beforeSnapshot) =>
    powerShellInputOwner(root, shell, wrapped, deadline, signal, knownShell, beforeSnapshot, slowReader));

  // Windows Node 22 CI. The 605 ms frame hides the caret. The 637 ms frame
  // addresses the delimiter and paints the complete body in the same chunk.
  await f.paint('\x1b[?25l\x1b[2J\x1b[m\x1b[H\x1b]0;Administrator: C:\\Windows\\system32\\cmd.exe\x07\x1b[?25h');
  await f.paint(prompt);
  const frames = ['\x1b[?25l', "\x1b[1;32H> \x1b[93mWrite-Output \x1b[36m'short'\x1b[?25h"];
  vi.spyOn(f.pty, 'write').mockImplementation(data => {
    f.writes.push(data);
    if (data === body) f.output(frames[0]!);
    if (data === '\r') probes.push('Enter');
  });
  const renderer = f.session['renderer'];
  const track = renderer.trackInputEcho.bind(renderer);
  const states: Array<{ state: string; x: number; y: number }> = [];
  vi.spyOn(renderer, 'trackInputEcho').mockImplementation((...args) => {
    const echo = track(...args)!;
    return { prompt: echo.prompt, read: () => {
      const state = echo.read();
      states.push({ state, ...renderer.cursor });
      const next = frames[states.length];
      if (next !== undefined) f.output(next);
      return state;
    } };
  });

  const result = await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(states).toEqual([{ state: 'partial', x: 33, y: 0 }, { state: 'complete', x: 53, y: 0 }]);
  expect(renderer.plainViewport()[0]).toBe(prompt + body);
  expect({ probes, writes: f.writes, bytes: result.inputBytes, outcome: submitOutcome(result, true) }).toEqual({
    probes: ['console snapshot', 'shared reader', 'one-shot image lookup', 'console snapshot', 'Enter'],
    writes: [body, '\r'], bytes: body.length + 1, outcome: { outcome: 'submitted' },
  });
  expect(consoleSnapshot).toHaveBeenCalledTimes(2);
}, 10_000);

it.each([
  ['unrelated text after the caret', 'Write-Outputs', '\x1b[1;32H> '],
  ['a relative caret move', 'Write-Output ', '\x1b[13D'],
  ['a changed prompt head', 'Write-Output ', '\x1b[1;1HX\x1b[1;32H> '],
  ['another row of output', 'Write-Output ', '\x1b[2;1Hmenu\x1b[1;32H> '],
])('rejects %s during a short PowerShell repaint', async (_, echo, redraw) => {
  const f = terminal('codex');
  await f.paint('PS D:\\a\\shellpuppet\\shellpuppet> ');
  const tracked = f.session['renderer'].trackInputEcho("Write-Output 'short'", true, true)!;
  await f.paint(echo + redraw);
  expect(tracked.read()).toBe('changed');
});

it('rejects unrelated ink on a wrapped continuation after a PowerShell delimiter redraw', async () => {
  const f = terminal('codex');
  const body = "Write-Output '" + 'x'.repeat(80) + "'";
  await f.paint('PS D:\\a\\shellpuppet\\shellpuppet> ');
  const tracked = f.session['renderer'].trackInputEcho(body, true, true)!;
  await f.paint(body.slice(0, -1) + 'Z\x1b[1;32H> ');
  expect(tracked.read()).toBe('changed');
});

it.each([false, true])('withholds Enter on a wrapped line without a PowerShell input owner, first paint %s', async firstPaint => {
  const f = terminal('codex');
  f.owner.mockResolvedValue(undefined);
  const prompt = 'PS D:\\' + 'directory\\'.repeat(9) + '> ';
  const command = 'example';
  await f.paint(firstPaint ? '\x1b[?9001h\x1b[?1004h' : prompt);
  vi.spyOn(f.pty, 'write').mockImplementation(value => { f.writes.push(value); f.output(value); });
  const submitting = f.session.writeWithResult(command, { submitMode: 'on' });
  if (firstPaint) {
    await new Promise(resolve => setImmediate(resolve));
    await f.paint(prompt);
  }
  expect(submitOutcome(await submitting, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  expect(f.writes).toEqual([command]);
}, 10_000);

it('requires the same PowerShell console owner when the exact shell echo is complete', async () => {
  const f = terminal('codex');
  f.owner.mockResolvedValueOnce(42).mockResolvedValueOnce(undefined);
  await f.paint('PS D:\\work> ');
  vi.spyOn(f.pty, 'write').mockImplementation(value => { f.writes.push(value); f.output(value); });
  const result = await f.session.writeWithResult('example', { submitMode: 'on' });
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  expect(f.writes).toEqual(['example']);
}, 10_000);

it('checks the foreground process for a default PowerShell prompt on Unix', async () => {
  const f = terminal('codex', 24, 'pwsh', 'linux');
  f.pty.process = '/opt/foreground-app';
  await f.paint('PS /tmp/work> ');
  vi.spyOn(f.pty, 'write').mockImplementation(value => { f.writes.push(value); f.output(value); });
  const result = await f.session.writeWithResult('example', { submitMode: 'on' });
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  expect(f.writes).toEqual(['example']);
}, 10_000);

it('hands a plain-text submit to the ruled Codex box during PowerShell startup', async () => {
  const f = terminal('codex');
  const rule = '\x1b[38;2;128;128;128m' + '─'.repeat(80) + '\x1b[0m';
  const box = (body: string) => clear + rule + '\x1b[1m›\x1b[0m ' + body + '\r\n' + rule +
    '\x1b[4;1H  GPT-6.2-Sol default · D:\\scratch\x1b[2;' + (body.length + 3) + 'H';
  await f.paint('PowerShell startup');
  vi.spyOn(f.session, 'pauseSubmit').mockImplementationOnce(() => f.paint(box('')));
  vi.spyOn(f.pty, 'write').mockImplementation(data => {
    f.writes.push(data);
    f.output(box(data === '\r' ? '' : data));
  });
  await f.session.writeWithResult('example', { submitMode: 'on' });
  expect(f.writes).toEqual(['example', '\r']);
  expect(f.owner).not.toHaveBeenCalled();
}, 10_000);

it.each([
  { body: 'example', outcome: 'withheld' },
  { body: '  /model', outcome: 'submitted' },
])('rechecks box eligibility for "$body" during the final PowerShell owner lookup', async ({ body, outcome }) => {
  const f = terminal('codex');
  await f.paint('PS D:\\work> ');
  // Keep the real anchored echo complete and vary only the independent box detector.
  const box = vi.spyOn(codex.input!.submit!, 'boxVisible').mockReturnValue(false);
  vi.spyOn(f.pty, 'write').mockImplementation(data => { f.writes.push(data); f.output(data); });
  f.owner.mockResolvedValueOnce(42).mockImplementationOnce(async (...args) => {
    await f.paint('\x1b]0;new title\x07');
    box.mockReturnValue(true);
    args[6]?.();
    return 42;
  });
  const result = await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(submitOutcome(result, true)).toMatchObject({ outcome });
  expect(f.writes).toEqual(outcome === 'submitted' ? [body, '\r'] : [body]);
  if (body.trimStart().startsWith('/')) expect(box).not.toHaveBeenCalled();
}, 10_000);

it('checks the current frame again after confirming the PowerShell console owner', async () => {
  const f = terminal('codex');
  await f.paint('PS D:\\work> ');
  vi.spyOn(f.pty, 'write').mockImplementation(value => { f.writes.push(value); f.output(value); });
  f.owner.mockResolvedValueOnce(42).mockImplementationOnce(async () => { await f.paint('\r\nordinary output'); return 42; });
  const result = await f.session.writeWithResult('example', { submitMode: 'on' });
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  expect(f.writes).toEqual(['example']);
}, 10_000);

it.each([
  { layout: 'narrower columns', prompt: 'PS D:\\work> ', body: 'x'.repeat(50), cols: 40, rows: 24 },
  { layout: 'a clipped prompt head', prompt: 'PS D:\\' + 'directory\\'.repeat(9) + '> ', body: 'example', cols: 80, rows: 1 },
])('withholds Enter after a resize to $layout during console confirmation', async ({ prompt, body, cols, rows }) => {
  const f = terminal('codex');
  await f.paint(prompt);
  const echo = f.session['renderer'].trackInputEcho(body, true);
  expect(echo?.read()).toBe('partial');
  vi.spyOn(f.pty, 'write').mockImplementation(value => { f.writes.push(value); f.output(value); });
  f.owner.mockResolvedValueOnce(42).mockImplementationOnce(async (...args) => {
    args[6]?.();
    await f.session.resize(cols, rows);
    return 42;
  });
  const result = await f.session.writeWithResult(body, { submitMode: 'on' });
  expect.soft(echo?.read()).toBe('changed');
  expect.soft(submitOutcome(result, true)).toMatchObject({ outcome: 'withheld' });
  expect(f.writes).toEqual([body]);
}, 10_000);

it.each([
  ['title before the snapshot', '\x1b]0;profile title\x07', true, 'submitted'],
  ['different line before the snapshot', '\r\nordinary output', true, 'withheld'],
  ['title after the snapshot', '\x1b]0;profile title\x07', false, 'withheld'],
] as const)('requires an exact current frame and console membership for a %s', async (_case, repaint, before, outcome) => {
  const f = terminal('codex');
  await f.paint('PS D:\\work> ');
  vi.spyOn(f.pty, 'write').mockImplementation(value => { f.writes.push(value); f.output(value); });
  f.owner.mockResolvedValueOnce(42).mockImplementationOnce(async (...args) => {
    const beforeSnapshot = args[6];
    if (!before) beforeSnapshot?.();
    await f.paint(repaint);
    if (before) beforeSnapshot?.();
    return 42;
  }).mockResolvedValue(undefined);
  const result = await f.session.writeWithResult('example', { submitMode: 'on' });
  expect(submitOutcome(result, true)).toMatchObject({ outcome });
  expect(f.writes).toEqual(outcome === 'submitted' ? ['example', '\r'] : ['example']);
}, 10_000);

it.each([
  ['cmd', 'C:\\work> ', 'codex', 'submitted'],
  ['bash', 'user@host:~/work$ ', 'codex', 'submitted'],
  ['pwsh', 'PS D:\\work> ', undefined, 'unconfirmed'],
] as const)('preserves explicit submit at the %s control prompt', async (command, prompt, agent, outcome) => {
  const f = terminal(agent, 24, command);
  await f.paint(prompt);
  vi.spyOn(f.pty, 'write').mockImplementation(value => { f.writes.push(value); f.output(value); });
  const result = await f.session.writeWithResult('example', { submitMode: 'on' });
  expect(submitOutcome(result, true)).toMatchObject({ outcome });
  expect(f.writes).toEqual(['example', '\r']);
  expect(f.owner).not.toHaveBeenCalled();
});

it.each(['before the body', 'before Enter'])('lets viewer input interrupt the console-owner check %s', async when => {
  const f = terminal('codex');
  let entered!: () => void;
  let release!: (owner: number) => void;
  const checking = new Promise<void>(resolve => { entered = resolve; });
  if (when === 'before Enter') f.owner.mockResolvedValueOnce(42);
  f.owner.mockImplementationOnce(() => { entered(); return new Promise(resolve => { release = resolve; }); });
  await f.paint('PS D:\\work> ');
  vi.spyOn(f.pty, 'write').mockImplementation(value => { f.writes.push(value); f.output(value); });
  const submit = f.session.writeWithResult('example', { submitMode: 'on' });
  await checking;
  const keys = ['\x1b', '\x03', 'person text'];
  try {
    await Promise.all(keys.map(key => f.session.write(key, { humanInput: true })));
    expect(f.writes).toEqual(when === 'before Enter' ? ['example', ...keys] : keys);
  } finally { release(42); }
  expect(submitOutcome(await submit, true)).toEqual({ outcome: 'withheld', reason: 'other-input-arrived' });
});

it('waits through a profile banner for the PowerShell prompt before writing the body', async () => {
  const f = terminal('codex');
  await f.paint('\x1b[?9001h\x1b[?1004h');
  const command = "Write-Output 'short'";
  const screens: string[] = [];
  vi.spyOn(f.pty, 'write').mockImplementation(value => {
    f.writes.push(value);
    if (value === command) {
      screens.push(f.session.getScreen());
      f.output("\x1b[93mWrite-Output \x1b[36m'short'");
    }
  });
  const submitting = f.session.writeWithResult(command, { submitMode: 'on' });
  await f.paint('Welcome to this shell\r\n');
  await new Promise(resolve => setTimeout(resolve, 60));
  await f.paint('PS D:\\work>\x1b[1C');
  expect(submitOutcome(await submitting, true)).toEqual({ outcome: 'submitted' });
  expect(screens).toEqual(['Welcome to this shell\nPS D:\\work>']);
  expect(f.writes).toEqual([command, '\r']);
}, 10_000);

it('yields to viewer text, Escape and Ctrl+C while waiting beyond a PowerShell banner', async () => {
  const f = terminal('codex');
  await f.paint('Welcome to this shell\r\n');
  const submitting = f.session.writeWithResult('example', { submitMode: 'on' });
  await new Promise(resolve => setImmediate(resolve));
  const keys = ['person text', '\x1b', '\x03'].map(key => f.session.write(key, { humanInput: true }));
  await Promise.all(keys);
  await f.paint('PS D:\\Temp\\rp> ');
  const result = await submitting;
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'other-input-arrived' });
  expect(f.writes).toEqual(['person text', '\x1b', '\x03']);
});

it('bounds a banner without an input prompt', async () => {
  const f = terminal('codex');
  await f.paint('Welcome to this shell\r\n');
  const started = performance.now();
  const result = await f.session.writeWithResult('example', { submitMode: 'on' });
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  expect(performance.now() - started).toBeLessThan(3_500);
  expect(f.writes).toEqual(['example']);
  expect(f.owner).not.toHaveBeenCalled();
}, 5_000);

it('rejects a clipped prompt head and ordinary text below a wrapped prompt', async () => {
  const prompt = 'PS D:\\' + 'directory\\'.repeat(9) + '> ';
  const clipped = terminal('codex', 1);
  await clipped.paint(prompt);
  expect(clipped.session['renderer'].trackInputEcho('example', true)).toBeUndefined();
  const f = terminal('codex');
  await f.paint(prompt);
  const echo = f.session['renderer'].trackInputEcho('example', true)!;
  await f.paint('example\r\nordinary');
  expect(echo.read()).toBe('changed');
});

it.each(['example', 'example extra'])('waits for a dim italic PowerShell prediction of %s', async prediction => {
  const f = terminal('codex');
  await f.paint('PS D:\\work> ');
  const echo = f.session['renderer'].trackInputEcho('example', true)!;
  await f.paint('\x1b[2;3m' + prediction);
  expect(echo.read()).toBe('suggestion');
});

it('requires the head of a wrapped PowerShell prompt to stay intact', async () => {
  const f = terminal('codex');
  const renderer = f.session['renderer'];
  const path = 'D:\\' + 'directory\\'.repeat(9);
  await f.paint(path + '> ');
  expect(renderer.trackInputEcho('example', true)).toBeUndefined();
  await f.paint(clear + 'PS ' + path + '> ');
  const echo = renderer.trackInputEcho('example', true)!;
  await f.paint('example\x1b[s\x1b[HXX\x1b[u');
  expect(echo.read()).toBe('changed');
});

const marginPrompt = 'PS D:\\' + 'p'.repeat(152) + '> ';
const marginBody = "Write-Output 'wrapped prompt'";
const marginRedraw = '\x1b[2;78H> \x1b[93mWrite-Output \x1b[36m\'wrapped prompt\'\x1b[?25h';

it('submits the captured right-margin PowerShell redraw after the provisional first letter', async () => {
  const f = terminal('codex');
  await f.paint(marginPrompt);
  expect(f.session['renderer'].cursor).toEqual({ x: 80, y: 1 });
  vi.spyOn(f.pty, 'write').mockImplementation(data => {
    f.writes.push(data);
    if (data === marginBody) f.output('\x1b[?25l\x1b[93m\x1b[2;80HW\x1b[?25h');
  });
  const submit = f.session.writeWithResult(marginBody, { submitMode: 'on' });
  await vi.waitFor(() => expect(f.session.getScreen()).toContain('>W'));
  expect(f.writes).toEqual([marginBody]);
  await f.paint('\x1b[?25l\x1b[m' + marginRedraw);
  expect(submitOutcome(await submit, true)).toEqual({ outcome: 'submitted' });
  expect(f.owner).toHaveBeenCalledTimes(2);
  expect(f.writes).toEqual([marginBody, '\r']);
}, 10_000);

it('requires a witnessed right-margin PowerShell redraw, exact input and an intact prompt head', async () => {
  const f = terminal('codex');
  await f.paint(marginPrompt);
  const echo = f.session['renderer'].trackInputEcho(marginBody, true, true)!;
  // Relative motion paints the same text without the native addressed delimiter.
  await f.paint('\r\x1b[77C' + marginRedraw.slice('\x1b[2;78H'.length));
  expect(echo.read()).toBe('changed');
  await f.paint('\x1b[2;78H');
  expect(echo.read()).toBe('partial');
  await f.paint(marginRedraw.slice('\x1b[2;78H'.length));
  expect(echo.read()).toBe('complete');
  await f.paint('\x1b[D');
  expect(echo.read()).not.toBe('complete');
  await f.paint(marginRedraw.replace("'wrapped prompt'", "\x1b[2;3m'wrapped prompt'"));
  expect(echo.read()).toBe('suggestion');
  await f.paint(marginRedraw + '\x1b[s\x1b[HXX\x1b[u');
  expect(echo.read()).toBe('changed');
});

it('recognises a PowerShell redraw one row below the intact anchored prompt', async () => {
  const f = terminal('codex');
  const prompt = 'PS D:\\work> ';
  await f.paint('x'.repeat(80) + '\r\n' + prompt);
  const echo = f.session['renderer'].trackInputEcho(marginBody, true, true)!;
  await f.paint('W\x1b[3;' + (prompt.length - 1) + 'H> \x1b[93m' + marginBody);
  expect(echo.read()).toBe('complete');
  await f.paint('\x1b[s\x1b[2;' + (prompt.length + 1) + 'HZ\x1b[u');
  expect(echo.read()).toBe('changed');
});

it('rejects a copied PowerShell input row without a preceding right-margin newline', async () => {
  const f = terminal('codex');
  const prompt = 'PS D:\\work> ';
  await f.paint('ordinary output\r\n' + prompt);
  const echo = f.session['renderer'].trackInputEcho(marginBody, true, true)!;
  await f.paint('W\x1b[3;' + (prompt.length - 1) + 'H> \x1b[93m' + marginBody);
  expect(echo.read()).toBe('changed');
});

it('waits for a wrapped PowerShell history suggestion and its erasure', async () => {
  const f = terminal('codex');
  const prompt = 'PS D:\\' + 'p'.repeat(106) + '> ';
  await f.paint(prompt);
  const echo = f.session['renderer'].trackInputEcho("Write-Output 'short'", true)!;
  // The suggestion occupies two rows below the caret. ConPTY then paints
  // spaces across its previous extent and restores the final input caret.
  await f.paint("\x1b[93mWrite-Output\x1b[2;3m '" + 'x'.repeat(134) + "'\x1b[2;47H");
  expect(echo.read()).toBe('suggestion');
  const repaint = '\x1b[m\x1b[2;33H> \x1b[93mWrite-Output \x1b[36m';
  await f.paint(repaint + "'sho\x1b[2;3mrt'\x1b[m" + ' '.repeat(106) + '\r\n\x1b[23X\x1b[23C');
  expect(echo.read()).toBe('suggestion');
  await f.paint(repaint + "'short'");
  expect(echo.read()).toBe('complete');
  await f.paint('\x1b[s\x1b[3;1Hmenu\x1b[u');
  expect(echo.read()).toBe('changed');
});

it('waits for the caret to return after PowerShell clears a prediction below a short prompt', async () => {
  const f = terminal('codex');
  await f.paint('PS D:\\Temp\\rp>\x1b[1C');
  const echo = f.session['renderer'].trackInputEcho("Write-Output 'short'", true)!;
  await f.paint("\x1b[93mWrite-Output \x1b[97;2;3m'" + 'x'.repeat(150) + "'\x1b[1;29H");
  expect(echo.read()).toBe('suggestion');
  // A partial erasure leaves the prediction only on the wrapped rows.
  await f.paint("\x1b[m\x1b[91m\x1b[1;14H> \x1b[93mWrite-Output \x1b[36m's" + ' '.repeat(50) +
    '\x1b[97;2;3m' + 'x'.repeat(99) + "'");
  expect(echo.read()).toBe('suggestion');
  // PSReadLine fills the rest of the first row in the string colour and
  // the second row in the default colour before erasing the last 20 cells.
  await f.paint("\x1b[m\x1b[1;14H> \x1b[93mWrite-Output \x1b[36m'short'" + ' '.repeat(45) +
    '\x1b[m' + ' '.repeat(80) + '\r\n\x1b[20X\x1b[20C');
  expect(f.session['renderer'].cursor).toEqual({ x: 20, y: 2 });
  expect(echo.read()).toBe('partial');
  await f.paint('\x1b[1;36H');
  expect(echo.read()).toBe('complete');
  // ConPTY can also erase with CRLF, removing the soft-wrap markers.
  await f.paint('\x1b[m\r\n' + ' '.repeat(80) + '\r\n\x1b[20X\x1b[1;36H');
  expect(echo.read()).toBe('complete');
  await f.paint('\x1b[2;1H\x1b[7m \x1b[m\x1b[1;36H');
  expect(echo.read()).toBe('changed');
  await f.paint('\x1b[2;1Hmenu\x1b[1;36H');
  expect(echo.read()).toBe('changed');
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

it('waits for the caret to reach the end of an already painted shell echo', async () => {
  const f = terminal('codex');
  await f.paint('› work ');
  const body = "Set-Content glyph.txt 'ok'";
  const echo = f.session['renderer'].trackInputEcho(body)!;
  const behind = body.length - 1;
  await f.paint(body + `\x1b[${behind}D`);
  expect(echo.read()).toBe('partial');
  await f.paint(`\x1b[${behind}C`);
  expect(echo.read()).toBe('complete');
  await f.paint(` menu\x1b[${behind + 5}D`);
  expect(echo.read()).toBe('changed');
});

it('withholds Enter as line-not-seen while PowerShell keeps repainting a history suggestion', async () => {
  const f = terminal('codex');
  const body = "Set-Content glyph.txt 'ok'";
  await f.paint('review> ');
  vi.spyOn(f.pty, 'write').mockImplementation(data => {
    f.writes.push(data);
    if (data === body) f.output("S\x1b[2;3met-Content paste.txt 'ok'\x1b[m\x1b[1;9H");
  });
  const renderer = f.session['renderer'];
  const track = renderer.trackInputEcho.bind(renderer);
  let reads = 0;
  vi.spyOn(renderer, 'trackInputEcho').mockImplementation((...args) => {
    const echo = track(...args)!;
    return { prompt: echo.prompt, read: () => {
      const state = echo.read();
      f.output(`\x1b[1;9H\x1b[2;3met-Content paste${++reads % 2}.txt 'ok'\x1b[m\x1b[1;9H`);
      return state;
    } };
  });
  const result = await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual([body]);
  expect(reads).toBeGreaterThan(1);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
}, 10_000);

it('waits for PowerShell to replace its history suggestion and finish painting the command', async () => {
  const f = terminal('codex');
  await f.paint('› work ');
  const body = "Set-Content glyph.txt 'ok'";
  // PSReadLine suggests the previous command after the first S. ConPTY can
  // deliver the suggestion, its erasure and the final quote in separate frames.
  const frames = [
    "S\x1b[2;3met-Content paste.txt 'ok'\x1b[1;9H",
    // Even an exact suggestion is still a prediction while the caret is being repositioned.
    "\x1b[1;9Het-Content glyph.txt 'ok'",
    "\x1b[m\x1b[1;8HSet-Content glyph.txt 'ok \x1b[?25l",
    '\x1b[1;8H' + body + '\x1b[?25h',
  ];
  vi.spyOn(f.pty, 'write').mockImplementation(data => {
    f.writes.push(data);
    if (data === body) f.output(frames[0]!);
  });
  const renderer = f.session['renderer'];
  const track = renderer.trackInputEcho.bind(renderer);
  const states: string[] = [];
  vi.spyOn(renderer, 'trackInputEcho').mockImplementation((...args) => {
    const echo = track(...args)!;
    return { prompt: echo.prompt, read: () => {
      const state = echo.read();
      states.push(state);
      // Release each repaint only after the submit loop has examined its predecessor.
      const next = frames[states.length];
      if (next !== undefined) f.output(next);
      return state;
    } };
  });
  const result = await f.session.writeWithResult(body, { submitMode: 'on' });
  expect({ states, writes: f.writes, outcome: submitOutcome(result, true) }).toEqual({
    states: ['suggestion', 'suggestion', 'partial', 'complete'], writes: [body, '\r'], outcome: { outcome: 'submitted' },
  });
}, 10_000);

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

it('keeps a queued terminal report ahead of a viewer frame after the daemon Enter', async () => {
  const f = terminal('codex', 24, 'codex');
  await f.paint(idleEditor);
  let sent!: () => void;
  const entered = new Promise<void>(resolve => { sent = resolve; });
  vi.spyOn(f.pty, 'write').mockImplementation(data => {
    f.writes.push(data);
    if (data === 'fresh line') f.output(editor(data));
    if (data === '\r') sent();
  });
  const submitting = f.session.writeWithResult('fresh line', { submitMode: 'on' });
  await entered;
  const report = f.session.write('\x1b[I', { terminalReport: true });
  const viewer = f.session.write('z', { humanInput: true });
  const [result] = await Promise.all([submitting, report, viewer]);
  expect(result.submitRetried).toBe(false);
  expect(f.writes).toEqual(['fresh line', '\r', '\x1b[I', 'z']);
}, 10_000);

it.each([32, 2050])('immediately delivers a %i-character bracketed paste and following viewer keys', async size => {
  const f = terminal('codex', 24, 'codex');
  await f.paint('\x1b[?2004h' + idleEditor);
  let sent!: () => void;
  const entered = new Promise<void>(resolve => { sent = resolve; });
  vi.spyOn(f.pty, 'write').mockImplementation(data => {
    f.writes.push(data);
    if (f.writes.length === 1) f.output(editor(data));
    if (f.writes.length === 2 && data === '\r') { f.output(idleEditor); sent(); }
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
