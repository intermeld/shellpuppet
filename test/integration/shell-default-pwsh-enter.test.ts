import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, eventually, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';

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

describe.runIf(process.platform === 'win32')('the first visible PowerShell prompt', () => {
  let td: TestDaemon;
  beforeAll(async () => { td = await startTestDaemon(); });
  afterAll(async () => { await td?.stop(); });

  async function submitAtPrompt(args: string[], waitMs: number, env?: Record<string, string>) {
    const started = await api(td.port, td.token, '/sessions', { body: {
      command: 'pwsh', args, env, agent: 'codex', cwd: repoRoot, cols: 80, rows: 24, openViewer: false,
    } });
    expect(started.status).toBe(200);
    const id = String(started.body.id);
    const session = td.daemon['manager'].get(id)!;
    const atPrompt = () => session.getScreen().replaceAll('\n', '').trimEnd().endsWith('PS ' + repoRoot + '>');
    await eventually(atPrompt, 15_000, 10, 'initial PowerShell prompt');
    if (waitMs) await delay(waitMs);
    const command = "Write-Output 'short'";
    const typed = await api(td.port, td.token, '/sessions/' + id + '/input', {
      body: { data: command }, headers: { 'x-shellpuppet-submit': 'on' },
    });
    expect(typed.status).toBe(200);
    expect(typed.body).toMatchObject({ outcome: 'submitted', bytes: command.length + 1 });
    await eventually(() => session.getScreen().split('\n').some(row => row.trimEnd() === 'short') && atPrompt());
    await session.writeWithResult('exit', { submitMode: 'off' });
    await session.writeEnter();
    await eventually(() => session.exited);
  }

  describe.each([
    { profile: 'with the user profile', args: ['-NoLogo'] },
    { profile: 'with -NoProfile', args: ['-NoLogo', '-NoProfile'] },
  ])('$profile', ({ args }) => {
    it.each([0, 6_000])('submits %i ms after the prompt appears', waitMs => submitAtPrompt(args, waitMs));
  });

  it('submits after a delayed command repaints a wrapped history prediction', async () => {
    const history = join(td.home, 'psreadline-history.txt');
    writeFileSync(history, "Write-Output '" + 'x'.repeat(150) + "'\n");
    await submitAtPrompt(['-NoLogo', '-NoExit', '-Command',
      'Set-PSReadLineOption -HistorySavePath $env:TEST_HISTORY_PATH -PredictionSource History'],
    6_000, { TEST_HISTORY_PATH: history });
  });

  it('anchors after a visible startup banner before writing the command', async () => {
    const start = await api(td.port, td.token, '/sessions', { body: {
      command: 'pwsh', args: ['-NoLogo', '-NoProfile', '-NoExit', '-Command',
        "Write-Output 'Welcome to this shell'; Start-Sleep -Milliseconds 600"],
      shell: false, agent: 'codex', cwd: repoRoot, cols: 80, rows: 24, openViewer: false,
    } });
    expect(start.status).toBe(200);
    const session = td.daemon['manager'].get(String(start.body.id))!;
    await eventually(() => session.getScreen().includes('Welcome to this shell'), 15_000, 10);
    const prompt = 'PS ' + repoRoot + '>';
    expect(session.getScreen()).not.toContain(prompt);
    const command = "Write-Output 'short'";
    const typed = await api(td.port, td.token, '/sessions/' + session.id + '/input', {
      body: { data: command }, headers: { 'x-shellpuppet-submit': 'on' },
    });
    expect(typed.body).toMatchObject({ outcome: 'submitted', bytes: command.length + 1 });
    await eventually(() => session.getScreen().split('\n').some(row => row.trimEnd() === 'short') &&
      session.getScreen().replaceAll('\n', '').trimEnd().endsWith(prompt));
  });

  it('withholds Enter at the identical prompt of a foreground child PowerShell', async () => {
    const start = await api(td.port, td.token, '/sessions', { body: {
      command: 'pwsh', args: ['-NoLogo', '-NoProfile'], agent: 'codex', cwd: repoRoot,
      cols: 80, rows: 24, openViewer: false,
    } });
    expect(start.status).toBe(200);
    const session = td.daemon['manager'].get(String(start.body.id))!;
    const atPrompt = () => session.getScreen().replaceAll('\n', '').trimEnd().endsWith('PS ' + repoRoot + '>');
    await eventually(atPrompt);
    await session.writeWithResult('pwsh -NoLogo -NoProfile -NoExit -Command "Write-Output 7391"', { submitMode: 'off' });
    await session.writeEnter();
    await eventually(() => session.getScreen().split('\n').some(row => row.trimEnd() === '7391') && atPrompt());
    const command = 'Write-Output 7357';
    const typed = await api(td.port, td.token, '/sessions/' + session.id + '/input', {
      body: { data: command }, headers: { 'x-shellpuppet-submit': 'on' },
    });
    expect(typed.body).toMatchObject({ outcome: 'withheld', reason: 'line-not-seen', bytes: command.length });
    expect(session.getScreen().split('\n').map(row => row.trimEnd())).not.toContain('7357');
  });
});
