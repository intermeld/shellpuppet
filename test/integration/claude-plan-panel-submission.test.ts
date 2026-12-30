import { expect, it, vi } from 'vitest';
import { recordedSession, runRecordedInput } from './recorded-nudge.js';
import { claudeLivePanel } from '../fixtures/claudePlanPanel.js';
import { api, startTestDaemon } from './helpers.js';
import type { IPty } from 'node-pty';
import { latestResult, compileSignatures } from '../../src/core/reasoning.js';
import { BUILT_IN_SIGNATURES } from '../../src/agents/index.js';
import { inputRequest } from '../../src/client/input.js';
import { submitOutcome } from '../../src/core/session.js';

const at = (row: number, col = 0) => `\x1b[${row + 1};${col + 1}H`;
const paint = (rows: string[], cursor = { x: 2, y: 30 }) => '\x1b[2J\x1b[H' + rows.map((line, row) =>
  at(row) + '\x1b[2K' + (/^─{10,}$/u.test(line) ? `\x1b[38;2;136;136;136m${line}\x1b[0m` : line)).join('') +
  at(cursor.y, cursor.x);

function stepPlan() {
  const source = claudeLivePanel(120);
  const rows = [...source.rows];
  for (const row of [3, 4, 5]) rows[row] = rows[row]!.slice(0, 67);
  for (const [row, label] of [[3, 'Goal'], [10, 'Step 1: Check the garden'],
    [17, 'Step 2: Write the note'], [24, 'Step 3: Verify']] as const)
    rows[row] = rows[row]!.slice(0, 67) + '   ' + label;
  rows[28] = '';
  return paint(rows);
}

async function opened(ansi: string) {
  const f = recordedSession('claude', { cols: 120, rows: 34 });
  f.bytes(ansi);
  await f.session.snapshot();
  return f;
}

const signature = compileSignatures(BUILT_IN_SIGNATURES, 'built-in').signatures.find(s => s.name === 'claude')!;

it.each(['closed', 'focused'] as const)('writes keys, text and reports during continuous output with the plan %s', async state => {
  const f = await opened(claudeLivePanel(120, state).ansi);
  expect(f.session.planPanelOpen()).toBe(state === 'focused');
  const pending: boolean[] = [];
  const repaint = () => f.bytes('\x1b7\x1b[5;1H✻ Thinking…\x1b8');
  f.observed.write = () => {
    pending.push(f.session['renderer'].hasPendingWrites);
    repaint();
  };
  repaint();
  const keys = ['\x1b', '\x03', '\x1b[A', '\x1b[Z'];
  const reports = ['\x1b[<35;12;7M', '\x1b[I', '\x1b[31;3R'];
  const expected = [...keys, 'Review', ...reports];
  const writes = await Promise.all([
    ...keys.map(key => f.session.write(key)),
    f.session.writeWithResult('Review', { submitMode: 'off' }),
    ...reports.map(report => f.session.write(report, { terminalReport: true })),
  ]);
  expect(writes[keys.length]).toMatchObject({ inputBytes: 6 });
  expect(f.writes).toEqual(expected);
  // Typed text reads the queued repaint; keys and terminal reports still go through at once.
  expect(pending).toEqual(expected.map((_, index) => index !== keys.length));
  if (state === 'focused') {
    const enter = await f.session.writeWithResult('\r');
    expect(enter).toMatchObject({ submitted: false, inputBytes: 0, message: 'plan-panel-open' });
    expect(f.writes).toEqual(expected);
  }
});

it('leaves terminal replies alone while refusing keys after the programme ends', async () => {
  const f = await opened(claudeLivePanel(120, 'closed').ansi);
  const ended = vi.spyOn(f.session, 'programEnded', 'get').mockReturnValue(true);
  try {
    await f.session.write('\x1b[I', { terminalReport: true });
    expect(ended).not.toHaveBeenCalled();
    await expect(f.session.write('\x1b')).rejects.toThrow(/exited/u);
    expect(f.writes).toEqual(['\x1b[I']);
  } finally { ended.mockRestore(); }
});

