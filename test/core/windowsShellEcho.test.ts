import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { powerShellInputOwner } from '../../src/core/powerShellInputOwner.js';
import { submitOutcome } from '../../src/core/session.js';
import { recordedSession } from '../integration/recorded-nudge.js';

const prompt = 'PS D:\\a\\shellpuppet\\shellpuppet> ';
const screen = [prompt + "Write-Output 'short'", 'short', prompt + '& $env:SP_TEST_PWSH_SETUP', 'None', prompt].join('\r\n');
const value = 'x'.repeat(134);
const body = "Write-Output ('" + value + "').Length";
const start = '\x1b[5;34H';
const colour = '\x1b[0m\x1b[93mWrite-Output\x1b[0m\x1b[39;49m \x1b[0m\x1b[37m(\x1b[0m\x1b[36m' +
  "'" + value + "'\x1b[0m\x1b[37m).";
const reset = '\x1b[0m', normal = '\x1b[39;49m', show = '\x1b[?25h', hide = '\x1b[?25l';

// The first surviving frame already has the echo through the dot. Reconstruct
// that prefix, then preserve all 40 output chunks, including the split redraws.
const prefix = body.slice(0, -6);
const frames = [
  '\x1b[7;26H', show, hide,
  start + colour + 'L', normal, reset, '\x1b[7;27H', show, hide,
  start, colour + 'Le', normal, reset, '\x1b[7;28H', show, hide,
  start, colour + 'Len', normal, reset + '\x1b[7;29H' + show, hide,
  start, colour + 'Leng', normal, reset, '\x1b[7;30H', show, hide,
  start, colour + 'Lengt', normal, reset, '\x1b[7;31H', show, hide,
  start + colour + 'Length', normal, reset, '\x1b[7;32H', show,
];

async function powerShell(initial = screen) {
  const owner = vi.fn<typeof powerShellInputOwner>().mockResolvedValue(2760);
  const f = recordedSession('codex', { cols: 80, rows: 24, command: 'pwsh', shell: true },
    { platform: 'win32', powerShellInputOwner: owner });
  const renderer = f.session['renderer'];
  f.bytes(initial);
  await renderer.flush();
  return { ...f, owner, renderer };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('waits to type until the first PowerShell prompt and submits the owned echo once', async () => {
  const f = await powerShell('\x1b[?7l\x1b[?7h');
  const command = "Write-Output 'short'";
  f.observed.write = data => { if (data === command) f.bytes(data); };
  vi.useFakeTimers();
  const pending = f.session.writeWithResult(command, { submitMode: 'on' });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.writes).toEqual([]);
  expect(f.owner).not.toHaveBeenCalled();
  f.bytes(prompt);
  await vi.advanceTimersByTimeAsync(1_000);
  const result = await pending;
  expect(submitOutcome(result, true)).toEqual({ outcome: 'submitted' });
  expect(f.owner).toHaveBeenCalledTimes(2);
  expect(f.writes).toEqual([command, '\r']);
});

it('keeps the whole command but withholds Enter if the first PowerShell prompt is late', async () => {
  const f = await powerShell('\x1b[?7l\x1b[?7h');
  const command = "Write-Output 'short'";
  vi.useFakeTimers();
  const settled = vi.fn();
  const pending = f.session.writeWithResult(command, { submitMode: 'on' })
    .then(result => { settled(); return result; });
  await vi.advanceTimersByTimeAsync(1_999);
  expect(f.writes).toEqual([]);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledOnce();
  const result = await pending;
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  expect(result.message).toContain('Enter was not sent');
  expect(result.inputBytes).toBe(command.length);
  expect(f.writes).toEqual([command]);
  expect(f.owner).not.toHaveBeenCalled();
  f.bytes(prompt + command);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(f.session.getScreen()).toContain(prompt + command);
  expect(f.writes).toEqual([command]);
});

it.each([3_157, 4_544])('allows %i ms for each PowerShell owner check without using up the echo wait', async ms => {
  const f = await powerShell(prompt + '\x1b[?1004h');
  const command = "Write-Output 'short'";
  vi.useFakeTimers();
  const budgets: number[] = [];
  f.owner.mockImplementation((_pid, _shell, _wrapped, deadline: number) => {
    budgets.push(deadline - performance.now());
    return new Promise(resolve => setTimeout(() => resolve(2760), ms));
  });
  f.observed.write = data => { if (data === command) setTimeout(() => f.bytes(command), 1_850); };
  const pending = f.session.writeWithResult(command, { submitMode: 'on' });
  await vi.advanceTimersByTimeAsync(2 * ms + 2_000);
  const result = await pending;
  expect({ budgets, writes: f.writes, bytes: result.inputBytes, ...submitOutcome(result, true) }).toEqual({
    budgets: [10_000, 10_000], writes: [command, '\r'], bytes: 21, outcome: 'submitted',
  });
});

