import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { api, eventually, repoRoot, startTestDaemon } from './helpers.js';

it.runIf(process.platform === 'win32')('submits short and wrapped commands at the default PowerShell prompt', async () => {
  const td = await startTestDaemon();
  try {
    const started = await api(td.port, td.token, '/sessions', { body: {
      command: 'pwsh', args: ['-NoLogo'], agent: 'codex', cwd: repoRoot, cols: 80, rows: 24, openViewer: false,
    } });
    expect(started.status).toBe(200);
    const id = String(started.body.id);
    const session = td.daemon['manager'].get(id)!;
    const hasOutput = (text: string) => session.getScreen().split('\n').some(row => row.trimEnd() === text);
    const freshPrompt = (path: string) => session.getScreen().replaceAll('\n', '').trimEnd().endsWith('PS ' + path + '>');
    const submit = async (command: string) => {
      const { stdout } = await promisify(execFile)(process.execPath,
        [join(repoRoot, 'dist/cli/index.js'), 'type', id, '--enter', '--json', command],
        { env: { ...process.env, SHELLPUPPET_HOME: td.home } });
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'submitted', bytes: command.length + 1 });
    };
    // The CLI can type before ConPTY has painted the first prompt.
    await submit("Write-Output 'short'");
    await eventually(() => hasOutput('short') && freshPrompt(repoRoot));

    const cwd = join(td.home, 'wrapped-prompt-'.repeat(5));
    mkdirSync(cwd);
    await session.writeWithResult('Set-PSReadLineOption -PredictionSource None -HistorySaveStyle SaveNothing; (Get-PSReadLineOption).PredictionSource',
      { submitMode: 'off' });
    await session.writeEnter();
    await eventually(() => hasOutput('None') && freshPrompt(repoRoot));
    await submit("Write-Output ('" + 'x'.repeat(134) + "').Length");
    await eventually(() => hasOutput('134') && freshPrompt(repoRoot));
    await submit("Set-Location -LiteralPath '" + cwd.replaceAll("'", "''") + "'");
    await eventually(() => freshPrompt(cwd));
    await submit("Write-Output 'wrapped prompt'");
    await eventually(() => hasOutput('wrapped prompt') && freshPrompt(cwd));
  } finally { await td.stop(); }
});