it('rejects raw text held by a plan and reports a withheld submit after a partial paste', async () => {
  const f = await opened(claudeLivePanel(120, 'closed').ansi);
  f.observed.write = () => f.bytes(claudeLivePanel(120, 'focused').ansi);
  const result = await f.session.writeWithResult('x'.repeat(2400), { submitMode: 'on' });
  expect(result).toMatchObject({ submitted: false, inputBytes: 1024 });
  expect.soft(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'plan-panel-open' });
  await expect(f.session.write('One\ntwo')).rejects.toThrow('plan-panel-open');
  expect(f.writes).toEqual(['x'.repeat(1024)]);
});

it.each([
  ['empty first line', '❯\u00a0', '  do not submit'],
  ['indented first line', '❯\u00a0  text', '  and more'],
  ['two physical wraps', '❯\u00a0  ' + 'x'.repeat(116), '  and more'],
  ['continuation with a prompt glyph', '❯\u00a0', '  >'],
] as const)('refuses a wrapped draft with %s and keeps it out of status', async (_name, first, second) => {
  const { rows } = claudeLivePanel(120, 'closed');
  rows.splice(31, 0, second);
  rows.pop();
  const rule = '\x1b[38;2;136;136;136m' + '─'.repeat(120) + '\x1b[0m';
  const f = await opened(paint(rows) + at(29) + rule + first + (first.length === 120 ? second : '') +
    at(31, second.length));
  const { lines } = await f.session.styledTail(3000);
  expect(lines[30]?.wrapped).toBe(true);
  if (first.length === 120) expect(lines[31]?.wrapped).toBe(true);
  const result = latestResult(lines, signature, 34);
  expect(result).toMatchObject({ found: false, reason: 'prompt-typed', status: ['  Mythos high'] });
});

it.each(['a', '🌱', 'e\u0301'])('treats a lone %s under the reverse-video caret as a draft', async glyph => {
  const { rows } = claudeLivePanel(120, 'closed');
  rows[30] = '❯\u00a0\x1b[7m' + glyph + '\x1b[0m';
  const f = await opened(paint(rows));
  expect(latestResult((await f.session.styledTail(3000)).lines, signature, 34))
    .toMatchObject({ found: false, reason: 'prompt-typed' });
});

it('reads a finished plain turn above an empty wrapped Claude editor', async () => {
  const rows = [...claudeLivePanel(120, 'closed').rows];
  rows[0] = '❯ reply with the single word pong';
  rows[2] = '● pong';
  rows[3] = '';
  rows[4] = '✻ Worked for 0s · done 20:31';
  const f = await opened(paint(rows));
  const rule = '─'.repeat(120);
  // Forward printing across the upper rule gives the empty marker a physical
  // wrap even though it still contains only the prompt glyph.
  f.bytes(at(29) + `\x1b[38;2;136;136;136m${rule}\x1b[0m` + '❯' + at(30, 2));
  await f.session.snapshot();
  const view = f.session['nudgeView']();
  expect(view.cursor).toEqual({ x: 2, y: 30 });
  expect(view.styled?.[30]).toMatchObject({ text: '❯', wrapped: true });
  const lines = (await f.session.styledTail(3000)).lines;
  const result = latestResult(lines, signature, 34);
  expect(result.found ? 'found' : result.reason).toBe('found');
  expect(result).toMatchObject({ found: true,
    answer: ['● pong'], trailer: ['✻ Worked for 0s · done 20:31'] });
});

it('holds Enter and mail on the current Step panel geometry', async () => {
  const f = await opened(stepPlan());
  expect(f.session.planPanelOpen()).toBe(true);
  expect((await f.session.writeWithResult('\r')).message).toBe('plan-panel-open');
  expect(await f.deliver()).toMatchObject({ outcome: 'wait', reason: 'plan-panel-open' });
  expect(f.writes).toEqual([]);
});

