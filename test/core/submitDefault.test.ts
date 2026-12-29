import type { IPty } from 'node-pty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codex } from '../../src/agents/codex/index.js';
import { grok } from '../../src/agents/grok/index.js';
import { preparedInput } from '../../src/client/input.js';
import { EncodedJson, request } from '../../src/client/http.js';
import { Session, type SessionDeps, submitOutcome } from '../../src/core/session.js';
import { frame } from '../integration/nudge-frame.js';

const sessions: Session[] = [];
const line = 'Reply with the word ok.';

function fixture(command: string, agent: string | undefined, shell = false, echo: boolean | string = false,
  platform: 'linux' | 'win32' = 'linux', powerShellInputOwner?: SessionDeps['powerShellInputOwner']) {
  let exit!: (event: { exitCode: number }) => void;
  let output!: (data: string) => void;
  const writes: string[] = [];
  const pty = {
    pid: 0, cols: 80, rows: 24, process: command === 'pwsh' ? 'pwsh' : 'fixture', handleFlowControl: false,
    onData(listener) { output = listener; return { dispose() {} }; },
    onExit(listener) { exit = listener; return { dispose() {} }; },
    write(data: string) { writes.push(data); if (echo === true || echo === data) output(data); },
    resize() {}, kill() {}, clear() {}, pause() {}, resume() {},
  } satisfies IPty;
  const session = new Session('s1', { command, agent, shell, cols: pty.cols }, { platform, spawn: () => pty, powerShellInputOwner });
  sessions.push(session);
  return { session, writes, pty, exit: () => exit({ exitCode: 0 }),
    paint: async (data: string) => { output(data); await session['renderer'].flush(); } };
}

afterEach(async () => {
  for (const session of sessions.splice(0)) await session['renderer'].dispose();
  vi.unstubAllGlobals();
});

