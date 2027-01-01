import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { submitOutcome, type Session } from '../../src/core/session.js';
import { auditLogPath, createAuditor } from '../../src/daemon/audit.js';
import { api, connectWs, eventually, interactiveShell, makeTempHome, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';
import { tracePowerShellEnter } from './pwsh-enter-diagnostics.js';

it('runs short and wrapping shell commands with CLI --enter and audits each submission', async () => {
  const td = await startTestDaemon();
  try {
    const shell = interactiveShell();
    const started = await api(td.port, td.token, '/sessions', { body: {
      ...shell, agent: 'codex', cwd: td.home, cols: 80, rows: 24, openViewer: false,
      env: process.platform === 'win32' ? { PROMPT: 'review$G$S' } : { PS1: 'review> ' },
    } });
    expect(started.status).toBe(200);
    const id = String(started.body.id);
    const session = td.daemon['manager'].get(id)!;
    const audit = vi.spyOn(td.daemon['audit'], 'record');
    for (const length of [8, 240]) {
      await eventually(() => session.getScreen().trimEnd().endsWith('review>'));
      const text = 'a'.repeat(length);
      const file = `result-${length}.txt`;
      const command = `echo ${text} > ${file}`;
      const { stdout } = await promisify(execFile)(process.execPath,
        [join(repoRoot, 'dist/cli/index.js'), 'type', id, command, '--enter', '--json'],
        { env: { ...process.env, SHELLPUPPET_HOME: td.home } });
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'submitted', bytes: command.length + 1 });
      expect(audit.mock.calls.filter(call => call[1] === 'input').at(-1)?.[3]).toEqual({
        chars: command.length + 1, submitMode: 'on', outcome: 'submitted',
      });
      const result = join(td.home, file);
      await eventually(() => existsSync(result) && readFileSync(result, 'utf8').trim() === text);
    }
  } finally { await td.stop(); }
});

async function withPowerShell(prompt: string, check: (td: TestDaemon, session: Session) => Promise<void>, agent = 'codex') {
  const home = makeTempHome();
  const td = await startTestDaemon({ home, audit: createAuditor(home) });
  try {
    const started = await api(td.port, td.token, '/sessions', { body: {
      command: 'pwsh', shell: false, agent, cwd: td.home, cols: 80, rows: 24, openViewer: false,
      args: ['-NoLogo', '-NoProfile', '-NoExit', '-Command',
        `function global:prompt { [Console]::Write([char]27 + '[?2004l'); '${prompt}' }`],
    } });
    expect(started.status).toBe(200);
    const session = td.daemon['manager'].get(String(started.body.id))!;
    await eventually(() => session.getScreen().trimEnd().endsWith(prompt.trimEnd()));
    await check(td, session);
  } finally { await td.stop(); }
}

it.runIf(process.platform === 'win32')('withholds and audits Enter when a shell handoff produces no echo', async () => {
  await withPowerShell('review> ', async (td, session) => {
    // Record the PTY writes while the last shell frame stays on screen.
    const writes = vi.spyOn(session['pty'], 'write').mockImplementation(() => {});
    const reply = await api(td.port, td.token, '/sessions/' + session.id + '/input', {
      body: { data: 'launch' }, headers: { 'x-shellpuppet-submit': 'on' },
    });
    expect(reply.status).toBe(200);
    const withheld = { outcome: 'withheld', reason: 'shell-echo-timeout' };
    const records = readFileSync(auditLogPath(td.home), 'utf8').trimEnd().split('\n')
      .map(line => JSON.parse(line) as { action: string; session?: string; meta?: Record<string, unknown> });
    expect({
      writes: writes.mock.calls.map(([data]) => data),
      response: reply.body, audit: records.find(record => record.action === 'input' && record.session === session.id)?.meta,
    }).toMatchObject({ writes: ['launch'], response: withheld, audit: { submitMode: 'on', ...withheld } });
  });
});

it.runIf(process.platform === 'win32')('preserves a viewer paste and its Enter before a PowerShell command', async () => {
  const prompt = 'review> ';
  await withPowerShell(prompt, async (td, session) => {
    const viewer = await connectWs(td.port, session.id, td.token);
    const writes = vi.spyOn(session['pty'], 'write');
    const paste = '# viewer note\r';
    const command = "Set-Content paste.txt 'ok'";
    try {
      expect(session['bracketedPaste']).toBe(false);
      viewer.ws.send(paste);
      // The PTY can accept the viewer's Enter before PowerShell paints the next input caret.
      await eventually(() => {
        const { cursor, lines } = session['renderer'].snapshot();
        return lines[cursor.y - 1]?.trimEnd() === prompt + paste.trimEnd() &&
          lines[cursor.y]?.trimEnd() === prompt.trimEnd() && cursor.x === prompt.length;
      });
      const written = await session.writeWithResult(command, { submitMode: 'on' });
      expect(writes.mock.calls.map(([data]) => data), JSON.stringify({
        message: written.message, before: written.before, after: session.getScreen(),
      })).toEqual([paste, command, '\r']);
      await eventually(() => existsSync(join(td.home, 'paste.txt')));
    } finally { viewer.close(); }
  });
});