it.each(['on', 'auto'] as const)('submits a fresh reply over the idle Try placeholder with %s', async submitMode => {
  const f = await opened(claudeLivePanel(120, 'suggestion').ansi.replace(
    'Consider planting herbs next', 'Try "how do I log an error?"'));
  // The recording PTY never starts a programme. Set only the launch identity
  // that the auto-submit policy uses for a real Claude session.
  Reflect.set(f.session, 'command', 'claude');
  const body = 'Write a different garden note';
  f.observed.write = data => {
    if (data === body) f.bytes(claudeLivePanel(120, 'draft', body).ansi);
    if (data === '\r') f.bytes(claudeLivePanel(120, 'closed').ansi);
  };
  const result = await runRecordedInput(() => f.session.writeWithResult(body, { submitMode }));
  expect(f.writes.join('')).toContain(body);
  expect(f.writes, result.message).toContain('\r');
  expect(result.message).not.toBe('draft');
});

it('withholds Enter for text that was already in the editor before typing', async () => {
  const body = 'Recheck the garden';
  const f = await opened(claudeLivePanel(120, 'draft', body).ansi);
  await runRecordedInput(() => f.session.writeWithResult(body, { submitMode: 'on' }));
  expect(f.writes).not.toContain('\r');
});

it('withholds Enter when a matching dim suggestion appears after typing', async () => {
  const body = 'Recheck the garden';
  const f = await opened(claudeLivePanel(120).ansi);
  f.observed.write = data => {
    if (data === body) {
      const rows = [...claudeLivePanel(120).rows];
      rows[30] = `❯\u00a0\x1b[7m${body[0]}\x1b[0;2m${body.slice(1)}\x1b[0m`;
      f.bytes(paint(rows));
    }
  };
  await runRecordedInput(() => f.session.writeWithResult(body, { submitMode: 'on' }));
  expect(f.writes).not.toContain('\r');
});

it('requires normal ink for the complete panel editor echo', async () => {
  const body = 'Recheck the garden';
  const f = await opened(claudeLivePanel(120).ansi);
  f.observed.write = data => {
    if (data === body) {
      const rows = [...claudeLivePanel(120).rows];
      rows[30] = `❯\u00a0${body[0]}\x1b[2m${body.slice(1)}\x1b[0m`;
      f.bytes(paint(rows, { x: body.length + 2, y: 30 }));
    }
  };
  await runRecordedInput(() => f.session.writeWithResult(body, { submitMode: 'on' }));
  expect(f.writes).not.toContain('\r');
});

const longMessage = 'Summarise this:\n' + 'read this paragraph. '.repeat(50) + 'Thanks';

it.each([longMessage, 'Review\nagain', 'Review\r\nagain\r\n'])(
  'puts only the requested submit key after a multiline Claude paste (%#)', async body => {
    const f = await opened(claudeLivePanel(120, 'closed').ansi + '\x1b[?2004h');
    Reflect.set(f.session, 'command', 'claude');
    const paste = `\x1b[200~${body}\x1b[201~`;
    expect((await f.session.writeWithResult(body, { submitMode: 'off' })).submitApplied).toBe(false);
    expect(f.writes).toEqual([paste]);
    expect((await f.session.writeWithResult(body, { submitMode: 'auto' })).submitApplied).toBe(true);
    expect(f.writes).toEqual([paste, paste + '\r']);
  });

it('keeps every typed line break inside paste framing', async () => {
  const f = await opened(claudeLivePanel(120, 'closed').ansi + '\x1b[?2004h');
  const body = 'Review\ragain';
  await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes.join('')).toContain(`\x1b[200~${body}\x1b[201~`);
});

it('keeps a trailing CRLF inside the paste envelope of a long typed body', async () => {
  const f = await opened(claudeLivePanel(120, 'closed').ansi + '\x1b[?2004h');
  const body = 'a'.repeat(1080) + '\r\n';
  await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes.join('')).toContain(`\x1b[200~${body}\x1b[201~`);
});

it('writes line breaks verbatim when bracketed paste is off', async () => {
  const f = await opened(claudeLivePanel(120, 'closed').ansi);
  await f.session.writeWithResult('Review\ragain', { submitMode: 'off' });
  expect(f.writes).toEqual(['Review\ragain']);
});

