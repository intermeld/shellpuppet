import { EventEmitter, getEventListeners } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as fs from 'node:fs';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NULL_LOGGER } from '../../src/core/types.js';
import { observedProcessExit } from '../../src/daemon/liveness.js';
import { CaptureFailure, captureViewer, sweepCaptureProfiles } from '../../src/daemon/screenshot.js';
import { Daemon } from '../../src/daemon/server.js';
import type { Session } from '../../src/core/session.js';
import { reloadDashboard } from '../integration/dashboardReload.js';
import { captureViewerHint } from '../integration/viewerHint.js';

const commands: string[] = [];
const browsers: string[] = [];
const testProfiles: string[] = [];
const shutdownSignals: string[] = [];
let ignoresShutdown: ((signal: string) => boolean) | undefined;
let exitDelayMs = 0;
let navigationMs = 0;
let stallCommand: ((method: string, sessionId?: string) => boolean) | undefined;
let failCommand: ((method: string, params: { targetId?: string }) => boolean) | undefined;
let created = 0;
let replyOverride: ((method: string, expression?: string) => Record<string, unknown> | undefined) | undefined;
let raceReload = false;
let noDevTools = false;
let signalOnStart = false;
let portDelayMs = 0;
let connectDelayMs = 0;

vi.mock('../../src/daemon/liveness.js', async original => ({
  ...await original<typeof import('../../src/daemon/liveness.js')>(),
  observedProcessExit: vi.fn(),
}));
vi.mock('../../src/daemon/viewerLauncher.js', async original => ({
  ...await original<typeof import('../../src/daemon/viewerLauncher.js')>(),
  findBrowser: () => Promise.resolve('test'),
}));

// Announce a private DevTools endpoint using the same file as Chromium.
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  spawn: (_command: string, args: string[]) => {
    const profile = args.find(arg => arg.startsWith('--user-data-dir='))!.slice('--user-data-dir='.length);
    testProfiles.push(profile);
    const child = new EventEmitter();
    const stderr = new PassThrough();
    if (!noDevTools) {
      const publish = () => {
        const portFile = join(profile, 'DevToolsActivePort');
        writeFileSync(portFile, '1\n/devtools/browser/test');
        if (portDelayMs) {
          fs.utimesSync(portFile, new Date(Date.now()), new Date(Date.now()));
          stderr.write('DevTools listening on ws://127.0.0.1/private-endpoint\nFontconfig error: /private/font\n');
        }
      };
      if (portDelayMs) setTimeout(publish, portDelayMs);
      else publish();
    }
    if (noDevTools) {
      fs.mkdirSync(join(profile, 'Default'));
      writeFileSync(join(profile, 'SingletonLock'), '');
      queueMicrotask(() => stderr.write('profile lock at /private/home/secret-user\n'));
    }
    browsers.push('start');
    let terminating = false;
    const exit = () => {
      browsers.push('stop');
      child.emit('exit');
    };
    const kill = (signal = 'SIGTERM') => {
      shutdownSignals.push(signal);
      if (terminating || ignoresShutdown?.(signal)) return true;
      terminating = true;
      if (exitDelayMs > 0) setTimeout(exit, exitDelayMs);
      else exit();
      return true;
    };
    const process = Object.assign(child, { pid: 100, exitCode: null, signalCode: null as string | null, stderr,
      unref: vi.fn(), kill });
    if (signalOnStart) queueMicrotask(() => { process.signalCode = 'SIGKILL'; process.emit('exit'); });
    if (portDelayMs) queueMicrotask(() => child.emit('spawn'));
    return process;
  },
}));

// The socket never opens a network connection, so command and teardown
// deadlines can be tested on one clock.
vi.mock('ws', async original => ({ ...await original<typeof import('ws')>(), default: class extends EventEmitter {
  private replacementLoaded = false;

  constructor() {
    super();
    if (connectDelayMs) setTimeout(() => this.emit('open'), connectDelayMs);
    else queueMicrotask(() => this.emit('open'));
  }
  close() { this.emit('close'); }
  terminate() { this.close(); }
  send(data: string) {
    const { id, method, params, sessionId } = JSON.parse(data) as {
      id: number; method: string; params: { expression?: string; targetId?: string; loaderId?: string }; sessionId?: string;
    };
    commands.push(method);
    if (method === 'Target.setDiscoverTargets') this.emit('message', JSON.stringify({
      method: 'Target.targetCreated', params: { targetInfo: { targetId: 'initial', type: 'page', url: 'about:blank' } },
    }));
    if (method === 'Target.createTarget') created++;
    if (raceReload && method === 'Page.getFrameTree') {
      this.emit('message', JSON.stringify({ id, result: { frameTree: { frame: { id: 'top', loaderId: 'original' } } } }));
      return;
    }
    if (raceReload && method === 'Page.reload') {
      expect(params.loaderId).toBe('original');
      const loaded = (frameId: string, loaderId: string) => this.emit('message', JSON.stringify({
        method: 'Page.lifecycleEvent', sessionId, params: { name: 'load', frameId, loaderId },
      }));
      this.emit('message', JSON.stringify({ id, result: {} }));
      setTimeout(() => loaded('top', 'original'), 1);
      setTimeout(() => loaded('child', 'replacement'), 2);
      setTimeout(() => {
        this.replacementLoaded = true;
        loaded('top', 'replacement');
      }, 3);
      return;
    }
    if (raceReload && method === 'Runtime.evaluate' && (params.expression?.includes('location.reload()') ||
        params.expression === 'restored Focus width' && !this.replacementLoaded)) {
      this.emit('message', JSON.stringify({ id, error: { code: -32000, message: 'Execution context was destroyed.' } }));
      return;
    }
    if (stallCommand?.(method, sessionId)) return;
    if (failCommand?.(method, params)) {
      queueMicrotask(() => this.emit('message', JSON.stringify({ id,
        error: { code: -32602, message: 'No target with given id' } })));
      return;
    }
    const override = replyOverride?.(method, params.expression);
    if (override) {
      queueMicrotask(() => this.emit('message', JSON.stringify({ id, ...override })));
      return;
    }
    const delay = method === 'Page.navigate' ? navigationMs : params.expression === 'interaction' ? 8_000 : 0;
    if (method === 'Page.navigate') setTimeout(() => this.emit('message', JSON.stringify({
      method: 'Page.frameNavigated', sessionId, params: { frame: { loaderId: 'viewer' } },
    })), delay + 1);
    setTimeout(() => this.emit('message', JSON.stringify({ id, result: {
      targetId: 'fresh-' + created, sessionId: params.targetId, loaderId: 'viewer',
      result: { value: method === 'Runtime.evaluate' && params.expression?.includes('querySelectorAll') ? []
        : method === 'Runtime.evaluate' && params.expression?.includes('__shellpuppetCoverRows') ? [0]
          : method === 'Runtime.evaluate' && params.expression?.includes('__shellpuppetCoveredRows')
            ? { indices: [0], invalidated: false } : true },
    } })), delay);
  }
} }));

