import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureViewer } from '../../src/daemon/screenshot.js';

const commands: string[] = [];
let navigationMs = 0;
let stallCommand: ((method: string, sessionId?: string) => boolean) | undefined;
let failCommand: ((method: string, params: { targetId?: string }) => boolean) | undefined;
let created = 0;

// Announce a private DevTools endpoint using the same file as Chromium.
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  spawn: (_command: string, args: string[]) => {
    const profile = args.find(arg => arg.startsWith('--user-data-dir='))!.slice('--user-data-dir='.length);
    writeFileSync(join(profile, 'DevToolsActivePort'), '1\n/devtools/browser/test');
    const child = new EventEmitter();
    return Object.assign(child, { exitCode: null, kill: () => child.emit('exit') });
  },
}));

// Only the navigation and interaction consume time. The socket never opens
// a network connection, so their deadlines can be tested on one clock.
vi.mock('ws', () => ({ default: class extends EventEmitter {
  constructor() { super(); queueMicrotask(() => this.emit('open')); }
  close() { this.emit('close'); }
  send(data: string) {
    const { id, method, params, sessionId } = JSON.parse(data) as {
      id: number; method: string; params: { expression?: string; targetId?: string }; sessionId?: string;
    };
    commands.push(method);
    if (method === 'Target.setDiscoverTargets') this.emit('message', JSON.stringify({
      method: 'Target.targetCreated', params: { targetInfo: { targetId: 'initial', type: 'page', url: 'about:blank' } },
    }));
    if (method === 'Target.createTarget') created++;
    if (stallCommand?.(method, sessionId)) return;
    if (failCommand?.(method, params)) {
      queueMicrotask(() => this.emit('message', JSON.stringify({ id,
        error: { code: -32602, message: 'No target with given id' } })));
      return;
    }
    const delay = method === 'Page.navigate' ? navigationMs : params.expression === 'interaction' ? 8_000 : 0;
    if (method === 'Page.navigate') setTimeout(() => this.emit('message', JSON.stringify({
      method: 'Page.frameNavigated', sessionId, params: { frame: { loaderId: 'viewer' } },
    })), delay + 1);
    setTimeout(() => this.emit('message', JSON.stringify({ id, result: {
      targetId: 'fresh-' + created, sessionId: params.targetId, loaderId: 'viewer', result: { value: true },
    } })), delay);
  }
} }));

beforeEach(() => { commands.length = 0; created = 0; navigationMs = 0; stallCommand = undefined;
  failCommand = undefined; vi.useFakeTimers({ now: 0 }); });
afterEach(() => { vi.useRealTimers(); });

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

it('replaces a launch target discarded after discovery before using the viewer grant', async () => {
  failCommand = (method, params) => method === 'Target.attachToTarget' && params.targetId === 'initial';
  const capture = captureViewer({ browser: 'test', viewerUrl: 'http://localhost/viewer?grant=once',
    width: 800, height: 600, drive: true, probeOnly: true, probe: 'ready', timeoutMs: 1_000 });
  await vi.advanceTimersByTimeAsync(999);
  expect((await capture).probe).toBe(true);
  expect(commands.filter(method => ['Target.attachToTarget', 'Target.createTarget', 'Target.closeTarget', 'Page.navigate'].includes(method)))
    .toEqual(['Target.attachToTarget', 'Target.createTarget', 'Target.closeTarget',
      'Target.attachToTarget', 'Page.navigate']);
});

it('does not repeat a caller setup error or navigate its one-use viewer grant', async () => {
  const beforeNavigate = vi.fn(() => Promise.reject(new Error('fixture setup failed')));
  const capture = captureViewer({ browser: 'test', viewerUrl: 'http://localhost/viewer?grant=once',
    width: 800, height: 600, drive: true, probeOnly: true, probe: 'ready', timeoutMs: 1_000,
    beforeNavigate }).catch((error: unknown) => String(error));
  await vi.advanceTimersByTimeAsync(999);
  expect(await capture).toContain('fixture setup failed');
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
  { setupTimeoutMs: 45_000, completes: false },
  { setupTimeoutMs: 90_000, completes: true },
  { setupTimeoutMs: undefined, completes: false },
])('attributes a slow navigation with setup budget $setupTimeoutMs', async ({ setupTimeoutMs, completes }) => {
  navigationMs = 86_000;
  const interact = vi.fn((page: { evaluate: (expression: string) => Promise<unknown> }) => page.evaluate('interaction'));
  const outcome = captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 800, height: 600,
    drive: true, probeOnly: true, probe: 'ready', interact, setupTimeoutMs, timeoutMs: 90_000 })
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