it.each([
  ['auto', longMessage, 1], ['off', longMessage, 1], ['off', 'Review\nagain', 1], ['off', 'Review\nagain', 10],
] as const)('accepts a multiline message with submit %s after queued closing output (%#)', async (submitMode, body, count) => {
  const f = await opened(claudeLivePanel(120).ansi + '\x1b[?2004h');
  Reflect.set(f.session, 'command', 'claude');
  expect(f.session.planPanelOpen()).toBe(true);
  const closed = claudeLivePanel(120, 'closed').ansi.replace(' · → for plan', '');
  const key = submitMode === 'auto' ? '\r' : '';
  const result = await runRecordedInput(() => {
    for (let i = 0; i < count; i++) f.bytes(closed);
    expect(f.session['renderer'].hasPendingWrites).toBe(true);
    return f.session.writeWithResult(body, { submitMode });
  });
  expect(result.inputBytes).toBe(body.length + key.length);
  expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~' + key]);
});

it.each(['normal', 'alternate'])('submits a shell command after a plan leaves the %s buffer', async buffer => {
  const f = recordedSession('claude');
  Reflect.set(f.session, 'command', 'bash');
  Reflect.set(f.session['pty'], 'process', 'bash');
  const shell = '\x1b[2J\x1b[Huser@host:~$ ';
  f.bytes(shell);
  await f.session.snapshot();
  expect(f.session.panelOpen()).toBe(false);
  f.bytes((buffer === 'alternate' ? '\x1b[?1049h' : '') + claudeLivePanel(120).ansi);
  await f.session.snapshot();
  expect(f.session.planPanelOpen()).toBe(true);
  f.bytes(buffer === 'alternate' ? '\x1b[?1049l' : shell);
  await f.session.snapshot();
  f.observed.write = data => { if (data === 'echo ok') f.bytes(data); };
  const result = await runRecordedInput(() => f.session.writeWithResult('echo ok', { submitMode: 'on' }));
  expect(f.writes, result.message).toEqual(['echo ok', '\r']);
  expect(result.submitted).toBe(true);
});

it.each([['● Tests finished ✕', '  Please retry.'], ['● Button sample', '  │ [ Start ] │']])(
  'submits a fresh reply after answer text containing %s', async (answer, continuation) => {
    const { rows } = claudeLivePanel(120, 'closed');
    rows[2] = answer;
    rows[3] = continuation;
    rows[33] = '  ? for shortcuts';
    const idle = paint(rows);
    const f = await opened(idle);
    const body = 'Please try again';
    rows[30] = '❯\u00a0' + body;
    f.observed.write = data => {
      if (data === body) f.bytes(paint(rows, { x: 2 + body.length, y: 30 }));
      if (data === '\r') f.bytes(idle);
    };
    const result = await runRecordedInput(() => f.session.writeWithResult(body, { submitMode: 'on' }));
    expect(f.writes, result.message).toEqual([body, '\r']);
    expect(result.submitted).toBe(true);
  });

it('clears a plan hold on a coherent ordinary frame without a plan hint', async () => {
  const f = await opened(claudeLivePanel(120).ansi);
  expect(f.session.planPanelOpen()).toBe(true);
  const closed = [...claudeLivePanel(120, 'closed').rows];
  closed[33] = '  ⏵⏵ auto mode on';
  f.bytes(paint(closed));
  await f.session.snapshot();
  expect(f.session.planPanelOpen()).toBe(false);
});

it('never writes Enter after a late repaint becomes pending', async () => {
  const f = await opened(claudeLivePanel(120, 'closed').ansi);
  const original = f.session.panelHoldReason.bind(f.session);
  let queued = false;
  let pendingAtWrite = false;
  f.observed.write = () => { pendingAtWrite = f.session['renderer'].hasPendingWrites; };
  f.session.panelHoldReason = (...args) => {
    const reason = original(...args);
    if (!queued && new Error().stack?.includes('beforeChunk')) {
      queued = true;
      queueMicrotask(() => f.bytes(stepPlan()));
    }
    return reason;
  };
  await f.session.writeWithResult('\r');
  expect(queued).toBe(true);
  expect(pendingAtWrite && f.writes.includes('\r')).toBe(false);
});