beforeEach(() => {
  vi.mocked(observedProcessExit).mockReset().mockReturnValue(false);
  commands.length = 0;
  browsers.length = 0;
  shutdownSignals.length = 0;
  ignoresShutdown = undefined;
  exitDelayMs = 0;
  created = 0;
  navigationMs = 0;
  stallCommand = undefined;
  failCommand = undefined;
  replyOverride = undefined;
  raceReload = false;
  noDevTools = false;
  signalOnStart = false;
  portDelayMs = 0;
  connectDelayMs = 0;
  vi.useFakeTimers({ now: 0 });
  // Keep profile removal on the fake clock. A real asynchronous file-system
  // operation can lose to the one-second fake timer while time jumps forward.
  vi.spyOn(fs.promises, 'rm').mockImplementation((target, options) => {
    fs.rmSync(target, options);
    return Promise.resolve();
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  // A simulated browser that never exits deliberately leaves its profile behind.
  for (const dir of testProfiles.splice(0)) {
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('detaches the stop listener after each timed-out DevTools connection', async () => {
  const { signal } = new AbortController();
  connectDelayMs = 20_000;
  for (let i = 0; i < 4; i++) {
    const result = captureViewer({ ...shot, timeoutMs: 1_000, stop: signal }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(await result).toMatchObject({ stage: 'DevTools connection' });
    expect.soft(getEventListeners(signal, 'abort')).toHaveLength(0);
  }
});

it('records safe process, profile and stderr facts when Chromium never publishes its endpoint', async () => {
  noDevTools = true;
  const raw = vi.fn();
  const outcome = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    timeoutMs: 1_000, onBrowserStartupStderr: raw }).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(1_100);
  const error = await outcome;
  expect(error).toBeInstanceOf(CaptureFailure);
  expect((error as CaptureFailure).browserStartup).toMatchObject({
    browserKind: 'other', process: 'running', exitCode: null, signal: null, profileEntries: 2,
    profileMarkers: ['SingletonLock', 'Default'], portFile: 'absent',
    stderrHints: ['profile-lock'],
  });
  expect(raw).toHaveBeenCalledWith('profile lock at /private/home/secret-user\n');
  expect(String(error)).not.toContain('secret-user');
});

it('reports a browser killed by a signal before waiting out the capture budget', async () => {
  noDevTools = true;
  signalOnStart = true;
  const outcome = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    timeoutMs: 1_000 }).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(150);
  const error = await outcome;
  expect(error).toBeInstanceOf(CaptureFailure);
  expect((error as CaptureFailure).elapsedMs).toBeLessThan(1_000);
  expect((error as CaptureFailure).browserStartup).toMatchObject({ process: 'exited', signal: 'SIGKILL' });
});

it('retains startup and command timings when a late endpoint leaves no time for a replacement browser', async () => {
  portDelayMs = 26_450;
  connectDelayMs = 6_500;
  exitDelayMs = 800;
  stallCommand = method => method === 'Page.enable' || method === 'Target.createTarget';
  const raw = vi.fn();
  const spawned = vi.fn();
  const outcome = captureViewer({ browser: 'test', viewerUrl: 'http://localhost/viewer?grant=private-grant',
    width: 800, height: 600, drive: true, probeOnly: true, probe: 'ready', timeoutMs: 35_000,
    onBrowserStartupStderr: raw, onBrowserSpawn: spawned }).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(36_000);
  const error = await outcome;
  expect(error).toBeInstanceOf(CaptureFailure);
  expect(error).toMatchObject({ stage: 'page setup', method: 'Target.createTarget', timings: {
    profileReadyMs: 0, browserSpawnMs: 0, browserSpawnEventMs: 0, portFileWrittenMs: 26_450,
    browserReadyMs: 26_500, firstStderrMs: 26_450, devToolsListeningMs: 26_450,
    devToolsConnectedMs: 33_000, restartRemainingMs: 0,
  }, browserStartup: {
    process: 'running', portFile: 'valid', stderrHints: ['fonts'],
    stderrHintMs: { fonts: 26_450 },
  } });
  const trace = (error as CaptureFailure).browserStartup?.setupCommands;
  expect(trace?.find(command => command.method === 'Page.enable')).toMatchObject({ outcome: 'timeout' });
  expect(trace?.find(command => command.method === 'Target.createTarget'))
    .toMatchObject({ outcome: 'timeout', budgetMs: 500, durationMs: 500 });
  expect(String(error)).toContain('restartBlocked=deadline-exhausted');
  expect(String(error)).not.toMatch(/private-(?:grant|endpoint)|\/private\/font/);
  expect(raw).not.toHaveBeenCalled();
  expect(spawned).toHaveBeenCalledOnce();
  expect(browsers).toEqual(['start', 'stop']);
  expect(commands).not.toContain('Page.navigate');
});

it('loses the evaluation context when the Focus reload commits before its script replies', async () => {
  raceReload = true;
  const probeError = vi.fn<(error: unknown) => void>();
  const outcome = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    drive: true, probeOnly: true, probe: 'ready', timeoutMs: 1000,
    interact: async ({ evaluate }) => {
      try {
        await evaluate('window.__focusBeforeReload = true; location.reload()');
        return await evaluate('restored Focus width');
      } catch (error) {
        probeError(error);
        throw error;
      }
    },
  }).catch((error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(999);
  expect(await outcome).toContain('capture stage=interaction');
  expect(probeError).toHaveBeenCalledOnce();
  const failure = probeError.mock.lastCall?.[0];
  expect(failure).toMatchObject({
    method: 'Runtime.evaluate', code: -32000, lostContext: true,
  });
  expect(String(failure)).toContain('Runtime.evaluate returned a DevTools error');
});

it('probes the restored Focus width only after the replacement top-level document loads', async () => {
  raceReload = true;
  const outcome = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    drive: true, probeOnly: true, probe: 'ready', timeoutMs: 1000,
    interact: async page => {
      await reloadDashboard(page, 1000);
      return page.evaluate('restored Focus width');
    },
  });
  const verified = expect(outcome).resolves.toMatchObject({ probe: true });
  await vi.advanceTimersByTimeAsync(999);
  await verified;
  expect(commands.slice(-4)).toEqual(['Page.setLifecycleEventsEnabled', 'Page.getFrameTree', 'Page.reload', 'Runtime.evaluate']);
});