it('starts the two-second echo wait after a late prompt and a slow candidate check', async () => {
  const f = await powerShell('\x1b[?7l\x1b[?7h');
  vi.useFakeTimers();
  f.owner.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(2760), 4_544)));
  const settled = vi.fn();
  const pending = f.session.writeWithResult(body, { submitMode: 'on' })
    .then(result => { settled(submitOutcome(result, true)); });
  await vi.advanceTimersByTimeAsync(1_825);
  f.bytes(prompt);
  await vi.advanceTimersByTimeAsync(25 + 4_544);
  expect(f.writes).toEqual([body]);
  await vi.advanceTimersByTimeAsync(1_999);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledExactlyOnceWith({ outcome: 'withheld', reason: 'shell-echo-timeout' });
  await pending;
  expect(f.writes).toEqual([body]);
});

it.each(['a mode switch and title', 'a resize', 'a redrawn prompt'])(
  'takes a fresh PowerShell candidate after %s during the first lookup', async change => {
    const f = await powerShell(prompt);
    const anchors = vi.spyOn(f.renderer, 'trackInputEcho');
    vi.useFakeTimers();
    // The obsolete lookup eventually returns a different PID.
    f.owner.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(1234), 8_000)));
    f.observed.write = data => { if (data === body) f.bytes(body); };
    const pending = f.session.writeWithResult(body, { submitMode: 'on' });
    await vi.advanceTimersByTimeAsync(4_544);
    expect(f.writes).toEqual([]);
    if (change === 'a resize') await f.session.resize(72, 24);
    else if (change === 'a redrawn prompt') f.bytes('\r\nPS D:\\new> ');
    else {
      f.bytes('\x1b[?1004h');
      f.bytes('\x1b]0;PowerShell\x07');
    }
    await vi.advanceTimersByTimeAsync(4_000);
    const result = await pending;
    expect({ ...submitOutcome(result, true), writes: f.writes }).toEqual({ outcome: 'submitted', writes: [body, '\r'] });
    expect(anchors).toHaveBeenCalledTimes(2);
    expect(f.owner.mock.calls.map(call => call[5])).toEqual([undefined, undefined, 2760]);
    expect(f.owner.mock.calls[1]![3]).toBe(10_000);
  });

it('uses the remaining prompt time while PowerShell keeps printing after a candidate disappears', async () => {
  const f = await powerShell('\x1b[?1004h');
  vi.useFakeTimers();
  f.owner.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(2760), 8_000)));
  const settled = vi.fn();
  const pending = f.session.writeWithResult(body, { submitMode: 'on' }).then(result => {
    settled(submitOutcome(result, true));
  });
  await vi.advanceTimersByTimeAsync(475);
  f.bytes(prompt);
  await vi.advanceTimersByTimeAsync(25 + 4_544);
  expect(f.owner).toHaveBeenCalledOnce();
  f.bytes('\r\nloading');
  const output = setInterval(() => f.bytes('.'), 40);
  await vi.advanceTimersByTimeAsync(1_499);
  expect(settled).not.toHaveBeenCalled();
  expect(f.writes).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledExactlyOnceWith({ outcome: 'withheld', reason: 'line-not-seen' });
  clearInterval(output);
  await pending;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(f.writes).toEqual([body]);
  expect(f.owner).toHaveBeenCalledOnce();
});

it('samples the echo and confirms the owner again after output during the final console snapshot', async () => {
  const f = await powerShell(prompt);
  vi.useFakeTimers();
  f.observed.write = data => { if (data === body) f.bytes(body); };
  f.owner.mockResolvedValueOnce(2760).mockImplementationOnce((...args) => {
    args[6]?.();
    return new Promise(resolve => setTimeout(() => resolve(2760), 8_000));
  });
  const pending = f.session.writeWithResult(body, { submitMode: 'on' });
  await vi.advanceTimersByTimeAsync(4_544);
  expect(f.writes).toEqual([body]);
  f.bytes(hide + '\x1b]0;PowerShell\x07');
  await vi.advanceTimersByTimeAsync(300);
  expect(f.owner).toHaveBeenCalledTimes(2);
  expect(f.writes).toEqual([body]);
  f.bytes(show);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(submitOutcome(await pending, true)).toEqual({ outcome: 'submitted' });
  expect(f.writes).toEqual([body, '\r']);
  expect(f.owner.mock.calls.map(call => call[5])).toEqual([undefined, 2760, 2760]);
});

