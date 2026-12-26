/**
 * CLI integration tests: every invocation is the real compiled one-shot
 * binary against a real standalone daemon, including auto-start and the
 * §2.2 promptness guarantee.
 */

import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { daemonLogPath, readDaemonState } from '../../src/daemon/paths.js';
import { DAEMON_STOP_TIMEOUT_MS, observedProcessExit } from '../../src/daemon/liveness.js';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { api, distDaemonEntry, eventually, makeTempHome, removeTempHome, repoRoot } from './helpers.js';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

const execFileAsync = promisify(execFile);
const cliEntry = path.join(repoRoot, 'dist', 'cli', 'index.js');
const home = makeTempHome('shellpuppet-cli-');

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  processFailure?: string;
  stages?: string;
}

/**
 * Allow a minute for the CLI process and its request. A standalone stop
 * also gets the product's full exit-observation interval.
 */
const CLI_BUDGET_MS = 60_000;
let cliTraceCounter = 0;

async function cli(...args: string[]): Promise<CliResult> {
  return cliFromHome(home, ...args);
}

/** The same invocation from another daemon home, for tests about what a
 * command leaves behind: the shared `home` above has a daemon running. */
async function cliFromHome(homeDir: string, ...args: string[]): Promise<CliResult> {
  return cliFromHomeWithEnv(homeDir, {}, ...args);
}

/** The same invocation with extra environment variables for the CLI and the
 * daemon it auto-starts. */
async function cliFromHomeWithEnv(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  ...args: string[]
): Promise<CliResult> {
  const timeout = args[0] === 'daemon' && args[1] === 'stop' ? CLI_BUDGET_MS + DAEMON_STOP_TIMEOUT_MS : CLI_BUDGET_MS;
  return runCli(homeDir, env, timeout, args);
}

/** A screenshot includes its own browser and capture deadlines. */
async function cliWithin(timeout: number, ...args: string[]): Promise<CliResult> {
  return runCli(home, {}, timeout, args);
}

async function runCli(homeDir: string, env: NodeJS.ProcessEnv, timeout: number, args: string[],
  nodeArgs: string[] = []): Promise<CliResult> {
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  // Every failed direct start needs its own client and daemon stage trace.
  const trace = env['SP_TEST_START_TIMINGS'] ?? path.join(homeDir, `.cli-start-${String(++cliTraceCounter)}.log`);
  const existingOptions = env['NODE_OPTIONS'] ?? process.env['NODE_OPTIONS'] ?? '';
  const hasProbe = nodeArgs.includes(timingProbe) || existingOptions.includes(`--import=${timingProbe}`);
  const traceEnv = { ...process.env, SHELLPUPPET_HOME: homeDir, ...env,
    NODE_OPTIONS: [existingOptions, ...(hasProbe ? [] : [`--import=${timingProbe}`])].filter(Boolean).join(' '),
    SP_TEST_START_TIMINGS: trace, SP_TEST_START_ORIGIN_NS: env['SP_TEST_START_ORIGIN_NS'] ?? String(process.hrtime.bigint()),
  };
  const stages = () => fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').trim().slice(-4000) : 'unobserved';
  const invocation = execFileAsync(process.execPath, [...nodeArgs, cliEntry, ...args], {
    env: traceEnv, timeout,
  });
  let spawned: number | undefined;
  invocation.child.once('spawn', () => { spawned = elapsed(); });
  try {
    const { stdout, stderr } = await invocation;
    return { code: 0, stdout, stderr, elapsedMs: elapsed(), stages: stages() };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string; killed?: boolean; signal?: string };
    return {
      code: failure.code ?? -1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '', elapsedMs: elapsed(),
      processFailure: `CLI spawn ${String(spawned ?? 'unobserved')} ms, ` +
        `watchdog ${String(timeout)} ms, killed ${String(failure.killed)}, signal ${String(failure.signal ?? 'none')}`,
      stages: stages(),
    };
  }
}

/**
 * What a failed assertion on an exit code says. The code alone cannot tell a
 * request the daemon refused from a process ended from outside, which exits 1
 * with nothing on stderr, so the message carries stderr, the end of stdout
 * and the warnings and errors in the daemon's log, which is where a failed
 * capture says why.
 */
function whatHappened(result: CliResult, homeDir: string = home): string {
  let logged: string[] = [];
  try {
    logged = fs
      .readFileSync(daemonLogPath(homeDir), 'utf8')
      .split('\n')
      .filter((line) => /"level":"(warn|error)"/.test(line))
      .slice(-10);
  } catch {
    // No log: no daemon has run in that home.
  }
  return [
    `exit ${String(result.code)} after ${String(result.elapsedMs)} ms`,
    ...(result.processFailure ? [result.processFailure] : []),
    `stderr: ${result.stderr.trim() || '(empty)'}`,
    `stdout: ${result.stdout.trim().slice(-500) || '(empty)'}`,
    `daemon warnings and errors: ${logged.length === 0 ? 'none' : `\n${logged.join('\n')}`}`,
    `start stages: ${result.stages ?? 'unobserved'}`,
  ].join('\n');
}

const timingProbe = pathToFileURL(path.join(repoRoot, 'test', 'fixtures', 'cli-start-timings.mjs')).href;

interface ReplacementProcess {
  pid: number;
  requestedAt: number;
  spawnedAt: number;
  startTick: string | null;
}