it('reports the accepted prefix when a scheduled body meets a plan', async () => {
  const f = await opened(claudeLivePanel(120, 'closed').ansi);
  f.observed.write = () => { if (f.writes.length === 1) f.bytes(stepPlan()); };
  const result = await f.session.writeNudgeWithReason('a'.repeat(2211) + '\r', () => true,
    () => 'line-not-seen', 'garden reminder');
  expect(result).toMatchObject({ outcome: 'aborted', reason: 'plan-panel-open', acceptedChars: 1024 });
  expect(f.session.nudgePendingLine()).toHaveLength(1024);
});

async function withTerminal(initial: string, check: (request: (route: string, body: unknown, mode?: string) => ReturnType<typeof api>,
  writes: string[]) => Promise<void>) {
  const server = await startTestDaemon();
  try {
    let onData: (data: string) => void = () => {};
    const writes: string[] = [];
    const pty = { pid: 99999999, cols: 120, rows: 34, process: 'recorder', handleFlowControl: false,
      onData(fn: (data: string) => void) { onData = fn; queueMicrotask(() => onData(initial));
        return { dispose() {} }; },
      onExit() { return { dispose() {} }; },
      write(data: string | Buffer) { writes.push(data.toString()); }, resize() {}, clear() {}, kill() {}, pause() {}, resume() {},
    } satisfies IPty;
    const manager = server.daemon['manager'];
    Object.assign(manager, { sessionDeps: { ...manager['sessionDeps'], platform: 'linux', spawn: () => pty,
      treeKiller: () => Promise.resolve(null) } });
    const created = await api(server.port, server.token, '/sessions', { body: {
      agent: 'claude', shell: false, command: process.execPath, cols: 120, rows: 34, cwd: server.home,
    } });
    expect(created.status).toBe(200);
    const id = String(created.body.id);
    await manager.get(id)!.snapshot();
    await check((route, body, mode) => api(server.port, server.token, '/sessions/' + id + '/' + route,
      { body, headers: mode ? { 'X-ShellPuppet-Submit': mode } : {} }), writes);
  } finally { await server.stop(); }
}

it('reports withheld line breaks for marked and older input requests', async () => {
  await withTerminal(claudeLivePanel(120, 'focused').ansi, async (request, writes) => {
    for (const [mode, data] of [['off', 'one\ntwo'], ['on', 'Review'], ['auto', '\r'], [undefined, '\r']] as const) {
      const reply = await request('input', { data, verify: true }, mode);
      expect.soft(reply.body, mode).toMatchObject({
        bytes: 0, submitted: false, outcome: 'withheld', reason: 'plan-panel-open', verified: false,
      });
    }
    expect(writes).toEqual([]);
  });
});

it('sends every named control key through the HTTP key route', async () => {
  await withTerminal(claudeLivePanel(120, 'focused').ansi, async (request, writes) => {
    for (const [key, bytes] of [['ctrl+j', '\n'], ['ctrl+m', '\r']] as const) {
      const reply = await request('key', { key });
      expect(reply.status).toBe(200);
      expect(writes.at(-1), key).toBe(bytes);
    }
  });
});

it('puts the final Enter from an older client after the multiline paste', async () => {
  await withTerminal(claudeLivePanel(120, 'closed').ansi + '\x1b[?2004h', async (request, writes) => {
    for (const body of ['Review\nagain', longMessage, 'Review\r\nagain\r\n']) {
      const encoded = inputRequest(body, true, false);
      if (!('text' in encoded)) throw new Error('Expected an encoded submit request');
      const response = await request('input', JSON.parse(encoded.text));
      expect(response.status).toBe(200);
      expect(response.body.bytes).toBe(body.length + 1);
      expect.soft(writes.splice(0)).toEqual(['\x1b[200~' + body + '\x1b[201~\r']);
    }
  });
});
