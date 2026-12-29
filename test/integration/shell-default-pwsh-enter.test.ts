import { execFile } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, eventually, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';
import { shellFacts, tracePowerShellEnter } from './pwsh-enter-diagnostics.js';

it.runIf(process.platform === 'win32')('submits short and wrapped commands at the default PowerShell prompt', async () => {
  const td = await startTestDaemon();
  const factsFile = join(td.home, 'pwsh-facts.json');
  const setup = join(td.home, 'pwsh-setup.ps1');
  let trace: ReturnType<typeof tracePowerShellEnter> | undefined;
  try {
    writeFileSync(setup, [
      '$facts = ' + shellFacts,
      'Set-PSReadLineOption -PredictionSource None -HistorySaveStyle SaveNothing',
      '$facts.prediction = [string](Get-PSReadLineOption).PredictionSource',
      '$facts | ConvertTo-Json -Compress | Set-Content -LiteralPath $env:SP_TEST_PWSH_FACTS -Encoding utf8',
      '(Get-PSReadLineOption).PredictionSource',
    ].join('\n'));
    const started = await api(td.port, td.token, '/sessions', { body: {
      command: 'pwsh', args: ['-NoLogo'], agent: 'codex', cwd: repoRoot, cols: 80, rows: 24, openViewer: false,
      env: { SP_TEST_PWSH_SETUP: setup, SP_TEST_PWSH_FACTS: factsFile },
    } });
    expect(started.status).toBe(200);
    const id = String(started.body.id);
    const session = td.daemon['manager'].get(id)!;
    const capture = trace = tracePowerShellEnter(session);
    const submit = async (command: string) => {
      capture.decide('command', { command });
      const { stdout } = await promisify(execFile)(process.execPath,
        [join(repoRoot, 'dist/cli/index.js'), 'type', id, '--enter', '--json', command],
        { env: { ...process.env, SHELLPUPPET_HOME: td.home } });
      const result = JSON.parse(stdout) as { outcome?: string; reason?: string; bytes?: number };
      capture.decide('CLI result', { outcome: result.outcome, reason: result.reason ?? null, bytes: result.bytes });
      expect(result).toMatchObject({ outcome: 'submitted', bytes: command.length + 1 });
    };
    const waitForPrompt = (path: string, output?: string) => {
      const realPath = realpathSync.native(path);
      const expectedPrompt = 'PS ' + realPath + '>';
      capture.decide('expected prompt', { path, realPath, output });
      let outputSeen: boolean | undefined, promptSeen = false;
      return eventually(() => {
        const screen = session.getScreen();
        outputSeen = output === undefined ? undefined : screen.split('\n').some(row => row.trimEnd() === output);
        promptSeen = screen.replaceAll('\n', '').trimEnd().endsWith(expectedPrompt);
        return outputSeen !== false && promptSeen;
      }, 15_000, 100, 'default PowerShell prompt', () => ({ outputSeen, promptSeen }));
    };
    // Start the first command at a visible prompt, just like the later ones.
    await waitForPrompt(repoRoot);
    await submit("Write-Output 'short'");
    await waitForPrompt(repoRoot, 'short');

    // PowerShell displays the resolved directory. A literal dot also exercises
    // this when the temp path has no Windows 8.3 alias such as RUNNER~1.
    const cwd = td.home + sep + '.' + sep + 'wrapped-prompt-'.repeat(5);
    mkdirSync(cwd);
    await session.writeWithResult('& $env:SP_TEST_PWSH_SETUP', { submitMode: 'off' });
    await session.writeEnter();
    await waitForPrompt(repoRoot, 'None');
    await submit("Write-Output ('" + 'x'.repeat(134) + "').Length");
    await waitForPrompt(repoRoot, '134');
    await submit("Set-Location -LiteralPath '" + cwd.replaceAll("'", "''") + "'");
    await waitForPrompt(cwd);
    await submit("Write-Output 'wrapped prompt'");
    await waitForPrompt(cwd, 'wrapped prompt');
  } catch (error) {
    if (!trace) throw error;
    throw new Error(`${String(error)}\nPowerShell Enter diagnostics\n${await trace.report(factsFile)}`, { cause: error });
  } finally {
    trace?.stop();
    await td.stop();
  }
});

describe.runIf(process.platform === 'win32')('the first visible PowerShell prompt', () => {
  let td: TestDaemon;
  beforeAll(async () => { td = await startTestDaemon(); });
  afterAll(async () => { await td?.stop(); });

  async function typeAtPrompt(id: string, command: string, expectEnter = true) {
    const trace = tracePowerShellEnter(td.daemon['manager'].get(id)!);
    try {
      trace.decide('command', { command });
      const typed = await api(td.port, td.token, '/sessions/' + id + '/input', {
        body: { data: command }, headers: { 'x-shellpuppet-submit': 'on' },
      });
      trace.decide('HTTP result', typed.body);
      expect(typed.status).toBe(200);
      expect(typed.body).toMatchObject(expectEnter ? { outcome: 'submitted', bytes: command.length + 1 }
        : { outcome: 'withheld', reason: 'line-not-seen', bytes: command.length });
    } catch (error) {
      throw new Error(`${String(error)}\nPowerShell Enter diagnostics\n${await trace.report()}`, { cause: error });
    } finally { trace.stop(); }
  }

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
    await typeAtPrompt(id, "Write-Output 'short'");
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
    await typeAtPrompt(session.id, "Write-Output 'short'");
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
    await typeAtPrompt(session.id, 'Write-Output 7357', false);
    expect(session.getScreen().split('\n').map(row => row.trimEnd())).not.toContain('7357');
  });
});
