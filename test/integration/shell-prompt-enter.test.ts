import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import type { Session } from '../../src/core/session.js';
import { api, connectWs, eventually, interactiveShell, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';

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

async function withPowerShell(prompt: string, check: (td: TestDaemon, session: Session) => Promise<void>) {
  const td = await startTestDaemon();
  try {
    const started = await api(td.port, td.token, '/sessions', { body: {
      command: 'pwsh', shell: false, agent: 'codex', cwd: td.home, cols: 80, rows: 24, openViewer: false,
      args: ['-NoLogo', '-NoProfile', '-NoExit', '-Command',
        `function global:prompt { [Console]::Write([char]27 + '[?2004l'); '${prompt}' }`],
    } });
    expect(started.status).toBe(200);
    const session = td.daemon['manager'].get(String(started.body.id))!;
    await eventually(() => session.getScreen().trimEnd().endsWith(prompt.trimEnd()));
    await check(td, session);
  } finally { await td.stop(); }
}

it.runIf(process.platform === 'win32')('preserves a viewer paste and its Enter before a PowerShell command', async () => {
  await withPowerShell('review> ', async (td, session) => {
    const viewer = await connectWs(td.port, session.id, td.token);
    const writes = vi.spyOn(session['pty'], 'write');
    const paste = '# viewer note\r';
    const command = "Set-Content paste.txt 'ok'";
    try {
      expect(session['bracketedPaste']).toBe(false);
      viewer.ws.send(paste);
      await eventually(() => writes.mock.calls.length > 0);
      await session.writeWithResult(command, { submitMode: 'on' });
      expect(writes.mock.calls.map(([data]) => data)).toEqual([paste, command, '\r']);
      await eventually(() => existsSync(join(td.home, 'paste.txt')));
    } finally { viewer.close(); }
  });
});

it.runIf(process.platform === 'win32')('submits at a PowerShell prompt with the Codex glyph', async () => {
  await withPowerShell('› work ', async (td, session) => {
    const written = await session.writeWithResult("Set-Content glyph.txt 'ok'", { submitMode: 'on' });
    expect(written.plainSubmitSent).toBe(true);
    await eventually(() => existsSync(join(td.home, 'glyph.txt')));
  });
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