it('replaces a blank target that never enables its page before navigating once', async () => {
  stallCommand = (method, sessionId) => method === 'Page.enable' && sessionId === 'initial';
  const outcome = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    drive: true, probeOnly: true, probe: 'ready', timeoutMs: 1000 });
  await vi.advanceTimersByTimeAsync(999);
  expect((await outcome).probe).toBe(true);
  expect(commands.filter(method => ['Page.enable', 'Target.createTarget', 'Target.closeTarget', 'Page.navigate'].includes(method)))
    .toEqual(['Page.enable', 'Target.createTarget', 'Target.closeTarget', 'Page.enable', 'Page.navigate']);
});

it('uses the registered page even when discovery omits the command reply', async () => {
  stallCommand = method => method === 'Target.setDiscoverTargets';
  const capture = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    drive: true, probeOnly: true, probe: 'ready', timeoutMs: 1000 });
  await vi.advanceTimersByTimeAsync(999);
  expect((await capture).probe).toBe(true);
  expect(created).toBe(0);
});

it.each([true, false])('keeps the original deadline when a stalled browser is replaced (second browser answers: %s)', async answers => {
  stallCommand = method => (!answers || browsers.length === 1) &&
    (method === 'Page.enable' || method === 'Target.createTarget');
  const restarted = vi.fn<(failure: CaptureFailure) => void>();
  const capture = captureViewer({ browser: 'test', viewerUrl: 'http://localhost/viewer?grant=once',
    width: 100, height: 800, drive: true, probeOnly: true, probe: 'ready', timeoutMs: 60_000,
    onBrowserRestart: restarted })
    .then(result => result.probe, (error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(45_000);
  expect(browsers.slice(0, 3)).toEqual(['start', 'stop', 'start']);
  expect(restarted).toHaveBeenCalledOnce();
  expect(restarted.mock.calls[0]?.[0]).toMatchObject({ stage: 'page setup', method: 'Target.createTarget',
    browserStartup: { portFile: 'valid' } });
  await vi.advanceTimersByTimeAsync(60_000 - Date.now());
  const result = await capture;
  if (answers) {
    expect(result).toBe(true);
    expect(commands.filter(method => method === 'Page.navigate')).toHaveLength(1);
  } else {
    expect(result).toContain('Target.createTarget in time');
    expect(result).toContain('elapsedMs=60000, remainingMs=0');
    expect(result).toMatch(/"browserRestartMs":\d+/);
    expect(commands).not.toContain('Page.navigate');
  }
  expect(browsers).toEqual(['start', 'stop', 'start', 'stop']);
});

it('recovers before the original deadline when target creation and graceful browser shutdown stall', async () => {
  stallCommand = method => browsers.length === 1 &&
    (method === 'Page.enable' || method === 'Target.createTarget');
  ignoresShutdown = signal => browsers.length === 1 && signal === 'SIGTERM';
  navigationMs = 20_000;
  const capture = captureViewer({ browser: 'test', viewerUrl: 'http://localhost/viewer?grant=once',
    width: 1920, height: 1080, drive: true, probeOnly: true, probe: 'ready', timeoutMs: 60_000 })
    .then(result => result.probe, (error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(36_000);
  expect(shutdownSignals).toEqual(['SIGTERM', 'SIGKILL']);
  await vi.waitFor(() => expect(browsers).toEqual(['start', 'stop', 'start']));
  await vi.advanceTimersByTimeAsync(59_000 - Date.now());
  expect(await capture).toBe(true);
  expect(commands.filter(method => method === 'Page.navigate')).toHaveLength(1);
  expect(browsers).toEqual(['start', 'stop', 'start', 'stop']);
});

it('forces browser exit after the capture deadline before removing its profile', async () => {
  stallCommand = method => method === 'Page.enable' || method === 'Target.createTarget';
  ignoresShutdown = signal => signal === 'SIGTERM';
  exitDelayMs = 200;
  const remove = vi.spyOn(fs.promises, 'rm');
  try {
    const capture = captureViewer({ browser: 'test', viewerUrl: 'http://localhost/viewer?grant=once',
      width: 800, height: 600, drive: true, probeOnly: true, probe: 'ready', timeoutMs: 1_000 })
      .catch((error: unknown) => String(error));
    await vi.advanceTimersByTimeAsync(1_800);
    expect(shutdownSignals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(browsers).toEqual(['start']);
    expect(remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(await capture).toContain('restartBlocked=deadline-exhausted');
    expect(browsers).toEqual(['start', 'stop']);
    expect(remove).toHaveBeenCalledOnce();
    expect(commands).not.toContain('Page.navigate');
  } finally { remove.mockRestore(); }
});

it('waits for the forced browser exit before returning a successful capture', async () => {
  ignoresShutdown = signal => signal === 'SIGTERM';
  exitDelayMs = 200;
  const png = Buffer.alloc(24);
  replyOverride = method => method === 'Page.captureScreenshot' ? { result: { data: png.toString('base64') } } : undefined;
  let returned = false;
  const capture = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    timeoutMs: 5_000 }).then(result => {
    returned = true;
    return result;
  });
  await vi.advanceTimersByTimeAsync(1_100);
  expect(commands).toContain('Browser.close');
  expect(shutdownSignals).toEqual(['SIGTERM', 'SIGKILL']);
  expect(browsers).toEqual(['start']);
  expect(returned).toBe(false);
  await vi.advanceTimersByTimeAsync(300);
  expect((await capture).png).toEqual(png);
  expect(browsers).toEqual(['start', 'stop']);
});

it.each([true, false])('bounds Windows capture teardown by observed exit (exit arrives: %s)', async exits => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    // Model an exit notification arriving after the old three-second limit,
    // or a termination request that never produces an exit notification.
    exitDelayMs = 4_656;
    ignoresShutdown = () => !exits;
    const png = Buffer.alloc(24);
    replyOverride = method => method === 'Page.captureScreenshot' ? { result: { data: png.toString('base64') } } : undefined;
    const settled = vi.fn((result: unknown) => result);
    const warn = vi.fn();
    const capture = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
      timeoutMs: 45_000, logger: { ...NULL_LOGGER, warn } }).then(settled, settled);

    await vi.advanceTimersByTimeAsync(3_250);
    expect(shutdownSignals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(browsers).toEqual(['start']);
    expect(fs.promises.rm).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();

    if (exits) {
      await vi.advanceTimersByTimeAsync(1_750);
      expect(await capture).toMatchObject({ png });
      expect(browsers).toEqual(['start', 'stop']);
      expect(fs.promises.rm).toHaveBeenCalledOnce();
      expect(warn).not.toHaveBeenCalled();
    } else {
      await vi.advanceTimersByTimeAsync(6_650);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(await capture).toMatchObject({ png, rows: [] });
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('exit was not observed'));
      expect(browsers).toEqual(['start']);
      expect(fs.promises.rm).not.toHaveBeenCalled();
    }
    expect(vi.getTimerCount()).toBe(0);
  } finally { Object.defineProperty(process, 'platform', { value: platform }); }
});

