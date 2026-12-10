import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { api, eventually, interactiveShell, repoRoot, startTestDaemon } from './helpers.js';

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