/** Stop only the detached process created by this test's restart CLI, even if it never published discovery. */
async function endReplacement({ pid, requestedAt, spawnedAt, startTick }: ReplacementProcess): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid replacement daemon PID');
  if (!Number.isSafeInteger(requestedAt) || !Number.isSafeInteger(spawnedAt) || requestedAt > spawnedAt) {
    throw new Error(`Invalid spawn interval for replacement daemon ${pid}`);
  }
  if (observedProcessExit(pid, startTick)) return;
  if (process.platform === 'win32') {
    // A held handle prevents PID reuse during the tree walk. Its creation time
    // also excludes a process that acquired this PID before we opened it.
    const script = `
      $ErrorActionPreference = 'Stop'
      try {
        $target = [Diagnostics.Process]::GetProcessById(${pid})
        $null = $target.Handle
      } catch [ArgumentException] { return } catch [InvalidOperationException] { return }
      try {
        $birth = ([DateTimeOffset]$target.StartTime).ToUnixTimeMilliseconds()
        if ($birth -lt ${requestedAt} -or $birth -gt ${spawnedAt} -or $target.HasExited) { return }
        & taskkill.exe /T /F /PID ${pid} | Out-Null
        if (!$target.WaitForExit(${DAEMON_STOP_TIMEOUT_MS})) { throw 'Replacement daemon did not exit' }
        exit 0
      } finally { $target.Dispose() }
    `;
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: CLI_BUDGET_MS + DAEMON_STOP_TIMEOUT_MS, windowsHide: true,
    });
    return;
  }
  if (process.platform === 'linux') {
    if (startTick === null) throw new Error(`Missing start tick for live replacement daemon ${pid}`);
  } else {
    // BSD ps reports the birth time to the second. The replacement is a
    // detached process group leader, so its group has the same ID as its PID.
    const result = await execFileAsync('ps', ['-p', String(pid), '-o', 'lstart='], {
      env: { ...process.env, LC_ALL: 'C' }, timeout: CLI_BUDGET_MS,
    }).catch(error => { if (observedProcessExit(pid, null)) return { stdout: '' }; throw error; });
    if (!result.stdout.trim()) return;
    const birth = Date.parse(result.stdout.trim());
    if (!Number.isFinite(birth)) throw new Error(`Could not read start time for replacement daemon ${pid}`);
    if (birth + 999 < requestedAt || birth > spawnedAt) return;
  }
  try { process.kill(-pid, 'SIGKILL'); }
  catch (error) { if (!observedProcessExit(pid, startTick)) throw error; }
  await eventually(() => observedProcessExit(pid, startTick), DAEMON_STOP_TIMEOUT_MS, 100, `replacement daemon ${pid} to exit`);
}