for (const phase of ['before typing', 'before Enter']) {
  async function slowOwner() {
    const f = await powerShell(prompt);
    const command = "Write-Output 'short'";
    vi.useFakeTimers();
    if (phase === 'before Enter') f.owner.mockResolvedValueOnce(2760);
    let probe: AbortSignal | undefined;
    f.owner.mockImplementation((_pid, _shell, _wrapped, _deadline, signal, _known, beforeSnapshot) => {
      probe = signal;
      beforeSnapshot?.();
      return new Promise(resolve => setTimeout(() => resolve(2760), 10_001));
    });
    f.observed.write = data => { if (data === command) f.bytes(command); };
    const request = new AbortController();
    const settled = vi.fn();
    const pending = f.session.writeWithResult(command, { submitMode: 'on', signal: request.signal })
      .then(result => { settled(submitOutcome(result, true)); return result; });
    await vi.advanceTimersByTimeAsync(0);
    return { ...f, request, command, probe, settled, pending };
  }

  it('withholds Enter at the PowerShell owner deadline ' + phase, async () => {
    const f = await slowOwner();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(f.settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.settled).toHaveBeenCalledExactlyOnceWith({ outcome: 'withheld', reason: 'shell-owner-timeout' });
    expect((await f.pending).message).toContain('could not be checked in time');
    expect(f.probe?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.writes).toEqual([f.command]);
  });

  it('shares the PowerShell owner deadline across continuous title updates ' + phase, async () => {
    const f = await slowOwner();
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(3_000);
      f.bytes('\x1b]0;PowerShell\x07');
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(999);
    expect(f.settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.settled).toHaveBeenCalledExactlyOnceWith({ outcome: 'withheld', reason: 'shell-owner-timeout' });
    expect(f.owner.mock.calls.slice(-4).map(call => call[3])).toEqual([10_000, 10_000, 10_000, 10_000]);
    await f.pending;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.writes).toEqual([f.command]);
  });

  it.each(['viewer', 'binary input', 'writer', 'writer during a repaint', 'cancellation'])(
    'interrupts the PowerShell check ' + phase + ' immediately on %s', async cause => {
      const f = await slowOwner();
      await vi.advanceTimersByTimeAsync(4_544);
      expect(f.settled).not.toHaveBeenCalled();
      if (cause === 'cancellation') f.request.abort();
      if (cause === 'writer during a repaint') f.bytes('\x1b]0;PowerShell\x07');
      const writing = cause !== 'cancellation';
      const key = cause === 'binary input' ? f.session.writeBinary(Buffer.from('!')) :
        writing ? f.session.write('!', { humanInput: cause === 'viewer' }) : undefined;
      await vi.advanceTimersByTimeAsync(0);
      const reason = writing ? 'other-input-arrived' : 'request-cancelled';
      expect(f.settled).toHaveBeenCalledExactlyOnceWith({ outcome: 'withheld', reason });
      expect(f.probe?.aborted).toBe(true);
      await key;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(f.writes).toEqual([...(phase === 'before Enter' ? [f.command] : []), ...(writing ? ['!'] : [])]);
    });

  it('releases the PowerShell check on exit ' + phase, async () => {
    const f = await slowOwner();
    const failure = vi.fn();
    const done = f.pending.catch(failure);
    await vi.advanceTimersByTimeAsync(4_544);
    f.exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(failure).toHaveBeenCalledOnce();
    expect(f.probe?.aborted).toBe(true);
    await done;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.writes).toEqual(phase === 'before Enter' ? [f.command] : []);
  });

  if (phase === 'before Enter') it('discards the owner sample when the echoed line changes', async () => {
    const f = await slowOwner();
    await vi.advanceTimersByTimeAsync(4_544);
    f.bytes('\r\nchanged');
    expect(f.probe?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.settled).toHaveBeenCalledExactlyOnceWith({ outcome: 'withheld', reason: 'line-not-seen' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(submitOutcome(await f.pending, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
    expect(f.owner).toHaveBeenCalledTimes(2);
    expect(f.writes).toEqual([f.command]);
  });
}

it('keeps the mail queue limit while a PowerShell owner lookup occupies the input slot', async () => {
  const f = await powerShell(prompt);
  vi.useFakeTimers();
  f.owner.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(2760), 4_544)));
  f.observed.write = data => { if (data === body) f.bytes(body); };
  const pending = f.session.writeWithResult(body, { submitMode: 'on' });
  await vi.advanceTimersByTimeAsync(0);
  const mail = vi.fn();
  const observation = f.session.deliverMailNudge(null, Date.now).then(mail);
  await vi.advanceTimersByTimeAsync(1_499);
  expect(mail).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(mail).toHaveBeenCalledExactlyOnceWith({ outcome: 'wait', reason: 'input-queue' });
  await observation;
  expect(f.writes).toEqual([]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(submitOutcome(await pending, true)).toEqual({ outcome: 'submitted' });
  expect(f.writes).toEqual([body, '\r']);
});

it('keeps a complete old echo partial when PowerShell addresses the first input cell', async () => {
  const f = await powerShell();
  const echo = f.renderer.trackInputEcho(body, true, true)!;
  f.bytes(body);
  await f.renderer.flush();
  expect(echo.read()).toBe('complete');
  f.bytes(start);
  await f.renderer.flush();
  expect(f.renderer.cursor).toEqual({ x: 33, y: 4 });
  expect(echo.read()).toBe('partial');
});

it('recognises each partial PowerShell redraw until the complete three-row command appears', async () => {
  const f = await powerShell();
  const echo = f.renderer.trackInputEcho(body, true, true)!;
  f.bytes(prefix);
  const states = [];
  for (const frame of frames) {
    f.bytes(frame);
    await f.renderer.flush();
    states.push(echo.read());
  }
  expect(f.renderer.cursor).toEqual({ x: 31, y: 6 });
  expect(states).toEqual(frames.map((_, i) => i < 35 ? 'partial' : 'complete'));
});

it.each([
  ['a different prompt', '\x1b[5;1HX' + start],
  ['different text on the middle row', '\x1b[6;45HZ' + start],
  ['extra text on the last row', '\x1b[7;26HZ' + start],
  ['another line below the echo', '\x1b[8;1Hmenu' + start],
  ['an address inside the body', '\x1b[5;35H'],
  ['relative motion to the same cell', '\x1b[2A\x1b[8C'],
])('rejects a wrapped PowerShell redraw with %s', async (_, change) => {
  const f = await powerShell();
  const echo = f.renderer.trackInputEcho(body, true, true)!;
  f.bytes(prefix + change);
  await f.renderer.flush();
  expect(echo.read()).toBe('changed');
});

async function submitAfterReads(f: Awaited<ReturnType<typeof powerShell>>, command: string, ...paints: (() => void)[]) {
  // Let the session sample the lone cursor address before the next paint.
  const track = f.renderer.trackInputEcho.bind(f.renderer);
  const states: string[] = [];
  vi.spyOn(f.renderer, 'trackInputEcho').mockImplementation((...args) => {
    const echo = track(...args)!;
    const read = echo.read;
    vi.spyOn(echo, 'read').mockImplementation(() => {
      const state = read();
      states.push(state);
      paints[states.length - 1]?.();
      return state;
    });
    return echo;
  });
  vi.useFakeTimers();
  const submitting = f.session.writeWithResult(command, { submitMode: 'on' });
  await vi.advanceTimersByTimeAsync(10_000);
  const result = await submitting;
  return { states, writes: f.writes, bytes: result.inputBytes, ...submitOutcome(result, true) };
}

function submitRedraw(f: Awaited<ReturnType<typeof powerShell>>, repaint: () => void) {
  f.observed.write = data => {
    if (data !== body) return;
    f.bytes(prefix);
    frames.slice(0, 10).forEach(f.bytes);
  };
  return submitAfterReads(f, body, repaint);
}

const customPrompt = '› work ';
const glyphCommand = "Set-Content glyph.txt 'ok'";
const inputStart = '\x1b[1;8H';

it('waits for a split repaint at a custom PowerShell prompt', async () => {
  const f = await powerShell(customPrompt);
  // Windows, Node 22. The last redraw starts with a separate cursor address
  // while the entire command except the closing quote is still on screen.
  const paint = '\x1b[0m\x1b[93mSet-Content\x1b[0m\x1b[39;49m \x1b[0m\x1b[37mglyph.txt\x1b[0m\x1b[39;49m \x1b[0m\x1b[36m';
  f.observed.write = data => {
    if (data === glyphCommand) f.bytes(hide + inputStart + paint + "'ok" + normal + reset + '\x1b[1;33H' + show);
  };
  const result = await submitAfterReads(f, glyphCommand,
    () => f.bytes(hide + inputStart),
    () => f.bytes(paint + "'ok'" + normal + reset + '\x1b[1;34H' + show));
  expect(f.session.getScreen()).toBe(customPrompt + glyphCommand);
  expect(result).toEqual({
    states: ['partial', 'partial', 'complete'], writes: [glyphCommand, '\r'], bytes: glyphCommand.length + 1, outcome: 'submitted',
  });
  expect(f.owner).toHaveBeenCalledTimes(2);
});

it('does not confirm a custom PowerShell echo while the caret stays hidden', async () => {
  const f = await powerShell(customPrompt);
  f.observed.write = data => { if (data === glyphCommand) f.bytes(hide + glyphCommand); };
  const result = await submitAfterReads(f, glyphCommand);
  expect(result).toMatchObject({
    writes: [glyphCommand], bytes: glyphCommand.length, outcome: 'withheld', reason: 'shell-echo-timeout',
  });
  expect(f.owner).toHaveBeenCalledOnce();
});

it('submits at a custom PowerShell prompt that hid the caret before typing', async () => {
  const f = await powerShell(hide + customPrompt);
  f.observed.write = data => { if (data === glyphCommand) f.bytes(glyphCommand); };
  const result = await submitAfterReads(f, glyphCommand);
  expect(result).toMatchObject({ writes: [glyphCommand, '\r'], outcome: 'submitted' });
  expect(f.owner).toHaveBeenCalledTimes(2);
});

it('rejects a caret moved into a custom prompt that ends like the default one', async () => {
  const f = await powerShell('work> ');
  const echo = f.renderer.trackInputEcho(glyphCommand, true, true)!;
  f.bytes(glyphCommand + '\x1b[1;5H');
  await f.renderer.flush();
  expect(echo.read()).toBe('changed');
});

it('waits through a late suggestion and a three-part repaint of a custom PowerShell line', async () => {
  const f = await powerShell(customPrompt);
  f.observed.write = data => {
    if (data !== glyphCommand) return;
    setTimeout(() => f.bytes(hide + glyphCommand), 900);
    setTimeout(() => f.bytes("\x1b[2;3m # previous\x1b[m" + inputStart + show), 1_100);
    setTimeout(() => f.bytes(hide + inputStart + 'Set-'), 1_300);
    setTimeout(() => f.bytes('Content glyph.txt '), 1_500);
    setTimeout(() => f.bytes("'ok'\x1b[K" + inputStart), 1_700);
    setTimeout(() => f.bytes('\x1b[1;34H' + show), 1_850);
  };
  vi.useFakeTimers();
  const pending = f.session.writeWithResult(glyphCommand, { submitMode: 'on' });
  await vi.advanceTimersByTimeAsync(1_800);
  expect(f.writes).toEqual([glyphCommand]);
  expect(f.owner).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(submitOutcome(await pending, true)).toEqual({ outcome: 'submitted' });
  expect(f.writes).toEqual([glyphCommand, '\r']);
  expect(f.owner).toHaveBeenCalledTimes(2);
});

it.each([
  ['a different prefix', 'Set-Contents' + inputStart],
  ['a changed prompt', 'Set-\x1b[1;1HX' + inputStart],
  ['more text after the command', glyphCommand + '!' + inputStart],
  ['a prediction list', glyphCommand + '\x1b[s\r\n  [History]\r\n  > Set-Content paste.txt\x1b[u'],
])('rejects %s during a custom PowerShell repaint', async (_, paint) => {
  const f = await powerShell(customPrompt);
  f.observed.write = data => { if (data === glyphCommand) f.bytes(paint); };
  const result = await submitAfterReads(f, glyphCommand, () => f.bytes('\x1b[H\x1b[J' + customPrompt + glyphCommand));
  expect(result).toMatchObject({
    states: ['changed'], writes: [glyphCommand], bytes: glyphCommand.length, outcome: 'withheld', reason: 'line-not-seen',
  });
  expect(f.owner).toHaveBeenCalledOnce();
});

it('never moves a custom prompt to a default PowerShell delimiter on another row', async () => {
  const f = await powerShell('x'.repeat(80) + '\r\n' + customPrompt);
  const echo = f.renderer.trackInputEcho(glyphCommand, true, true)!;
  f.bytes('S\x1b[3;6H> \x1b[93m' + glyphCommand);
  await f.renderer.flush();
  expect(echo.read()).toBe('changed');
});

// The two recordings differ only in chunk boundaries. The directory in the
// anchor has the same width as the original. Both reads land just before '> '.
const redraw = JSON.parse(readFileSync(new URL('../fixtures/pwsh-redraw.json', import.meta.url), 'utf8')) as {
  anchor: string; command: string; chunks: string[][];
};
it.each(redraw.chunks.map(chunks => ({ chunks, count: chunks.length })))(
  'waits for the delimiter and final quote when PowerShell redraws in $count chunks', async ({ chunks }) => {
    const f = await powerShell(redraw.anchor);
    const mismatches = vi.fn();
    f.renderer['echoMismatch'] = mismatches;
    const result = await submitAfterReads(f, redraw.command, () => chunks.slice(0, -1).forEach(f.bytes), () => {
      expect(f.renderer.cursor).toEqual({ x: 46, y: 0 });
      f.bytes(chunks.at(-1)!);
    });
    expect({ ...result, mismatches: mismatches.mock.calls }).toEqual({
      states: ['partial', 'suggestion', 'complete'], writes: [redraw.command, '\r'], bytes: 21, outcome: 'submitted',
      mismatches: [],
    });
    expect(f.owner).toHaveBeenCalledTimes(2);
  });

it('confirms ownership after PowerShell shows the caret at the end of a wrapped prompt repaint', async () => {
  // Milliseconds since the body write, rounded to the nearest millisecond.
  // The paths in the anchor keep their original widths.
  const { anchor, command, chunks } = JSON.parse(readFileSync(
    new URL('../fixtures/pwsh-wrapped-prompt.json', import.meta.url), 'utf8')) as {
    anchor: string; command: string; chunks: [number, string][];
  };
  const f = await powerShell(anchor);
  vi.useFakeTimers();
  let chunk = 226;
  f.observed.write = data => {
    if (data !== command) return;
    for (const [ms, vt] of chunks) setTimeout(() => { chunk++; f.bytes(vt); }, ms);
  };
  const snapshots: number[] = [];
  f.owner.mockResolvedValueOnce(2760).mockImplementation(
    (_pid, _shell, _wrapped, deadline, _signal, _known, beforeSnapshot) => {
      snapshots.push(chunk);
      beforeSnapshot?.();
      const remaining = deadline - performance.now();
      return new Promise(resolve => setTimeout(() => resolve(remaining > 448 ? 2760 : undefined), Math.min(448, remaining)));
    });
  const pending = f.session.writeWithResult(command, { submitMode: 'on' });
  await vi.advanceTimersByTimeAsync(1_410);
  expect(chunk).toBe(378);
  expect(f.renderer.cursor).toEqual({ x: 14, y: 13 });
  expect(f.session['cursorHidden']).toBe(true);
  expect(f.writes).toEqual([command]);
  await vi.advanceTimersByTimeAsync(10_000);
  const result = await pending;
  expect({ snapshots, writes: f.writes, bytes: result.inputBytes, ...submitOutcome(result, true) }).toEqual({
    snapshots: [381], writes: [command, '\r'], bytes: 30, outcome: 'submitted',
  });
});

it('holds a complete PowerShell line to the echo deadline if the caret stays hidden', async () => {
  const f = await powerShell();
  f.observed.write = data => { if (data === body) f.bytes(hide + start + body); };
  vi.useFakeTimers();
  const settled = vi.fn();
  const pending = f.session.writeWithResult(body, { submitMode: 'on' })
    .then(result => { settled(submitOutcome(result, true)); });
  await vi.advanceTimersByTimeAsync(1_999);
  expect(settled).not.toHaveBeenCalled();
  expect(f.owner).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledExactlyOnceWith({ outcome: 'withheld', reason: 'shell-echo-timeout' });
  await pending;
  f.bytes(show);
  await vi.advanceTimersByTimeAsync(100);
  expect(f.writes).toEqual([body]);
});

it.each(['extra text', 'viewer input', 'another owner', 'a question'])(
  'withholds Enter when the PowerShell caret returns after %s', async change => {
    const f = await powerShell();
    if (change === 'another owner') f.owner.mockResolvedValueOnce(2760).mockResolvedValueOnce(2761);
    f.observed.write = data => { if (data === body) f.bytes(hide + start + body); };
    vi.useFakeTimers();
    const pending = f.session.writeWithResult(body, { submitMode: 'on' });
    await vi.advanceTimersByTimeAsync(100);
    expect(f.writes).toEqual([body]);
    if (change === 'extra text') f.bytes('!');
    if (change === 'a question') f.bytes('\r\nFolder access\r\nTrust this folder?\r\n› 1. Trust and continue' +
      '\r\n  2. Back to Agent Command Center\r\npress enter to continue, esc back');
    const viewer = change === 'viewer input' ? f.session.write('!', { humanInput: true }) : undefined;
    f.bytes(show);
    await vi.advanceTimersByTimeAsync(10_000);
    await viewer;
    expect(submitOutcome(await pending, true).outcome).toBe('withheld');
    expect(f.writes).toEqual(change === 'viewer input' ? [body, '!'] : [body]);
  });

it('submits once when the caret returns to the input start before the wrapped echo is repainted', async () => {
  const f = await powerShell();
  const result = await submitRedraw(f, () => frames.slice(10).forEach(f.bytes));
  expect(f.session.getScreen().replaceAll('\n', '')).toBe(screen.replaceAll('\r\n', '') + body);
  expect(result).toEqual({
    states: ['partial', 'complete'], writes: [body, '\r'], bytes: 159, outcome: 'submitted',
  });
  expect(f.owner).toHaveBeenCalledTimes(2);
});

it('keeps a three-row Set-Location echo while PowerShell moves from the input to the delimiter', async () => {
  const path = "'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\shellpuppet-test-pJZrXS\\.\\" + 'wrapped-prompt-'.repeat(5) + "'";
  const command = 'Set-Location -LiteralPath ' + path;
  const anchor = screen + body + '\r\n134\r\n' + prompt;
  const f = await powerShell(anchor);
  const input = '\x1b[9;34H';
  const paint = '\x1b[0m\x1b[93mSet-Location\x1b[0m\x1b[39;49m \x1b[0m\x1b[90m-LiteralPath\x1b[0m\x1b[39;49m \x1b[0m\x1b[36m';
  const through = (missing: number) => paint + path.slice(0, -missing);
  // The first retained address is at column 30 on the third row. Rebuild
  // the preceding prefix there, then play all 40 chunks in order.
  const chunks = [
    normal + reset + '\x1b[11;30H' + show + hide, input, through(9),
    normal + reset + '\x1b[11;31H' + show, hide,
    input + through(8) + normal + reset + '\x1b[11;32H' + show, hide,
    input, through(7), normal, reset, '\x1b[11;33H', show, hide,
    input, through(6), normal, reset + '\x1b[11;34H', show, hide,
    input, through(5), normal, reset + '\x1b[11;35H' + show, hide,
    input, through(4) + normal + reset + '\x1b[11;36H' + show, hide,
    input, through(3), normal + reset + '\x1b[11;37H' + show,
    hide + input + through(2) + normal + reset + '\x1b[11;38H' + show +
      hide + input + through(1) + normal + reset + '\x1b[11;39H' + show,
    hide, input, '\x1b[9;32H', normal + '> ' + reset + paint + path, normal, reset, '\x1b[11;40H', show,
  ];
  f.observed.write = data => { if (data === command) f.bytes(command.slice(0, -10)); };
  const cuts = [2, 8, 15, 21, 26, 29, 34, 35, 40];
  const mismatches = vi.fn();
  f.renderer['echoMismatch'] = mismatches;
  const result = await submitAfterReads(f, command, ...cuts.map((cut, i) => () => {
    chunks.slice(cuts[i - 1] ?? 0, cut).forEach(f.bytes);
  }));
  expect({ ...result, mismatches: mismatches.mock.calls }).toEqual({
    states: [...cuts.map(() => 'partial'), 'complete'], writes: [command, '\r'], bytes: 167, outcome: 'submitted',
    mismatches: [],
  });
  expect(f.renderer.cursor).toEqual({ x: 39, y: 10 });
  expect(f.owner).toHaveBeenCalledTimes(2);
});

it.each([
  ['delimiter', '\x1b[5;32H', '> '],
  ['input', start, ''],
])('keeps the wrapped prefix at every split of a repaint from the %s', async (_, address, delimiter) => {
  const f = await powerShell();
  const echo = f.renderer.trackInputEcho(body, true, true)!;
  vi.useFakeTimers();
  f.bytes(prefix);
  for (const part of [address, ...delimiter, ...prefix]) {
    f.bytes(part);
    await vi.advanceTimersByTimeAsync(1);
    await f.renderer.flush();
    expect(echo.read(), JSON.stringify(f.renderer.cursor)).toBe('partial');
  }
  f.bytes(body.slice(prefix.length));
  await vi.advanceTimersByTimeAsync(1);
  await f.renderer.flush();
  expect(echo.read()).toBe('complete');
});

it('waits at the addressed delimiter before the first letter appears', async () => {
  const f = await powerShell(screen.trimEnd() + '\x1b[C');
  const echo = f.renderer.trackInputEcho(body, true, true)!;
  f.bytes('\x1b[5;32H');
  await f.renderer.flush();
  expect(echo.read()).toBe('partial');
  f.bytes('> ' + body);
  await f.renderer.flush();
  expect(echo.read()).toBe('complete');
});

it.each([
  ['a changed delimiter', '\x1b[5;32H!'],
  ['a different prompt head', '\x1b[5;1HX\x1b[5;32H'],
  ['extra input', 'Z\x1b[5;32H'],
  ['a changed continuation', '\x1b[6;45HZ' + start + 'Write'],
  ['a question below the line', '\x1b[8;1HContinue? (y/n)\x1b[5;32H>'],
])('rejects %s even during an addressed PowerShell repaint', async (_, change) => {
  const f = await powerShell();
  const echo = f.renderer.trackInputEcho(body, true, true)!;
  f.bytes(prefix + change);
  await f.renderer.flush();
  expect(echo.read()).toBe('changed');
});

it.each(['viewer input', 'lost ownership', 'an open question', 'a stalled repaint'])(
  'withholds Enter across a PowerShell delimiter address with %s', async cause => {
    const f = await powerShell(redraw.anchor);
    const chunks = redraw.chunks[0]!;
    if (cause === 'lost ownership') f.owner.mockResolvedValueOnce(2760).mockResolvedValueOnce(undefined);
    let viewer: Promise<unknown> | undefined;
    const result = await submitAfterReads(f, redraw.command, () => chunks.slice(0, -1).forEach(f.bytes), () => {
      if (cause === 'a stalled repaint') return;
      f.bytes(chunks.at(-1)!);
      if (cause === 'viewer input') viewer = f.session.write('!', { humanInput: true });
      if (cause === 'an open question') f.bytes('\r\nFolder access\r\nTrust this folder?\r\n› 1. Trust and continue' +
        '\r\n  2. Back to Agent Command Center\r\npress enter to continue, esc back');
    });
    await viewer;
    expect(result.outcome).toBe('withheld');
    expect(f.writes).toEqual(cause === 'viewer input' ? [redraw.command, '!'] : [redraw.command]);
  });

it('withholds Enter at the two-second deadline when PowerShell returns to the start of an incomplete echo', async () => {
  const f = await powerShell();
  f.observed.write = data => {
    if (data !== body) return;
    f.bytes(prefix);
    f.bytes(start);
  };
  vi.useFakeTimers();
  const settled = vi.fn();
  const submitting = f.session.writeWithResult(body, { submitMode: 'on' })
    .then(result => { settled(submitOutcome(result, true)); });
  await vi.advanceTimersByTimeAsync(1_999);
  expect(f.renderer.cursor).toEqual({ x: 33, y: 4 });
  expect(f.session.getScreen().replaceAll('\n', '')).toBe(screen.replaceAll('\r\n', '') + prefix);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledExactlyOnceWith({ outcome: 'withheld', reason: 'shell-echo-timeout' });
  await submitting;
  expect(f.writes).toEqual([body]);
  expect(f.owner).toHaveBeenCalledOnce();
});

it.each([
  ['foreign text', colour + 'Length!', 'line-not-seen'],
  ['an incomplete echo', colour + 'Lengt', 'shell-echo-timeout'],
  ['a delimiter redraw over an incomplete echo', colour + 'Lengt\x1b[5;32H> ', 'shell-echo-timeout'],
  ['the caret still at the start', colour + 'Length' + start, 'shell-echo-timeout'],
  ['an open question', colour + 'Length\r\nFolder access\r\nTrust this folder?\r\n› 1. Trust and continue' +
    '\r\n  2. Back to Agent Command Center\r\npress enter to continue, esc back', 'prompt-showing'],
])('withholds Enter after a split PowerShell redraw with %s', async (_, paint, reason) => {
  const f = await powerShell();
  const result = await submitRedraw(f, () => f.bytes(paint));
  expect(result).toMatchObject({ writes: [body], bytes: 158, outcome: 'withheld', reason });
});

it('withholds Enter when the foreground owner changes during a wrapped PowerShell redraw', async () => {
  const f = await powerShell();
  f.owner.mockResolvedValueOnce(2760).mockResolvedValueOnce(2761);
  const result = await submitRedraw(f, () => frames.slice(10).forEach(f.bytes));
  expect(result).toMatchObject({ writes: [body], bytes: 158, outcome: 'withheld', reason: 'line-not-seen' });
  expect(f.owner).toHaveBeenCalledTimes(2);
});

it('yields to viewer input even when the wrapped PowerShell repaint matches exactly', async () => {
  const f = await powerShell();
  let viewer: Promise<unknown> | undefined;
  const result = await submitRedraw(f, () => {
    frames.slice(10).forEach(f.bytes);
    viewer = f.session.write('!', { humanInput: true });
  });
  await viewer;
  expect(result).toMatchObject({ writes: [body, '!'], bytes: 158, outcome: 'withheld', reason: 'other-input-arrived' });
});