it.runIf(process.platform === 'win32').each(['before', 'after'] as const)(
  'counts accepted shell input when a viewer interrupts %s the body', phase => withPowerShell('review> ', async (td, session) => {
    const viewer = await connectWs(td.port, session.id, td.token);
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    const renderer = session['renderer'];
    const flush = renderer.flush.bind(renderer);
    const drain = vi.spyOn(renderer, 'flush');
    try {
      await viewer.waitForData('review>');
      const writes = vi.spyOn(session['pty'], 'write').mockImplementation(() => {});
      let inDrain = false;
      drain.mockImplementation(() => {
        if (phase === 'after' && writes.mock.calls.length === 0) return flush();
        inDrain = true;
        return stalled;
      });
      const request = api(td.port, td.token, '/sessions/' + session.id + '/input', {
        body: { data: 'launch' }, headers: { 'x-shellpuppet-submit': 'on' },
      });
      await eventually(() => inDrain);
      viewer.ws.send('\x03');
      const reply = await request;
      await eventually(() => writes.mock.calls.some(([data]) => data === '\x03'));
      const bodyWrites = phase === 'before' ? [] : ['launch'];
      expect(writes.mock.calls.map(([data]) => data)).toEqual([...bodyWrites, '\x03']);
      const accepted = bodyWrites.join('').length;
      const withheld = { outcome: 'withheld', reason: 'other-input-arrived' };
      expect(reply.status).toBe(200);
      expect.soft(reply.body).toMatchObject({ ...withheld, bytes: accepted });
      const audit = readFileSync(auditLogPath(td.home), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line) as unknown);
      expect(audit).toContainEqual(expect.objectContaining({
        action: 'input', session: session.id, meta: { chars: accepted, submitMode: 'on', ...withheld },
      }));
    } finally { release(); drain.mockRestore(); viewer.close(); }
  }));

it.runIf(process.platform === 'win32')('submits at a PowerShell prompt with the Codex glyph', async () => {
  await withPowerShell('› work ', async (td, session) => {
    const trace = tracePowerShellEnter(session);
    try {
      const command = "Set-Content glyph.txt 'ok'";
      trace.decide('command', { command, before: session.getScreen(false) });
      const written = await session.writeWithResult(command, { submitMode: 'on' });
      trace.decide('write result', { ...written, ...submitOutcome(written, true), after: session.getScreen(false) });
      expect(written.plainSubmitSent).toBe(true);
      const marker = join(td.home, 'glyph.txt');
      await eventually(() => existsSync(marker) && readFileSync(marker, 'utf8').trim() === 'ok');
    } catch (error) {
      throw new Error(`${String(error)}\nPowerShell Enter diagnostics\n${await trace.report()}`, { cause: error });
    } finally { trace.stop(); }
  });
});

it.runIf(process.platform === 'win32')('reports and audits ordinary input and keys withheld for the viewer', async () => {
  await withPowerShell('review> ', async (td, session) => {
    const viewer = await connectWs(td.port, session.id, td.token);
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    try {
      await viewer.waitForData('review>');
      const writes = vi.spyOn(session['pty'], 'write').mockImplementation(() => {});
      const drain = vi.spyOn(session['renderer'], 'flush').mockReturnValueOnce(stalled);
      const queued = vi.spyOn(session, 'writeWithResult');
      const path = '/sessions/' + session.id;
      const active = api(td.port, td.token, path + '/input', {
        body: { data: 'review', verify: true }, headers: { 'x-shellpuppet-submit': 'off' },
      });
      await eventually(() => drain.mock.calls.length > 0);
      const legacy = api(td.port, td.token, path + '/input', { body: { data: 'second' } });
      const key = api(td.port, td.token, path + '/key', { body: { key: 'escape' } });
      await eventually(() => queued.mock.calls.length === 3);
      viewer.ws.send('\x03');
      try { await vi.waitFor(() => expect(writes.mock.calls).toEqual([['\x03']]), { timeout: 1000 }); }
      finally { release(); }
      const [first, second, escape] = await Promise.all([active, legacy, key]);
      const withheld = { outcome: 'withheld', reason: 'other-input-arrived' };
      expect(first.body).toMatchObject({ bytes: 0, verified: false, ...withheld });
      expect(second.body).toMatchObject({ bytes: 0, ...withheld });
      expect(escape.status).toBe(409);
      expect.soft(escape.body).toMatchObject({ ...withheld, acceptedChars: 0 });
      const audit = readFileSync(auditLogPath(td.home), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line) as unknown);
      for (const [action, meta] of [
        ['input', { chars: 0, submitMode: 'off', ...withheld }],
        ['input', { chars: 0, ...withheld }],
        ['key', { key: 'escape', ...withheld, acceptedChars: 0 }],
      ]) expect(audit).toContainEqual(expect.objectContaining({ session: session.id, action, meta }));
      expect(writes.mock.calls).toEqual([['\x03']]);
    } finally { release(); viewer.close(); }
  }, 'opencode');
});

it.runIf(process.platform === 'win32')('submits after PowerShell paints an Enter hint in a command comment', async () => {
  await withPowerShell('review> ', async (td, session) => {
    const body = 'Set-Content echo-marker.txt ok # Press enter to continue';
    const writer = session as unknown as { writeData: Session['writeData'] };
    const original = writer.writeData.bind(session);
    const writes = vi.spyOn(session['pty'], 'write');
    vi.spyOn(writer, 'writeData').mockImplementation(async (...args) => {
      await original(...args);
      if (args[0] === body) await eventually(() => session.getScreen().includes(body));
    });
    const result = await session.writeWithResult(body, { submitMode: 'on' });
    expect(result.plainSubmitSent).toBe(true);
    expect(writes.mock.calls.map(([data]) => data)).toEqual([body, '\r']);
    const marker = join(td.home, 'echo-marker.txt');
    await eventually(() => existsSync(marker) && readFileSync(marker, 'utf8').trim() === 'ok');
  });
}, 60_000);