function completedScreenshot() {
  const png = Buffer.alloc(24);
  png.writeUInt32BE(800, 16);
  png.writeUInt32BE(600, 20);
  replyOverride = (method, expression) => method === 'Page.captureScreenshot'
    ? { result: { data: png.toString('base64') } }
    : expression?.includes('querySelectorAll') ? { result: { result: { value: ['ready'] } } } : undefined;
  return { png, rows: ['ready'], width: 800, height: 600 };
}

const shot = { browser: 'test', viewerUrl: 'http://localhost/viewer?vt=SECRET', width: 800, height: 600 };

it.each([500, 1_500])('recognises process exit at %i ms without the child event', async exitAt => {
  ignoresShutdown = () => true;
  vi.mocked(observedProcessExit).mockImplementation(pid => pid === 100 && Date.now() >= exitAt);
  const expected = completedScreenshot();
  const warn = vi.fn();
  const settled = vi.fn();
  const result = captureViewer({ ...shot, logger: { ...NULL_LOGGER, warn } }).then(settled, settled);
  await vi.advanceTimersByTimeAsync(exitAt - 1);
  expect(fs.promises.rm).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(300);
  expect(settled).toHaveBeenCalledWith(expected);
  await result;
  expect(shutdownSignals).toEqual(exitAt < 1_000 ? ['SIGTERM'] : ['SIGTERM', 'SIGKILL']);
  expect(fs.promises.rm).toHaveBeenCalledOnce();
  expect(warn).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([{ exitCode: 0 }, { signalCode: 'SIGKILL' }])('reads child status %j before forcing a stop', async status => {
  ignoresShutdown = () => true;
  const expected = completedScreenshot();
  const settled = vi.fn();
  const result = captureViewer({ ...shot, onBrowserSpawn: child => {
    setTimeout(() => Object.assign(child, status), 500);
  } }).then(settled, settled);
  await vi.advanceTimersByTimeAsync(1_100);
  expect(shutdownSignals).toEqual(['SIGTERM']);
  expect(settled).toHaveBeenCalledWith(expected);
  await result;
  expect(fs.promises.rm).toHaveBeenCalledOnce();
});

it('keeps a finished filtered screenshot and isolates the next capture until a late exit', async () => {
  const profileRoot = fs.mkdtempSync(join(tmpdir(), 'late-exit-'));
  const profiles: string[] = [];
  const warn = vi.fn();
  const options = { ...shot, profileRoot, hiddenRows: [0], logger: { ...NULL_LOGGER, warn },
    onBrowserSpawn: (_child: unknown, dir: string) => profiles.push(dir) };
  try {
    const expected = completedScreenshot();
    exitDelayMs = 12_000;
    const first = captureViewer(options).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_100);
    expect(await first).toEqual(expected);
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/SECRET|late-exit-|ready/);
    expect(fs.promises.rm).not.toHaveBeenCalled();
    exitDelayMs = 0;
    const second = captureViewer(options);
    await vi.advanceTimersByTimeAsync(100);
    expect(await second).toEqual(expected);
    expect(browsers).toEqual(['start', 'start', 'stop']);
    expect(new Set(profiles).size).toBe(2);
    expect(fs.existsSync(profiles[0]!)).toBe(true);
    expect(fs.existsSync(profiles[1]!)).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(browsers).toEqual(['start', 'start', 'stop', 'stop']);
    expect(warn).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally { fs.rmSync(profileRoot, { recursive: true, force: true }); }
});

it('sweeps an old unconfirmed profile only when the process is gone', async () => {
  const profileRoot = fs.mkdtempSync(join(tmpdir(), 'sweep-exit-'));
  try {
    ignoresShutdown = () => true;
    const expected = completedScreenshot();
    const result = captureViewer({ ...shot, profileRoot }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_100);
    const again = vi.fn();
    const now = Date.UTC(2100, 0);
    expect(await sweepCaptureProfiles(profileRoot, NULL_LOGGER, 600_000, now, again)).toBe(0);
    expect(again).toHaveBeenCalledWith(now + 300_000);
    expect(fs.promises.rm).not.toHaveBeenCalled();
    vi.mocked(observedProcessExit).mockImplementation(pid => pid === 100);
    expect(await sweepCaptureProfiles(profileRoot, NULL_LOGGER, 600_000, now)).toBe(1);
    expect(await result).toEqual(expected);
  } finally { fs.rmSync(profileRoot, { recursive: true, force: true }); }
});

it.each([true, false])('keeps the screenshot failure when exit is unknown (kill throws: %s)', async throws => {
  ignoresShutdown = () => {
    if (throws) throw new Error('signal error');
    return true;
  };
  failCommand = method => method === 'Page.captureScreenshot';
  const warn = vi.fn();
  const result = captureViewer({ ...shot, logger: { ...NULL_LOGGER, warn } }).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(10_100);
  expect(await result).toMatchObject({ stage: 'Page.captureScreenshot', code: -32602,
    reason: 'Page.captureScreenshot returned a DevTools error after 0 ms.' });
  expect(warn).toHaveBeenCalledOnce();
  expect(fs.promises.rm).not.toHaveBeenCalled();
});

it('forces the browser to stop if the daemon stops during the grace period', async () => {
  const home = fs.mkdtempSync(join(tmpdir(), 'stop-capture-'));
  const warn = vi.fn();
  const daemon = new Daemon({ home, logger: { ...NULL_LOGGER, warn } });
  daemon['portValue'] = 1;
  Object.assign(daemon, { configPermissions: { homePath: home, close: vi.fn() } });
  vi.spyOn(daemon['manager'], 'get').mockReturnValue({
    captureViewerScreen: () => Promise.resolve({ state: 'ready', cols: 80, rows: 24 }),
  } as unknown as Session);
  try {
    completedScreenshot();
    ignoresShutdown = () => true;
    const req = Object.assign(Readable.from([Buffer.from('{}')]), { method: 'POST', headers: {} });
    const res = { writeHead: vi.fn(), end: vi.fn() };
    const request = daemon['handleClientRequest'](req as IncomingMessage, res as unknown as ServerResponse,
      new URL('http://localhost/sessions/s1/screenshot'), ['sessions', 's1', 'screenshot'], 'client');
    await vi.advanceTimersByTimeAsync(500);
    expect(shutdownSignals).toEqual(['SIGTERM']);
    expect(daemon['captureSnapshots'].size).toBe(1);
    await daemon.stop();
    await vi.advanceTimersByTimeAsync(1);
    expect(shutdownSignals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.anything());
    await request;
    expect(daemon['captureSnapshots'].size).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('exit was not observed'));
    expect(fs.promises.rm).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await daemon.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it('reports a blocked restart when the first browser exit remains unconfirmed', async () => {
  stallCommand = method => method === 'Page.enable' || method === 'Target.createTarget';
  ignoresShutdown = () => true;
  const warn = vi.fn();
  const remove = vi.spyOn(fs.promises, 'rm');
  try {
    const capture = captureViewer({ browser: 'test', viewerUrl: 'http://localhost/viewer?grant=once',
      width: 800, height: 600, drive: true, probeOnly: true, probe: 'ready', timeoutMs: 60_000,
      logger: { ...NULL_LOGGER, warn } }).catch((error: unknown) => String(error));
    await vi.advanceTimersByTimeAsync(50_000);
    const failure = await capture;
    expect(failure).toContain('Target.createTarget in time');
    expect(failure).toContain('restartBlocked=browser-exit-unconfirmed');
    expect(shutdownSignals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(browsers).toEqual(['start']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('exit was not observed'));
    expect(remove).not.toHaveBeenCalled();
    expect(commands).not.toContain('Page.navigate');
  } finally { remove.mockRestore(); }
});

it('never restarts the browser for an unanswered secondary target after navigation', async () => {
  stallCommand = method => method === 'Target.createTarget';
  const capture = captureViewer({ browser: 'test', viewerUrl: 'http://localhost/viewer?grant=once',
    width: 800, height: 600, drive: true, probeOnly: true, probe: 'ready', timeoutMs: 1_000,
    interact: ({ openPage }) => openPage({ url: 'http://localhost/dashboard' }) })
    .catch((error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await capture).toContain('capture stage=interaction');
  expect(browsers).toEqual(['start', 'stop']);
  expect(commands.filter(method => method === 'Page.navigate')).toHaveLength(1);
});

it('replaces a launch target discarded after discovery before using the viewer grant', async () => {
  failCommand = (method, params) => params.targetId === 'initial' &&
    (method === 'Target.attachToTarget' || method === 'Target.closeTarget');
  const capture = captureViewer({ browser: 'test', viewerUrl: 'http://localhost/viewer?grant=once',
    width: 800, height: 600, drive: true, probeOnly: true, probe: 'ready', timeoutMs: 1_000 });
  await vi.advanceTimersByTimeAsync(999);
  expect((await capture).probe).toBe(true);
  expect(commands.filter(method => ['Target.attachToTarget', 'Target.createTarget', 'Target.closeTarget', 'Page.navigate'].includes(method)))
    .toEqual(['Target.attachToTarget', 'Target.createTarget', 'Target.closeTarget',
      'Target.attachToTarget', 'Page.navigate']);
});

it('does not repeat a caller setup error or navigate its one-use viewer grant', async () => {
  const beforeNavigate = vi.fn(() => Promise.reject(new Error('fixture setup failed: target closed')));
  const capture = captureViewer({ browser: 'test', viewerUrl: 'http://localhost/viewer?grant=once',
    width: 800, height: 600, drive: true, probeOnly: true, probe: 'ready', timeoutMs: 1_000,
    beforeNavigate }).catch((error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(999);
  expect(await capture).toContain('capture stage=page setup');
  expect(await capture).not.toContain('fixture setup failed');
  expect(beforeNavigate).toHaveBeenCalledOnce();
  expect(commands).not.toContain('Page.navigate');
});

it.each([true, false])('handles an unanswered navigation with replayable file set to %s', async replayableFile => {
  stallCommand = (method, sessionId) => method === 'Page.navigate' && sessionId === 'initial';
  const interact = vi.fn(() => Promise.resolve('mouse reports'));
  const capture = captureViewer({ browser: 'test', width: 800, height: 600, replayableFile,
    viewerUrl: replayableFile ? 'file:///fixture.html' : 'http://localhost/viewer?grant=once',
    drive: true, probeOnly: true, probe: 'ready', interact, timeoutMs: 1000 })
    .then(result => result.probe, (error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(1000);
  if (replayableFile) {
    expect(await capture).toBe('mouse reports');
    expect(commands.filter(method => ['Page.navigate', 'Target.createTarget', 'Target.closeTarget'].includes(method)))
      .toEqual(['Page.navigate', 'Target.createTarget', 'Target.closeTarget', 'Page.navigate']);
    expect(interact).toHaveBeenCalledOnce();
  } else {
    expect(await capture).toContain('DevTools did not answer Page.navigate in time');
    expect(created).toBe(0);
    expect(commands.filter(method => method === 'Page.navigate')).toHaveLength(1);
    expect(interact).not.toHaveBeenCalled();
  }
});

it('configures a replacement secondary page before sending its URL', async () => {
  stallCommand = (method, sessionId) => method === 'Page.addScriptToEvaluateOnNewDocument' && sessionId === 'fresh-1';
  const capture = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    drive: true, probeOnly: true, probe: 'ready', timeoutMs: 1000,
    interact: ({ openPage }) => openPage({ url: 'http://localhost/dashboard', newWindow: true, beforeNavigateScript: 'observe()' }) });
  await vi.advanceTimersByTimeAsync(999);
  expect((await capture).probe).toEqual({ targetId: 'fresh-2', sessionId: 'fresh-2' });
  expect(commands.filter(method => ['Target.createTarget', 'Target.closeTarget', 'Page.addScriptToEvaluateOnNewDocument', 'Page.navigate'].includes(method)))
    .toEqual(['Page.navigate', 'Target.createTarget', 'Page.addScriptToEvaluateOnNewDocument', 'Target.createTarget',
      'Target.closeTarget', 'Page.addScriptToEvaluateOnNewDocument', 'Page.navigate']);
});

it.each([
  { navigation: 86_000, setupTimeoutMs: 45_000, timeoutMs: 90_000, completes: false },
  { navigation: 86_000, setupTimeoutMs: 90_000, timeoutMs: 90_000, completes: true },
  { navigation: 86_000, setupTimeoutMs: undefined, timeoutMs: 90_000, completes: false },
  // The dashboard initial fit has reached navigation 28.5 s into a 30 s capture.
  { navigation: 28_500, setupTimeoutMs: undefined, timeoutMs: 30_000, completes: false },
  { navigation: 28_500, setupTimeoutMs: 90_000, timeoutMs: 30_000, completes: true },
])('budgets $navigation ms of navigation (setup $setupTimeoutMs, capture $timeoutMs)', async row => {
  const { navigation, setupTimeoutMs, timeoutMs, completes } = row;
  navigationMs = navigation;
  const interact = vi.fn((page: { evaluate: (expression: string) => Promise<unknown> }) => page.evaluate('interaction'));
  const outcome = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    drive: true, probeOnly: true, probe: 'ready', interact, setupTimeoutMs, timeoutMs })
    .then(result => result.probe, (error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(100_000);
  expect(commands.indexOf('Page.bringToFront')).toBeGreaterThan(commands.indexOf('Page.enable'));
  expect(commands.indexOf('Page.bringToFront')).toBeLessThan(commands.indexOf('Page.navigate'));
  if (completes) {
    expect(await outcome).toBe(true);
    expect(interact).toHaveBeenCalledTimes(1);
  } else if (setupTimeoutMs !== undefined) {
    expect(await outcome).toContain('capture stage=page setup');
    expect(interact).not.toHaveBeenCalled();
  } else {
    expect(await outcome).toContain('capture stage=interaction');
    expect(interact).toHaveBeenCalledTimes(1);
  }
});

it('injects the Windows output failure after the viewer attaches despite slow navigation', async () => {
  navigationMs = 58_000;
  const hint = 'the session has ended: its output failed; it no longer accepts input';
  const whenWatching = vi.fn();
  const elements: Record<string, object> = {
    identity: { hidden: false },
    'identity-meta': { get textContent() { return Date.now() >= 70_000 ? 's1' : ''; } },
    dot: { classList: { contains: () => false } },
    'mode-hint': { get textContent() { return whenWatching.mock.calls.length === 1 ? hint : ''; } },
  };
  const document = {
    getElementById: (id: string) => elements[id] ?? null,
    querySelector: (selector: string) => selector === '.xterm-helper-textarea' ? {} : null,
  };
  replyOverride = (method, expression) => method === 'Runtime.evaluate' && expression !== undefined
    ? { result: { result: { value: runInNewContext(expression, { document }) as unknown } } }
    : undefined;
  const outcome = captureViewerHint('test', 'about:blank', { expected: 'output failed', whenWatching })
    .then(result => result, (error: unknown) => String(error));

  // The identity strip is visible before the page receives its identity frame.
  await vi.advanceTimersByTimeAsync(65_000);
  expect(whenWatching).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(6_000);
  expect(await outcome).toBe(hint);
  expect(whenWatching).toHaveBeenCalledTimes(1);
  expect(commands).not.toContain('Page.captureScreenshot');
});

it('reports viewer readiness failure if the identity never arrives', async () => {
  const whenWatching = vi.fn();
  replyOverride = method => method === 'Runtime.evaluate' ? { result: { result: { value: false } } } : undefined;
  const failed = vi.fn((error: unknown) => String(error));
  const outcome = captureViewerHint('test', 'about:blank', { expected: 'output failed', whenWatching })
    .catch(failed);

  await vi.advanceTimersByTimeAsync(89_000);
  expect(failed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await outcome).toContain('"stage":"readiness probe"');
  expect(whenWatching).not.toHaveBeenCalled();
});

it('withholds pixels when covering hidden rows throws in the page', async () => {
  replyOverride = (method, expression) => method === 'Runtime.evaluate' && expression?.includes('__shellpuppetCoverRows')
    ? { result: { result: { value: [0] }, exceptionDetails: { text: 'vt=SECRET C:\\private\\capture' } } }
    : undefined;
  const capture = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    hiddenRows: [0], timeoutMs: 1000 }).catch((error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(999);
  const failure = await capture;
  expect(failure).toContain('capture stage=cover hidden rows');
  expect(failure).not.toContain('vt=SECRET');
  expect(commands).not.toContain('Page.captureScreenshot');
});

it('withholds pixels when the cover omits a requested row', async () => {
  const capture = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    hiddenRows: [0, 1], timeoutMs: 1000 }).catch((error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(999);
  expect(await capture).toContain('capture stage=cover hidden rows');
  expect(commands).not.toContain('Page.captureScreenshot');
});

it('withholds pixels when reading viewport rows throws in the page', async () => {
  replyOverride = (method, expression) => method === 'Runtime.evaluate' && expression?.includes('querySelectorAll')
    ? { result: { result: { value: ['visible'] }, exceptionDetails: { text: 'vt=SECRET C:\\private\\capture' } } }
    : undefined;
  const capture = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    hiddenRows: [0], timeoutMs: 1000 }).catch((error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(999);
  const failure = await capture;
  expect(failure).toContain('capture stage=read viewport rows');
  expect(failure).not.toContain('vt=SECRET');
  expect(commands).not.toContain('Page.captureScreenshot');
});

it('withholds the PNG if the covers disappear before it is returned', async () => {
  replyOverride = (method, expression) => method === 'Page.captureScreenshot'
    ? { result: { data: Buffer.alloc(24).toString('base64') } }
    : method === 'Runtime.evaluate' && expression?.includes('__shellpuppetCoveredRows')
      ? { result: { result: { value: { indices: [], invalidated: true } } } } : undefined;
  const capture = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    hiddenRows: [0], timeoutMs: 1000 }).catch((error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(999);
  expect(await capture).toContain('capture stage=cover hidden rows');
  expect(commands).toContain('Page.captureScreenshot');
});

it('withholds the PNG when the post-capture proof omits its invalidation flag', async () => {
  replyOverride = (method, expression) => method === 'Page.captureScreenshot'
    ? { result: { data: Buffer.alloc(24).toString('base64') } }
    : method === 'Runtime.evaluate' && expression?.includes('__shellpuppetCoveredRows')
      ? { result: { result: { value: { indices: [0] } } } } : undefined;
  const capture = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    hiddenRows: [0], timeoutMs: 1000 }).catch((error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(999);
  expect(await capture).toContain('capture stage=cover hidden rows');
  expect(commands).toContain('Page.captureScreenshot');
});

it('releases a pending cover proof when screenshot capture fails', async () => {
  let released = false;
  replyOverride = (method, expression) => {
    if (method === 'Runtime.evaluate' && expression?.includes('__shellpuppetReleaseCoverProof')) {
      released = true;
    }
    return method === 'Page.captureScreenshot'
      ? { error: { code: -32000, message: 'vt=SECRET C:\\private\\capture' } } : undefined;
  };
  const capture = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    hiddenRows: [0], timeoutMs: 1000 }).catch((error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(999);
  const failure = await capture;
  expect(failure).toContain('capture stage=Page.captureScreenshot');
  expect(failure).not.toContain('vt=SECRET');
  expect(released).toBe(true);
});

it('keeps a replacement page refusal and navigation text out of capture errors', async () => {
  failCommand = (method, params) => method === 'Target.attachToTarget' && params.targetId === 'initial';
  replyOverride = method => method === 'Page.enable'
    ? { error: { code: -32000, message: 'vt=SECRET C:\\private\\capture' } } : undefined;
  const capture = captureViewer({ browser: 'test', viewerUrl: 'http://localhost/viewer?vt=SECRET',
    width: 800, height: 600, drive: true, probeOnly: true, probe: 'ready', timeoutMs: 1000 })
    .catch((error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(999);
  const failure = await capture;
  expect(failure).toContain('code=-32000');
  expect(failure).not.toContain('vt=SECRET');
  expect(failure).not.toContain('C:\\private');
  expect(commands).not.toContain('Page.navigate');
});

it('keeps navigation error text out of capture errors', async () => {
  replyOverride = method => method === 'Page.navigate'
    ? { result: { errorText: 'vt=SECRET C:\\private\\capture' } } : undefined;
  const capture = captureViewer({ browser: 'test', viewerUrl: 'http://localhost/viewer?vt=SECRET',
    width: 800, height: 600, drive: true, probeOnly: true, probe: 'ready', timeoutMs: 1000 })
    .catch((error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(999);
  const failure = await capture;
  expect(failure).toContain('capture stage=page setup');
  expect(failure).not.toContain('vt=SECRET');
  expect(failure).not.toContain('C:\\private');
});

it.each(['fails', 'stalls'])('blocks a replacement when profile removal %s', async removal => {
  stallCommand = method => browsers.length === 1 &&
    (method === 'Page.enable' || method === 'Target.createTarget');
  const profileRoot = fs.mkdtempSync(join(tmpdir(), 'shellpuppet-restart-cleanup-'));
  const remove = vi.mocked(fs.promises.rm);
  if (removal === 'stalls') remove.mockImplementationOnce(() => new Promise<void>(() => undefined));
  else remove.mockRejectedValueOnce(Object.assign(new Error('EBUSY vt=SECRET C:\\private\\capture'), { code: 'EBUSY' }));
  try {
    const capture = captureViewer({ browser: 'test', viewerUrl: 'http://localhost/viewer?vt=SECRET',
      width: 800, height: 600, drive: true, probeOnly: true, probe: 'ready', timeoutMs: 60_000, profileRoot })
      .catch((error: unknown) => String(error));
    await vi.advanceTimersByTimeAsync(45_000);
    await vi.advanceTimersByTimeAsync(100);
    const failure = await capture;
    expect(failure).toContain('capture stage=profile cleanup');
    expect(failure).toContain('restartBlocked=profile-cleanup-failed');
    expect(failure).not.toContain('vt=SECRET');
    expect(browsers).toEqual(['start', 'stop']);
    expect(commands).not.toContain('Page.navigate');
  } finally { fs.rmSync(profileRoot, { recursive: true, force: true }); }
});

it.each([false, true])('does not replace the capture outcome when final profile removal stalls (page fails: %s)',
  async pageFails => {
    const profileRoot = fs.mkdtempSync(join(tmpdir(), 'shellpuppet-capture-cleanup-'));
    vi.spyOn(fs.promises, 'rm').mockImplementation(() => new Promise<void>(() => undefined));
    try {
      const outcome = captureViewer({ browser: 'test', viewerUrl: 'about:blank',
        width: 800, height: 600, drive: true, probeOnly: true, probe: 'ready', timeoutMs: 1_000,
        profileRoot,
        beforeNavigate: pageFails ? () => Promise.reject(new Error('fixture setup failure')) : undefined })
        .then(result => result.probe, (error: unknown) => String(error));
      await vi.advanceTimersByTimeAsync(2_000);
      if (pageFails) expect(await outcome).toContain('capture stage=page setup');
      else expect(await outcome).toBe(true);
      expect(browsers).toEqual(['start', 'stop']);
    } finally {
      fs.rmSync(profileRoot, { recursive: true, force: true });
    }
  });