/** Supply a real standalone daemon for verbs whose precondition is a running daemon. */
async function withRunningDaemon(homeDir: string, env: NodeJS.ProcessEnv, run: () => Promise<void>): Promise<void> {
  const began = performance.now();
  const child = spawn(process.execPath, ['--import', timingProbe, distDaemonEntry], {
    env: { ...process.env, ...env, SHELLPUPPET_HOME: homeDir }, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stages = '';
  let spawned: number | undefined;
  child.once('spawn', () => { spawned = Math.round(performance.now() - began); });
  child.stderr.setEncoding('utf8').on('data', (text: string) => { stages = (stages + text).slice(-2000); });
  let spawnError: Error | undefined;
  child.once('error', error => { spawnError = error; });
  let closed = false;
  child.once('close', () => { closed = true; });
  let discovered: number | undefined;
  let healthy: number | undefined;
  const timings = () => ({ spawnMs: spawned, discoveryMs: discovered, healthMs: healthy,
    totalMs: Math.round(performance.now() - began), stages });
  try {
    await eventually(async () => {
      if (spawnError || child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Fixture daemon ended before health. ${JSON.stringify(timings())}`, { cause: spawnError });
      }
      const state = readDaemonState(homeDir);
      if (!state || state.pid !== child.pid) return false;
      discovered ??= Math.round(performance.now() - began);
      try {
        const response = await fetch(`http://127.0.0.1:${String(state.port)}/health`, { signal: AbortSignal.timeout(1500) });
        await response.arrayBuffer();
        return response.ok;
      } catch { return false; }
    }, CLI_BUDGET_MS, 100, 'the fixture daemon to answer /health', timings);
    healthy = Math.round(performance.now() - began);
    try { await run(); }
    catch (error) {
      throw new Error(`${String(error)}\nStandalone fixture timings ${JSON.stringify(timings())}`, { cause: error });
    }
  } finally {
    const pidFile = path.join(homeDir, 'restart-timings.log.pid');
    let replacement: ReplacementProcess | undefined;
    try {
      if (fs.existsSync(pidFile)) replacement = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as ReplacementProcess;
      if (readDaemonState(homeDir)) {
        const stopped = await cliFromHome(homeDir, 'daemon', 'stop', '--force');
        expect.soft(stopped.code, whatHappened(stopped, homeDir)).toBe(0);
      }
    } finally {
      try {
        if (replacement) await endReplacement(replacement);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await eventually(() => closed, DAEMON_STOP_TIMEOUT_MS, 100, 'standalone fixture process to close', timings);
      }
    }
    removeTempHome(homeDir);
  }
}

afterAll(async () => {
  await cli('daemon', 'stop', '--force');
  removeTempHome(home);
});

describe('shellpuppet CLI', () => {
  it('waits across sessions and lists only waiting prompts', async () => {
    const fixture = path.join(repoRoot, 'test', 'fixtures');
    const idle = await cli('start', '--no-viewer', '--no-shell', process.execPath, '-e', 'setInterval(() => {}, 500)');
    const dialog = await cli('start', '--no-viewer', '--no-shell', process.execPath,
      path.join(fixture, 'dialog-sink.mjs'),
      path.join(fixture, 'dialogs', 'opencode-permission-dialog.txt'),
      path.join(fixture, 'dialogs', 'opencode-permission-answered.txt'));
    expect(idle.code, whatHappened(idle)).toBe(0);
    expect(dialog.code, whatHappened(dialog)).toBe(0);
    const idleId = idle.stdout.split(/\s+/)[0]!;
    const dialogId = dialog.stdout.split(/\s+/)[0]!;
    try {
      const many = await cli('wait', idleId, dialogId, '--prompt', '--timeout', '15000', '--json');
      expect(many.code, whatHappened(many)).toBe(0);
      const result = JSON.parse(many.stdout) as { sessions: { id: string }[]; screen?: string };
      expect(result.sessions.map((s) => s.id)).toContain(dialogId);
      expect(result.sessions.map((s) => s.id)).not.toContain(idleId);
      expect(result).not.toHaveProperty('screen');
      const all = await cli('wait', '--prompt', '--now', '--json');
      expect((JSON.parse(all.stdout) as { sessions: { id: string }[] }).sessions.map((s) => s.id)).toContain(dialogId);
      const listed = await cli('list', '--waiting', '--json');
      expect((JSON.parse(listed.stdout) as { sessions: unknown[] }).sessions)
        .toContainEqual(expect.objectContaining({ id: dialogId, cwd: process.cwd() }));
      const single = await cli('wait', dialogId, '--prompt', '--json');
      expect(JSON.parse(single.stdout)).toHaveProperty('screen');
    } finally {
      await cli('kill', idleId);
      await cli('kill', dialogId);
    }
  }, 120_000);

  it('filters waiting questions in list and refuses a filtered screenshot without a signature', async () => {
    const question = 'Reveal the turquoise accordion? (y/n)';
    const encoded = Buffer.from(question).toString('base64');
    const started = await cli('start', '--no-viewer', '--no-shell', process.execPath,
      '-e', `console.log(Buffer.from('${encoded}','base64').toString()); setInterval(() => {}, 500)`);
    expect(started.code, whatHappened(started)).toBe(0);
    const id = started.stdout.split(/\s+/)[0]!;
    try {
      const state = readDaemonState(home);
      expect(state).not.toBeNull();
      await eventually(async () => {
        const listed = await api(state!.port, state!.token, '/sessions');
        return JSON.stringify(listed.body).includes(`"question":"${question}"`);
      }, 20_000);
      const plain = await cli('list');
      expect(plain.stdout).toContain(question);
      const hidden = await cli('list', '--hide-reasoning');
      expect(hidden.code, whatHappened(hidden)).toBe(0);
      expect(hidden.stdout).toContain(id);
      expect(hidden.stdout).toContain('WAITING');
      expect(hidden.stdout).not.toContain(question);
      const screenshot = await cli('screenshot', id, '--hide-reasoning');
      expect(screenshot.code, whatHappened(screenshot)).toBe(2);
      expect(screenshot.stderr).toContain('no agent signature');
    } finally {
      await cli('kill', id);
    }
  }, 60_000);

  it('drives a full session lifecycle end to end', async () => {
    // start: auto-starts the daemon (cold) and returns promptly regardless.
    const started = await cli(
      'start',
      '--no-shell',
      '--label',
      'cli-e2e',
      process.execPath,
      '-e',
      "console.log('cli-e2e-marker'); setInterval(() => {}, 200)",
    );
    expect(started.code, whatHappened(started)).toBe(0);
    expect(started.stdout).toMatch(/^s\d+ {2}cli-e2e/m);
    expect(started.stdout).toContain('link: http://127.0.0.1:');
    const id = /^(s\d+)/m.exec(started.stdout)?.[1] ?? '';

    // Every one-shot invocation must exit promptly: the §2.2 guarantee.
    // Warm calls skip the spawn entirely, so give the cold call headroom and
    // hold the warm ones to a tight bound.
    expect(started.elapsedMs).toBeLessThan(15_000);

    const wait = await cli('wait', id, '--text', 'cli-e2e-marker', '--timeout', '20000');
    expect(wait.code, whatHappened(wait)).toBe(0);
    expect(wait.stderr).toContain('matched');
    expect(wait.elapsedMs).toBeLessThan(8_000);

    const list = await cli('list');
    expect(list.code, whatHappened(list)).toBe(0);
    expect(list.stdout).toContain(id);
    expect(list.stdout).toContain('live');
    expect(list.stdout).not.toContain(process.cwd());
    const listJson = await cli('list', '--json');
    expect((JSON.parse(listJson.stdout) as { sessions: unknown[] }).sessions)
      .toContainEqual(expect.objectContaining({ id, cwd: process.cwd() }));

    const snap = await cli('snap', id);
    expect(snap.code, whatHappened(snap)).toBe(0);
    expect(snap.stdout).toContain('cli-e2e-marker');

    const json = await cli('snap', id, '--json');
    expect((JSON.parse(json.stdout) as { screen: string }).screen).toContain('cli-e2e-marker');

    const wider = await cli('snap', id, '--wider', '140x40', '--wider-timeout', '500', '--json');
    expect(wider.code, whatHappened(wider)).toBe(0);
    expect(JSON.parse(wider.stdout)).toMatchObject({ cols: 140, rows: 40, restored: true });

    // The verb, not just the route: `--read-only` has to be a flag the CLI
    // knows, or it slides into the positionals.
    const link = await cli('viewer-url', id, '--read-only');
    expect(link.code, whatHappened(link)).toBe(0);
    expect(link.stdout).toContain(`/view?s=${id}&vt=`);
    expect(link.stdout).toContain('watch-only');

    const killed = await cli('kill', id);
    expect(killed.code, whatHappened(killed)).toBe(0);
    expect(killed.stdout).toContain(`killed ${id}`);

    const after = await cli('list');
    expect(after.stdout).not.toContain(`${id} `);
  });

  it('screenshot writes a PNG where it was told and says so in JSON', async (context) => {
    // The verb, not the route: --out has to reach the file it names, and the
    // JSON has to carry what a script would branch on. Skipped where no
    // Chromium-family browser is installed, as in viewer-capture.
    if ((await findBrowser()) === null) {
      context.skip();
      return;
    }
    const started = await cli(
      'start',
      '--no-shell',
      '--label',
      'cli-shot',
      '--cols',
      '100',
      '--rows',
      '30',
      // Held, so the grid the JSON reports is the grid that was asked for.
      '--hold',
      process.execPath,
      '-e',
      "console.log('cli-shot-marker'); setInterval(() => {}, 200)",
    );
    expect(started.code, whatHappened(started)).toBe(0);
    const id = /^(s\d+)/m.exec(started.stdout)?.[1] ?? '';
    const painted = await cli('wait', id, '--text', 'cli-shot-marker', '--timeout', '20000');
    expect(painted.code, whatHappened(painted)).toBe(0);
    // The session must die whether the capture worked or not: left alive, it
    // would fail the daemon tests after it, because a daemon with a live
    // session will not stop.
    try {
      const out = path.join(home, 'cli-shot.png');
      const shot = await cliWithin(
        90_000,
        'screenshot',
        id,
        '--out',
        out,
        '--width',
        '800',
        '--height',
        '600',
        '--json',
      );
      expect(shot.code, whatHappened(shot)).toBe(0);
      const body = JSON.parse(shot.stdout) as Record<string, unknown>;
      expect(body['width']).toBe(800);
      expect(body['height']).toBe(600);
      expect(body['cols']).toBe(100);
      expect(body['rows']).toBe(30);
      expect(body['path']).toBe(path.resolve(out));
      // The bytes, not just the claim.
      expect(fs.readFileSync(out).subarray(0, 4).equals(PNG_SIGNATURE)).toBe(true);
    } finally {
      await cli('kill', id);
    }
  }, 150_000);

  it("exercises the README's five CLI steps", async () => {
    // This invocation (bare `node`, --no-shell) is the first thing any new
    // user runs, and it depends on PATH resolution. Keep the sequence in step
    // with the README's.
    const started = await cli('start', '--label', 'smoke', '--no-shell', 'node');
    expect(started.code, whatHappened(started)).toBe(0);
    const id = /^(s\d+)/m.exec(started.stdout)?.[1] ?? '';

    const wait = await cli('wait', id, '--quiet', '1000', '--timeout', '15000');
    expect(wait.code, whatHappened(wait)).toBe(0);

    const typed = await cli('type', id, '6 * 7', '--enter', '--verify');
    expect(typed.code, whatHappened(typed)).toBe(0);
    expect(typed.stdout).toContain('verified on screen');

    await eventually(async () => (await cli('snap', id)).stdout.includes('42'), 15_000);

    const killed = await cli('kill', id);
    expect(killed.code, whatHappened(killed)).toBe(0);
  });

  it("flags after the command belong to the command, not to shellpuppet", async () => {
    // Options go before the command; everything after passes through
    // verbatim, so `start goose --version` hands --version to Goose rather
    // than booting a full interactive Goose with its MCP fleet.
    const started = await cli('start', '--no-shell', '--label', 'passthrough', process.execPath,
      path.join(repoRoot, 'test', 'fixtures', 'passthrough-flag.mjs'), '--version');
    expect(started.code, whatHappened(started)).toBe(0);
    const id = /^(s\d+)/m.exec(started.stdout)?.[1] ?? '';
    const wait = await cli('wait', id, '--text', 'argument: --version', '--timeout', '15000', '--debounce', '300');
    expect(wait.code, whatHappened(wait)).toBe(0);
    expect(wait.stdout).toContain('argument: --version');
    await cli('kill', id);
  });

  it('type --verify confirms text landed in an echoing session', async () => {
    const echo = 'process.stdin.setRawMode(true); process.stdin.setEncoding("utf8"); ' +
      'process.stdin.on("data", chunk => process.stdout.write(chunk)); process.stdout.write("ready> ");';
    const started = await cli('start', '--no-shell', '--label', 'echo', process.execPath, '-e', echo);
    expect(started.code, whatHappened(started)).toBe(0);
    const id = /^(s\d+)/m.exec(started.stdout)?.[1] ?? '';
    try {
      // The ready prompt is printed only after the echo handler is installed.
      const ready = await cli('wait', id, '--text', 'ready>', '--timeout', '15000');
      expect(ready.code, whatHappened(ready)).toBe(0);

      const typed = await cli('type', id, '1 + 1', '--verify');
      const screenOnFailure = typed.code === 0 ? '' : (await cli('snap', id)).stdout;
      expect(typed.code, `${whatHappened(typed)}\nscreen after failed verification:\n${screenOnFailure}`).toBe(0);
      expect(typed.stdout).toContain('typed');
    } finally {
      if (id !== '') await cli('kill', id);
    }
  });

  it('type --verify reports swallowed input against a raw-mode app that discards it (§3.1)', async () => {
    // Raw mode disables PTY echo and the script never prints what it reads:
    // the deterministic stand-in for a TUI silently swallowing keystrokes.
    const started = await cli(
      'start',
      '--no-shell',
      process.execPath,
      '-e',
      "process.stdin.setRawMode(true); process.stdin.resume(); console.log('swallower-up')",
    );
    const id = /^(s\d+)/m.exec(started.stdout)?.[1] ?? '';
    const ready = await cli('wait', id, '--text', 'swallower-up', '--timeout', '15000');
    expect(ready.code, whatHappened(ready)).toBe(0);

    const typed = await cli('type', id, 'does-not-land', '--verify');
    expect(typed.code, whatHappened(typed)).toBe(1);
    expect(typed.stdout).toContain('did NOT appear');
    await cli('kill', id);
  });

  it('wait exits 3 when the condition does not hold, so scripts can branch', async () => {
    const started = await cli('start', '--no-shell', process.execPath, '-e', 'setInterval(() => {}, 200)');
    const id = /^(s\d+)/m.exec(started.stdout)?.[1] ?? '';
    const wait = await cli('wait', id, '--text', 'never-appears', '--timeout', '1500');
    expect(wait.code, whatHappened(wait)).toBe(3);
    expect(wait.stderr).toContain('NOT matched');
    await cli('kill', id);
  });

  it('find prints numbered hits and exits 0, and exits 3 with a fixed line when nothing matches', async () => {
    const started = await cli(
      'start',
      '--no-shell',
      process.execPath,
      '-e',
      "console.log('find-marker-one'); setInterval(() => {}, 200)",
    );
    const id = /^(s\d+)/m.exec(started.stdout)?.[1] ?? '';
    // Killed whatever happens, so a failure here leaves no live session for
    // the tests after it to trip over.
    try {
      await cli('wait', id, '--text', 'find-marker-one', '--timeout', '20000');

      const hit = await cli('find', id, 'find-marker-\\w+');
      expect(hit.code, whatHappened(hit)).toBe(0);
      expect(hit.stdout.trim().split('\n')).toEqual([expect.stringMatching(/^\d+: find-marker-one$/)]);
      expect(hit.stderr).toBe('');

      // The pattern names text that is on no line, so any echo of it would show.
      const miss = await cli('find', id, 'absent-pattern-xyz');
      expect(miss.code, whatHappened(miss)).toBe(3);
      expect(miss.stdout).toBe('');
      expect(miss.stderr.trim()).toBe('No matches.');

      // As JSON the empty result is printed, and the exit code still says so.
      const missJson = await cli('find', id, 'absent-pattern-xyz', '--json');
      expect(missJson.code, whatHappened(missJson)).toBe(3);
      expect((JSON.parse(missJson.stdout) as { matches: unknown[] }).matches).toEqual([]);
    } finally {
      await cli('kill', id);
    }
  });

  it('rejects input to an exited session with a clear error', async () => {
    const started = await cli('start', '--no-shell', process.execPath, '-e', 'process.exit(0)');
    const id = /^(s\d+)/m.exec(started.stdout)?.[1] ?? '';
    await eventually(async () => {
      const state = readDaemonState(home);
      if (state === null) return false;
      const list = await api(state.port, state.token, '/sessions');
      const sessions = list.body['sessions'] as { id: string; exited: boolean }[];
      return sessions.find((s) => s.id === id)?.exited === true;
    }, 15_000);

    const typed = await cli('type', id, 'anything');
    expect(typed.code, whatHappened(typed)).toBe(1);
    expect(typed.stderr).toContain('has exited');
    await cli('kill', id);
  });

  it('daemon status / stop / start round-trip', async () => {
    const roundTripHome = makeTempHome('shellpuppet-cli-round-trip-');
    const call = (verb: string) => runCli(roundTripHome, {},
      CLI_BUDGET_MS + (verb === 'stop' ? DAEMON_STOP_TIMEOUT_MS : 0), ['daemon', verb],
      ['--import', timingProbe]);
    await withRunningDaemon(roundTripHome, {}, async () => {
      const status = await call('status');
      expect(status.code, whatHappened(status, roundTripHome)).toBe(0);
      expect(status.stdout).toContain('running on port');
      expect(status.stdout).toContain('session environment clean');

      const stopped = await call('stop');
      expect(stopped.code, whatHappened(stopped, roundTripHome)).toBe(0);
      expect(stopped.stdout).toContain('stopped');
      const statusDown = await call('status');
      expect(statusDown.code, whatHappened(statusDown, roundTripHome)).toBe(0);
      expect(statusDown.stdout).toContain('not running');

      const trace = path.join(roundTripHome, 'restart-timings.log');
      // The replacement ignores stdio. Inherit the probe into both processes
      // and keep its output in this test's private home until the assertion.
      const startedAgain = await runCli(roundTripHome, {
        NODE_OPTIONS: [process.env['NODE_OPTIONS'], `--import=${timingProbe}`].filter(Boolean).join(' '),
        SP_TEST_START_TIMINGS: trace, SP_TEST_START_ORIGIN_NS: String(process.hrtime.bigint()),
      }, CLI_BUDGET_MS, ['daemon', 'start']);
      const stages = fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8') : '';
      const missing = [
        ['client home check', /\[cli \+\d+ ms\] home permission check started/],
        ['replacement spawn', /\] daemon spawned/],
        ['daemon home check', /\[daemon \+\d+ ms\] home permission check started/],
        ['daemon home verified', /\[daemon \+\d+ ms\] home permission check passed/],
        ['health reply', /\] health HTTP/],
      ] as const;
      const unseen = missing.filter(([, event]) => !event.test(stages)).map(([name]) => name);
      expect(startedAgain.code, `${whatHappened(startedAgain, roundTripHome)}\nReplacement stages:\n${stages}` +
        `Unobserved: ${unseen.join(', ') || 'none'}`).toBe(0);
      expect(fs.existsSync(`${trace}.pid`), 'The restart CLI recorded its replacement PID').toBe(true);
      expect(startedAgain.stdout).toContain('started on port');
    });
  }, 7 * CLI_BUDGET_MS + 4 * DAEMON_STOP_TIMEOUT_MS);

  it('daemon stop refuses politely while a session is live', async () => {
    const started = await cli('start', '--no-shell', process.execPath, '-e', 'setInterval(() => {}, 200)');
    const id = /^(s\d+)/m.exec(started.stdout)?.[1] ?? '';

    const refused = await cli('daemon', 'stop');
    expect(refused.code, whatHappened(refused)).toBe(1);
    expect(refused.stderr).toContain('live session');

    await cli('kill', id);
    const stopped = await cli('daemon', 'stop');
    expect(stopped.code, whatHappened(stopped)).toBe(0);
  });

  it('audits CLI actions under the cli actor (§4.5)', () => {
    const lines = fs
      .readFileSync(path.join(home, 'audit.log'), 'utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as { actor: string; action: string });
    expect(lines.some((l) => l.actor === 'cli' && l.action === 'start')).toBe(true);
    expect(lines.some((l) => l.actor === 'cli' && l.action === 'kill')).toBe(true);
  });

  it('usage errors exit 2 with help pointers', async () => {
    for (const args of [['bogus-verb'], ['snap'], ['daemon', 'bogus']]) {
      const result = await cli(...args);
      expect(result.code, whatHappened(result)).toBe(2);
    }
    const help = await cli('help');
    expect(help.code, whatHappened(help)).toBe(0);
    expect(help.stdout).toContain('Usage:');
  });

  it('a request the daemon refuses as malformed exits 2; an operation that failed exits 1', async () => {
    // A script must be able to tell "I asked wrongly" from "it did not work"
    // without reading the message. A 400 is the daemon refusing the caller's
    // own input, which is the same class of mistake as a flag this CLI
    // rejects itself.
    const started = await cli('start', '--no-shell', process.execPath, '-e', 'setInterval(() => {}, 200)');
    const id = /^(s\d+)/m.exec(started.stdout)?.[1] ?? '';
    try {
      const badRegex = await cli('wait', id, '--regex', '(unclosed', '--timeout', '2000');
      expect(badRegex.code, whatHappened(badRegex)).toBe(2);
      expect(badRegex.stderr).toContain('error (400)');

      const badGrid = await cli('resize', id, '5000', '30');
      expect(badGrid.code, whatHappened(badGrid)).toBe(2);

      // Not the caller's input: the session is not there. That is the
      // operation failing, and it stays 1.
      const gone = await cli('kill', 's99999');
      expect(gone.code, whatHappened(gone)).toBe(1);
      expect(gone.stderr).toContain('error (404)');
    } finally {
      await cli('kill', id);
    }
  });

  it('daemon start, stop and restart answer in JSON when asked', async () => {
    // `--help` says every verb accepts --json, these three included. A home
    // of its own, so stopping and restarting here cannot disturb the daemon
    // the rest of this file is using.
    const jsonHome = makeTempHome('shellpuppet-cli-json-');
    try {
      const started = await cliFromHome(jsonHome, 'daemon', 'start', '--json');
      expect(started.code, whatHappened(started, jsonHome)).toBe(0);
      const startBody = JSON.parse(started.stdout) as Record<string, unknown>;
      expect(startBody['running']).toBe(true);
      expect(typeof startBody['port']).toBe('number');
      expect(typeof startBody['version']).toBe('string');

      const again = await cliFromHome(jsonHome, 'daemon', 'start', '--json');
      expect(JSON.parse(again.stdout)).toMatchObject({ running: true, port: startBody['port'] });

      const restarted = await cliFromHome(jsonHome, 'daemon', 'restart', '--reopen-dashboards', '--json');
      expect(restarted.code, whatHappened(restarted, jsonHome)).toBe(0);
      expect(JSON.parse(restarted.stdout)).toMatchObject({ running: true });
      const layoutPath = path.join(jsonHome, 'dashboard-layout.json');
      await eventually(() => (JSON.parse(fs.readFileSync(layoutPath, 'utf8')) as { restorePending: boolean }).restorePending === false);
      expect(JSON.parse(fs.readFileSync(layoutPath, 'utf8'))).toMatchObject({ version: 2, restorePending: false, windows: [] });

      const stopped = await cliFromHome(jsonHome, 'daemon', 'stop', '--reopen-dashboards', '--json');
      expect(stopped.code, whatHappened(stopped, jsonHome)).toBe(0);
      expect(JSON.parse(stopped.stdout)).toEqual({ running: false, stopped: true });
      const saved = await cliFromHome(jsonHome, 'dashboard', 'layout', '--saved', '--json');
      expect(saved.code, whatHappened(saved, jsonHome)).toBe(0);
      expect(JSON.parse(saved.stdout)).toMatchObject({ restorePending: true, windows: [] });
      expect(JSON.parse((await cliFromHome(jsonHome, 'daemon', 'status', '--json')).stdout)).toMatchObject({ running: false });

      // And a stop with nothing to stop reads the same to a script.
      const again2 = await cliFromHome(jsonHome, 'daemon', 'stop', '--json');
      expect(JSON.parse(again2.stdout)).toEqual({ running: false, stopped: true });
    } finally {
      await cliFromHome(jsonHome, 'daemon', 'stop', '--force');
      removeTempHome(jsonHome);
    }
  }, 120_000);

  it('start says when a viewer window opened, and prints no link', async () => {
    // A home whose "browser" is Node: the launcher spawns it detached and
    // reports a window opened (Node exits at once, which is beside the point),
    // and the start prints no link, because the window holds the only grant.
    // The shared `home` above opens nothing, which is why its starts print a
    // URL.
    const windowHome = makeTempHome('shellpuppet-cli-window-');
    fs.writeFileSync(
      path.join(windowHome, 'config.json'),
      JSON.stringify({ viewer: { launchMode: 'isolated-app', browserPath: process.execPath } }),
    );
    try {
      const started = await cliFromHome(
        windowHome,
        'start',
        '--no-shell',
        '--label',
        'cli-window',
        process.execPath,
        '-e',
        'setInterval(() => {}, 200)',
      );
      expect(started.code, whatHappened(started, windowHome)).toBe(0);
      expect(started.stdout).toMatch(/^viewer: window opened \(viewer-url s\d+ mints a link\)$/m);
      expect(started.stdout).not.toContain('vt=');

      const asJson = await cliFromHome(
        windowHome,
        'start',
        '--json',
        '--no-shell',
        process.execPath,
        '-e',
        'setInterval(() => {}, 200)',
      );
      expect(asJson.code, whatHappened(asJson, windowHome)).toBe(0);
      const body = JSON.parse(asJson.stdout) as Record<string, unknown>;
      expect(body['viewer']).toEqual({ opened: true, mode: 'isolated-app' });
      expect(body['viewerUrl']).toBeUndefined();
    } finally {
      await cliFromHome(windowHome, 'daemon', 'stop', '--force');
      removeTempHome(windowHome);
    }
  }, 120_000);

  it('starts in the dashboard by default and reuses the pending window', async () => {
    const windowHome = makeTempHome('shellpuppet-cli-default-dashboard-');
    fs.writeFileSync(path.join(windowHome, 'config.json'), JSON.stringify({ viewer: { browserPath: process.execPath } }));
    try {
      const first = await cliFromHome(windowHome, 'start', '--no-shell', process.execPath, '-e', 'setInterval(() => {}, 200)');
      expect(first.code, whatHappened(first, windowHome)).toBe(0);
      expect(first.stdout).toContain('viewer: opened in the dashboard');
      expect(first.stdout).not.toContain('dt=');
      const second = await cliFromHome(windowHome, 'start', '--no-shell', process.execPath, '-e', 'setInterval(() => {}, 200)');
      expect(second.code, whatHappened(second, windowHome)).toBe(0);
      expect(second.stdout).toContain('dashboard window launch is in progress');
      expect(second.stdout).toContain('shellpuppet viewer-url');
      expect(second.stdout).not.toContain('dt=');
    } finally {
      await cliFromHome(windowHome, 'daemon', 'stop', '--force');
      removeTempHome(windowHome);
    }
  }, 120_000);

  it('dashboard opens the isolated window, prints no link, and fails without a fallback', async () => {
    // Node stands in for the isolated browser, so no window opens on the
    // machine running the suite. `launchMode` says default-browser on purpose:
    // the dashboard command must still use the isolated profile. COMSPEC
    // points at nothing so a regression that reaches the system opener fails
    // here instead of opening a real browser.
    const windowHome = makeTempHome('shellpuppet-cli-dashboard-');
    fs.writeFileSync(
      path.join(windowHome, 'config.json'),
      JSON.stringify({
        viewer: { launchMode: 'default-browser', browserPath: process.execPath },
      }),
    );
    const env = { COMSPEC: path.join(windowHome, 'no-such-command.exe') };
    await withRunningDaemon(windowHome, env, async () => {
      const opened = await cliFromHomeWithEnv(windowHome, env, 'dashboard');
      expect(opened.code, whatHappened(opened, windowHome)).toBe(0);
      expect(opened.stdout.trim()).toBe('dashboard: window opened');
      expect(opened.stdout).not.toContain('dt=');
      expect(opened.stdout).not.toContain('/dashboard?');
      expect(opened.stderr).not.toContain('dt=');

      const asJson = await cliFromHomeWithEnv(windowHome, env, 'dashboard', '--json');
      expect(asJson.code, whatHappened(asJson, windowHome)).toBe(0);
      expect(JSON.parse(asJson.stdout)).toEqual({ opened: true });
      expect(asJson.stdout).not.toContain('dt=');
      expect(asJson.stdout).not.toContain('/dashboard?');

      const auditPath = path.join(windowHome, 'audit.log');
      const audit = fs.existsSync(auditPath) ? fs.readFileSync(auditPath, 'utf8') : '';
      const log = fs.existsSync(daemonLogPath(windowHome))
        ? fs.readFileSync(daemonLogPath(windowHome), 'utf8')
        : '';
      expect(audit).toContain('"action":"grant-mint"');
      expect(log).toContain('dashboard window opened');
      expect(`${audit}\n${log}`).not.toContain('dt=');
      expect(`${audit}\n${log}`).not.toContain('/dashboard?');
    });
  }, 4 * CLI_BUDGET_MS + 2 * DAEMON_STOP_TIMEOUT_MS);

  it('dashboard fails with a clear message and no link when no isolated window can open', async () => {
    const noWindowHome = makeTempHome('shellpuppet-cli-dashboard-none-');
    fs.writeFileSync(
      path.join(noWindowHome, 'config.json'),
      JSON.stringify({
        viewer: {
          launchMode: 'isolated-app',
          browserPath: path.join(noWindowHome, 'absent-browser.exe'),
        },
      }),
    );
    try {
      const failed = await cliFromHomeWithEnv(
        noWindowHome,
        { COMSPEC: path.join(noWindowHome, 'no-such-command.exe') },
        'dashboard',
      );
      expect(failed.code, whatHappened(failed, noWindowHome)).toBe(1);
      expect(failed.stderr, whatHappened(failed, noWindowHome)).toContain('The dashboard window did not open');
      expect(failed.stderr).toContain('viewer.browserPath');
      expect(failed.stdout).not.toContain('dt=');
      expect(failed.stderr).not.toContain('dt=');
      expect(failed.stderr).not.toContain('/dashboard?');
      const log = fs.existsSync(daemonLogPath(noWindowHome))
        ? fs.readFileSync(daemonLogPath(noWindowHome), 'utf8')
        : '';
      expect(log).not.toContain('dt=');
      expect(log).not.toContain('/dashboard?');
    } finally {
      await cliFromHome(noWindowHome, 'daemon', 'stop', '--force');
      removeTempHome(noWindowHome);
    }
  }, 120_000);

  it('result prints the agent answer alone, and snap --hide-reasoning refuses a session with no signature', async () => {
    // A session that draws a screen captured from Qoder, started as that agent
    // through node, the way a launcher script would start it.
    const fixtures = path.join(repoRoot, 'test', 'fixtures', 'reasoning');
    const meta = JSON.parse(
      fs.readFileSync(path.join(fixtures, 'qoder-answered-after-reasoning.json'), 'utf8'),
    ) as { cols: number; rows: number };
    const file = path.join(fixtures, 'qoder-answered-after-reasoning.ansi');
    const script =
      `process.stdout.write(require('fs').readFileSync(${JSON.stringify(file)}, 'utf8')); ` +
      'setInterval(() => {}, 500)';
    const started = await cli(
      'start',
      '--no-shell',
      '--hold',
      '--agent',
      'qoder',
      '--cols',
      String(meta.cols),
      '--rows',
      String(meta.rows),
      process.execPath,
      '-e',
      script,
    );
    expect(started.code, whatHappened(started)).toBe(0);
    const id = /^(s\d+)/m.exec(started.stdout)?.[1] ?? '';
    try {
      await eventually(async () => (await cli('snap', id)).stdout.includes('Type your message'), 30_000);
      const result = await cli('result', id);
      expect(result.code, whatHappened(result)).toBe(0);
      expect(result.stdout.trim()).toBe('▪ MANGO');
      const flaggedResult = await cli('result', id, '--hide-reasoning');
      expect(flaggedResult.code, whatHappened(flaggedResult)).toBe(0);
      expect(flaggedResult.stdout).toBe(result.stdout);
      const hidden = await cli('snap', id, '--hide-reasoning');
      expect(hidden.code, whatHappened(hidden)).toBe(0);
      expect(hidden.stdout).not.toMatch(/^ │ /m);
      expect(hidden.stdout).toMatch(/^\[reasoning hidden: \d+ lines?\]$/m);
    } finally {
      await cli('kill', id);
    }

    const plain = await cli('start', '--no-shell', process.execPath, '-e', 'setInterval(() => {}, 500)');
    const plainId = /^(s\d+)/m.exec(plain.stdout)?.[1] ?? '';
    try {
      const refused = await cli('snap', plainId, '--hide-reasoning');
      expect(refused.code, whatHappened(refused)).toBe(2);
      expect(refused.stdout).toBe('');
      expect(refused.stderr).toMatch(/no agent signature/);
      const noResult = await cli('result', plainId);
      expect(noResult.code, whatHappened(noResult)).toBe(2);
    } finally {
      await cli('kill', plainId);
    }
  }, 120_000);

  it('wait --hide-reasoning matches only the visible answer', async () => {
    const fixtures = path.join(repoRoot, 'test', 'fixtures', 'reasoning');
    const meta = JSON.parse(fs.readFileSync(path.join(fixtures, 'qoder-answered-after-reasoning.json'), 'utf8')) as { cols: number; rows: number };
    const file = path.join(fixtures, 'qoder-answered-after-reasoning.ansi');
    const script = `process.stdout.write(require('fs').readFileSync(${JSON.stringify(file)}, 'utf8')); setInterval(() => {}, 500)`;
    const started = await cli('start', '--no-shell', '--hold', '--agent', 'qoder', '--cols', String(meta.cols), '--rows', String(meta.rows), process.execPath, '-e', script);
    expect(started.code, whatHappened(started)).toBe(0);
    const id = /^(s\d+)/m.exec(started.stdout)?.[1] ?? '';
    try {
      await eventually(async () => (await cli('snap', id)).stdout.includes('Type your message'), 30_000);
      const raw = await cli('wait', id, '--text', 'Thinking', '--timeout', '0', '--json');
      expect(raw.code, whatHappened(raw)).toBe(0);
      const hidden = await cli('wait', id, '--text', 'Thinking', '--timeout', '250', '--hide-reasoning', '--json');
      expect(hidden.code, whatHappened(hidden)).toBe(3);
      expect(JSON.parse(hidden.stdout) as { matched: boolean }).toMatchObject({ matched: false });
      const answer = await cli('wait', id, '--text', 'MANGO', '--timeout', '1000', '--hide-reasoning', '--json');
      expect(answer.code, whatHappened(answer)).toBe(0);
      const answerBody = JSON.parse(answer.stdout) as { matched: boolean; screen: string };
      expect(answerBody.matched).toBe(true);
      expect(answerBody.screen).toContain('MANGO');
    } finally {
      await cli('kill', id);
    }
  }, 120_000);

  it('daemon status names what passthrough hands every session, never the values (ADR-008)', async () => {
    // The daemon inherits the environment of the CLI that starts it, so a
    // credential-shaped variable set here is one passthrough would pass on.
    const leakyHome = makeTempHome('shellpuppet-cli-passthrough-');
    // launchMode no-window, as makeTempHome wrote before this replaced it. Under
    // the product default the daemon looks for a browser as it starts, and on
    // macOS that look holds the daemon for 5 to 10 s, longer than
    // `daemon start` waits for a new daemon to answer (viewerLauncher.ts).
    fs.writeFileSync(
      path.join(leakyHome, 'config.json'),
      JSON.stringify({ viewer: { launchMode: 'no-window' }, sessionEnv: 'passthrough' }),
    );
    process.env['SHELLPUPPET_CLI_CANARY_TOKEN'] = 'cli-canary-value-5e2a';
    try {
      const started = await cliFromHome(leakyHome, 'daemon', 'start');
      expect(started.code, whatHappened(started, leakyHome)).toBe(0);

      const status = await cliFromHome(leakyHome, 'daemon', 'status');
      expect(status.code, whatHappened(status, leakyHome)).toBe(0);
      expect(status.stdout).toContain('session environment passthrough');
      expect(status.stderr).toContain('SHELLPUPPET_CLI_CANARY_TOKEN');
      expect(status.stdout + status.stderr).not.toContain('cli-canary-value-5e2a');

      const json = await cliFromHome(leakyHome, 'daemon', 'status', '--json');
      const sessionEnv = (JSON.parse(json.stdout) as { sessionEnv: { mode: string; exposed: string[] } })
        .sessionEnv;
      expect(sessionEnv.mode).toBe('passthrough');
      expect(sessionEnv.exposed).toContain('SHELLPUPPET_CLI_CANARY_TOKEN');
      expect(json.stdout).not.toContain('cli-canary-value-5e2a');
    } finally {
      delete process.env['SHELLPUPPET_CLI_CANARY_TOKEN'];
      await cliFromHome(leakyHome, 'daemon', 'stop', '--force');
      removeTempHome(leakyHome);
    }
  }, 120_000);

  it('--help and -h print usage and exit 0 without touching the daemon', async () => {
    // Asking for help must not start a daemon the user never asked for, and
    // the unknown-verb branch runs AFTER ensureDaemon().
    // A home of its own: the shared one has a daemon up from earlier tests,
    // so only a fresh directory can show that help started nothing.
    const helpHome = makeTempHome('shellpuppet-help-');
    try {
      const long = await cliFromHome(helpHome, '--help');
      expect(long.code, whatHappened(long, helpHome)).toBe(0);
      expect(long.stdout).toContain('Usage:');

      const short = await cliFromHome(helpHome, '-h');
      expect(short.code, whatHappened(short, helpHome)).toBe(0);
      expect(short.stdout).toContain('Usage:');

      // Usage and exit 0 would also hold for a build that asked for the
      // daemon first and answered afterwards. The file the daemon publishes
      // on start is what says whether one was started.
      expect(fs.existsSync(path.join(helpHome, 'daemon.json'))).toBe(false);
    } finally {
      removeTempHome(helpHome);
    }
  });
});

describe('shellpuppet CLI: value flags', () => {
  it('--purpose consumes its value instead of leaking it as the command', async () => {
    // A value-taking flag missing from VALUE_FLAGS does not fail loudly: it
    // becomes boolean true and its value slides into the positionals, so the
    // FIRST WORD of the purpose is treated as the program to run.
    const started = await cli(
      'start',
      '--no-shell',
      '--label',
      'purpose-flag',
      '--purpose',
      'Fix the failing login test',
      process.execPath,
      '-e',
      'setInterval(() => {}, 200)',
    );
    expect(started.code, whatHappened(started)).toBe(0);
    const id = started.stdout.trim().split(/\s+/)[0] ?? '';
    expect(id).not.toBe('');

    const state = readDaemonState(home);
    expect(state).not.toBeNull();
    const listed = await api(state!.port, state!.token, '/sessions');
    const mine = (listed.body as unknown as {
      sessions: { id: string; purpose: string; command: string; exited: boolean }[];
    }).sessions.find((s) => s.id === id);

    expect(mine?.purpose).toBe('Fix the failing login test');
    // The command must still be node, not the first word of the purpose.
    expect(mine?.command).toBe(process.execPath);
    expect(mine?.exited).toBe(false);

    await cli('kill', id);
  });
});