describe('marked submit policy', () => {
  it.each([['short', 'codex'], ['wrapping', 'codex ' + 'a'.repeat(240)]] as const)(
    'submits a %s launch command at a custom PowerShell prompt', async (_name, command) => {
      const f = fixture('pwsh', 'codex', true, true);
      await f.paint('review> ');
      const readiness = vi.spyOn(codex.nudge!, 'readiness');
      try {
        const written = await f.session.writeWithResult(command, { submitMode: 'on' });
        expect(submitOutcome(written, true)).toEqual({ outcome: 'submitted' });
        expect(f.writes).toEqual([command, '\r']);
        expect(readiness).not.toHaveBeenCalled();
      } finally { readiness.mockRestore(); }
    }, 10_000);

  it('keeps viewer keys in order around an explicit shell submit', async () => {
    const f = fixture('pwsh', 'codex', true, 'yz');
    await f.paint('PS D:\\work> ');
    const [, submitted] = await Promise.all([
      f.session.write('x', { humanInput: true }),
      f.session.writeWithResult('yz', { submitMode: 'on' }),
    ]);
    await Promise.all(['1', '2'].map(key => f.session.write(key, { humanInput: true })));
    expect(submitOutcome(submitted, true)).toEqual({ outcome: 'submitted' });
    expect(f.writes).toEqual(['x', 'yz', '\r', '1', '2']);
  });

  it('withholds a queued shell submit when later viewer keys are already waiting', async () => {
    const f = fixture('pwsh', 'codex', true, 'yz');
    await f.paint('PS D:\\work> ');
    const [, withheld] = await Promise.all([
      f.session.write('x', { humanInput: true }),
      f.session.writeWithResult('yz', { submitMode: 'on' }),
      f.session.write('1', { humanInput: true }),
      f.session.write('2', { humanInput: true }),
    ]);
    expect(f.writes).toEqual(['x', '1', '2']);
    expect(submitOutcome(withheld, true)).toEqual({ outcome: 'withheld', reason: 'other-input-arrived' });
  });

  it('passes through bracket markers already sent by a viewer', async () => {
    const f = fixture('pwsh', 'codex', true);
    await f.paint('\x1b[?2004h');
    const paste = '\x1b[200~' + 'a'.repeat(2050) + '\x1b[201~';
    await f.session.write(paste, { humanInput: true });
    expect(f.writes).toEqual([paste]);
  });

  it('requires draft proof for both automatic and explicit submit in a launched Codex editor', async () => {
    const f = fixture('pwsh', 'codex', true, 'codex');
    await f.paint('PS D:\\work> ');
    await f.session.writeWithResult('codex', { submitMode: 'on' });
    await f.paint('\x1b[2J\x1b[H› \x1b[2mAsk Codex to do anything\x1b[0m\r\n\r\n  ? for shortcuts\x1b[1;3H');
    const auto = await f.session.writeWithResult(line, { submitMode: 'auto' });
    expect(auto.submitApplied).toBe(true);
    expect(submitOutcome(auto, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
    const explicit = await f.session.writeWithResult(line, { submitMode: 'on' });
    expect(submitOutcome(explicit, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
    expect(f.writes).toEqual(['codex', '\r', line, line]);
  }, 18_000);

  it.each(['opencode', undefined])('uses a live OpenCode box on Windows only with an explicit agent (%s)', async agent => {
    const f = fixture('pwsh', agent, true, false, 'win32');
    const paint = (text = '') => f.paint(frame('opencode', 80, 'word', text));
    await paint();
    vi.spyOn(f.pty, 'write').mockImplementation(text => {
      f.writes.push(text);
      void paint(text === '\r' ? '' : text);
    });
    const result = await f.session.writeWithResult(line, { submitMode: 'auto' });
    expect(f.writes).toEqual(agent ? [line, '\r'] : [line]);
    expect(result.submitApplied).toBe(!!agent);
    expect(result.submitReason).toBeUndefined();
  });

  it('guards a matching foreground agent while it is still painting its first frame', async () => {
    const f = fixture('pwsh', 'codex', true);
    f.pty.process = 'codex';
    const written = await f.session.writeWithResult(line, { submitMode: 'on' });
    expect(submitOutcome(written, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
    expect(f.writes).toEqual([line]);
  }, 10_000);

  it('guards a wrapped Codex editor above its footer on Windows', async () => {
    const f = fixture('pwsh', 'codex', true, false, 'win32');
    await f.paint('Example: PS D:\\work>\r\n› ' + 'A'.repeat(90) + '\x1b[s\r\n\r\n  ? for shortcuts\x1b[u');
    const written = await f.session.writeWithResult(line, { submitMode: 'on' });
    expect(submitOutcome(written, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
    expect(f.writes).toEqual([line]);
  }, 10_000);

  it('requires draft proof when the foreground agent displays a shell prompt', async () => {
    const f = fixture('pwsh', 'codex', true);
    f.pty.process = '/usr/bin/codex';
    await f.paint('Example session:\r\nPS D:\\work> ');
    const written = await f.session.writeWithResult(line, { submitMode: 'on' });
    expect(submitOutcome(written, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
    expect(f.writes).toEqual([line]);
  }, 10_000);

  it.each(['linux', 'win32'] as const)('rechecks ownership after a chunked write on %s', async platform => {
    const f = fixture('pwsh', 'codex', true, false, platform);
    const body = 'a'.repeat(2050);
    f.pty.process = 'pwsh';
    await f.paint('review> ');
    const write = f.pty.write.bind(f.pty);
    vi.spyOn(f.pty, 'write').mockImplementation(data => {
      write(data);
      if (f.writes.length === 1) {
        if (platform === 'linux') f.pty.process = '/usr/bin/codex';
        else void f.paint('\x1b[2J\x1b[H› Ask Codex to do anything\r\n\r\n  ? for shortcuts\x1b[1;3H');
      }
    });
    const written = await f.session.writeWithResult(body, { submitMode: 'on' });
    expect(submitOutcome(written, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
    expect(f.writes).toEqual([body.slice(0, 1024), body.slice(1024, 2048), body.slice(2048)]);
  }, 20_000);

  it.each([
    { owner: 2760, action: 'sends one Enter' },
    { owner: undefined, action: 'withholds Enter' },
  ])('$action when an agent shows the body after handoff from owner $owner', async ({ owner }) => {
    const lookup = vi.fn().mockResolvedValue(owner);
    const f = fixture('pwsh', 'codex', true, false, 'win32', lookup);
    await f.paint('review> ');
    const write = f.pty.write.bind(f.pty);
    vi.spyOn(f.pty, 'write').mockImplementation(data => {
      write(data);
      const draft = data === line ? line : 'Ask Codex to do anything';
      void f.paint('\x1b[2J\x1b[H› ' + draft + '\x1b[s\r\n\r\n  ? for shortcuts\x1b[u');
    });
    const written = await f.session.writeWithResult(line, { submitMode: 'on' });
    expect(lookup).toHaveBeenCalledOnce();
    expect(written.plainSubmitSent).toBeUndefined();
    expect(f.writes).toEqual(owner ? [line, '\r'] : [line]);
    if (!owner) expect(submitOutcome(written, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  }, 10_000);

  it('holds mailbox input after a viewer key and a successful shell launch', async () => {
    const f = fixture('pwsh', 'codex', true, 'codex');
    await f.paint('PS D:\\work> ');
    await f.session.write(' ', { humanInput: true });
    const written = await f.session.writeWithResult('codex', { submitMode: 'on' });
    expect(submitOutcome(written, true)).toEqual({ outcome: 'submitted' });
    await f.paint('\x1b[2J\x1b[H  >_ OpenAI Codex (v0.165.0)\r\n  /review - review any changes and find issues\r\n\r\n' +
      '› \x1b[2mAsk Codex to do anything\x1b[0m\r\n\r\n  GPT-test high · Context 90% left · weekly 90% left\x1b[4;3H');
    const later = Date.now() + 2000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      expect(f.session.nudgeState(later, 'skip', true)).toMatchObject({ ready: false, reason: 'recent-input' });
      expect(f.writes).toEqual([' ', 'codex', '\r']);
    } finally { clock.mockRestore(); }
  });

  it('uses the policy-visible command for a one-shot wrapper and types only in a blank shell', async () => {
    const wrapped = fixture('codex', 'codex', true);
    const shell = fixture('pwsh', 'codex', true);
    const input = (s: Session) => vi.spyOn(s as unknown as { writeInput: (...args: never[]) => Promise<string | null> }, 'writeInput')
      .mockResolvedValue('');
    const wrappedWrite = input(wrapped.session);
    const shellWrite = input(shell.session);
    await wrapped.session.writeWithResult(line, { submitMode: 'auto' });
    await shell.session.writeWithResult(line, { submitMode: 'auto' });
    await wrapped.session.writeWithResult(line, { submitMode: 'off' });
    expect(wrappedWrite.mock.calls[0]?.[0]).toBe(line + '\r');
    expect(shellWrite.mock.calls[0]?.[0]).toBe(line);
    expect(wrappedWrite.mock.calls[1]?.[0]).toBe(line);
  });

  it('ends a wrapped agent session before any later auto input is written', async () => {
    const wrapped = fixture('codex', 'codex', true);
    wrapped.exit();
    expect(wrapped.session.exited).toBe(true);
    await expect(wrapped.session.writeWithResult(line, { submitMode: 'auto' })).rejects.toThrow(/exited/iu);
    expect(wrapped.writes).toEqual([]);
  });

  it('refuses omitted submit on an older daemon before encoding input', () => {
    const old = { port: 1, token: '', pid: 1, version: 'old', warnings: [] };
    expect(() => preparedInput(old, line, undefined, false)).toThrow(/explicit submit or upgrade/iu);
    const on = preparedInput(old, line, true, false).body;
    expect(on).toBeInstanceOf(EncodedJson);
    expect((on as EncodedJson).text).toContain('"submit":true');
    expect(preparedInput(old, line, false, false).body).toEqual({ data: line });
  });

  it('does not turn a legacy screen inference into marked acceptance', () => {
    const written = { before: '', submitted: true, submitRetried: false };
    expect(submitOutcome(written)).toEqual({ outcome: 'submitted' });
    expect(submitOutcome(written, true)).toEqual({ outcome: 'unconfirmed' });
  });

  it('sends the mode and instance in headers and never replays a failed marked request', async () => {
    const connection = { port: 1, token: 'token', pid: 1, version: 'new', warnings: [],
      instanceId: 'instance', inputSubmitMode: 1 };
    const prepared = preparedInput(connection, line, undefined, false);
    const fetch = vi.fn().mockRejectedValue(new Error('transport failed'));
    vi.stubGlobal('fetch', fetch);
    await expect(request(connection, 'POST', '/sessions/s1/input', prepared.body, prepared.options))
      .rejects.toThrow('transport failed');
    expect(fetch).toHaveBeenCalledTimes(1);
    const init = fetch.mock.calls[0]?.[1] as { headers: Record<string, string>; body: string };
    expect(init.headers['x-shellpuppet-submit']).toBe('auto');
    expect(init.headers['x-shellpuppet-expected-instance']).toBe('instance');
    expect(init.body).toBe(JSON.stringify({ data: line }));
  });
});

describe('pre-Enter composer ownership', () => {
  it('accepts a repeated short Codex line only after an earlier completed turn', () => {
    const rows = ['› ' + line, 'ordinary answer', '› ' + line, '', '  ? for shortcuts'];
    const cursor = { x: 2 + line.length, y: 2 };
    expect(codex.nudge?.readiness({ rows, cursor, viewportCols: 80, expectedDraft: line })).toBe('ready');
    expect(codex.nudge?.readiness({ rows: [rows[0]!, '', ...rows.slice(2)],
      cursor, viewportCols: 80, expectedDraft: line })).not.toBe('ready');
    expect(codex.nudge?.readiness({ rows: [...rows.slice(0, 2), '› Reply with the word no.', ...rows.slice(3)],
      cursor, viewportCols: 80, expectedDraft: line })).not.toBe('ready');
  });

  it('keeps a repeated Codex transcript line as draft when focus is off the selected composer', () => {
    const body = 'sample line';
    const rows = ['› sample line', 'ordinary answer', '› sample line', '', '  ? for shortcuts'];
    const view = { rows, viewportCols: 80, expectedDraft: body };
    expect(codex.nudge?.readiness({ ...view, cursor: { x: 2 + body.length, y: 2 } })).toBe('ready');
    for (const cursor of [{ x: 4, y: 1 }, { x: 4, y: 0 }, { x: 4, y: 4 }]) {
      expect(codex.nudge?.readiness({ ...view, cursor })).toBe('draft');
    }
    expect(codex.nudge?.readiness(view)).toBe('draft');
  });

  it('withholds auto Enter when the repeated Codex frame keeps its cursor on output', async () => {
    const body = 'sample line';
    const rows = ['› sample line', 'ordinary answer', '› sample line', '', '  ? for shortcuts'];
    const f = fixture('codex', 'codex', true);
    await f.paint('\x1b[2J\x1b[H' + rows.join('\r\n') + '\x1b[2;5H');
    const written = await f.session.writeWithResult(body, { submitMode: 'auto' });
    expect(f.writes).toEqual([body]);
    expect(written.submitted).toBe(false);
    expect(written.message).toMatch(/not seen in the composer/iu);
  }, 9_000);

  it('recognises a padded Grok welcome composer after its send hints appear', () => {
    const rows = ['   Tip: Use Enter to send a message.',
      '  ┌' + '─'.repeat(72) + '┐',
      '  │ > ' + line.padEnd(68) + '│',
      '  └' + '─'.repeat(45) + ' Grok session ─┘',
      ' '.repeat(80),
      '  Enter:send  │  Alt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+x:shortcuts'.padEnd(80)];
    const cursor = { x: 6 + line.length, y: 2 };
    expect(grok.nudge?.readiness({ rows, cursor, expectedDraft: line })).toBe('ready');
    expect(grok.nudge?.readiness({ rows, cursor, expectedDraft: 'different line' })).not.toBe('ready');
    expect(grok.nudge?.readiness({ rows: [...rows, '  Background tasks: 2'], cursor, expectedDraft: line })).toBe('ready');
    const approval = ['  │  > Allow a sample command?', '  │  1 (•) Yes', '  │  2 (○) No'];
    expect(grok.nudge?.readiness({ rows: [...rows, ...approval], cursor, expectedDraft: line })).not.toBe('ready');
    expect(grok.nudge?.readiness({ rows, cursor: { x: 0, y: 5 }, expectedDraft: line })).not.toBe('ready');
  });
});
