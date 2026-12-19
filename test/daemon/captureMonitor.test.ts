import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { monitorCapture } from '../integration/captureMonitor.js';
import { captureViewer, checkCaptureTransport } from '../integration/browserCapture.js';
import { observeNoticeStream } from '../integration/noticeStream.js';
import { CaptureFailure, captureViewer as capture } from '../../src/daemon/screenshot.js';

vi.mock('../../src/daemon/screenshot.js', async original => ({
  ...await original<typeof import('../../src/daemon/screenshot.js')>(), captureViewer: vi.fn(),
}));

it('keeps safe browser startup state when the capture wrapper sanitises a failure', async () => {
  vi.mocked(capture).mockRejectedValueOnce(new CaptureFailure('browser start', undefined, null, 1_000, 0, {},
    'private-capture-marker', '', undefined, {
      browserKind: 'chrome', process: 'running', exitCode: null, signal: null, spawnErrorCode: null,
      profileEntries: 2, profileMarkers: ['SingletonLock', 'Default'], portFile: 'absent',
      stderrBytes: 50, stderrTruncated: false, stderrHints: ['profile-lock'],
    }));
  const error = await captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 10, height: 10 })
    .catch((failure: unknown) => String(failure));
  expect(error).toContain('"browserStartup":{"browserKind":"chrome","process":"running"');
  expect(error).not.toContain('private-capture-marker');
});

it('preserves the first attempt when its replacement also fails', async () => {
  const secret = 'private-capture-marker';
  vi.mocked(capture).mockImplementationOnce(options => {
    options.onBrowserRestart?.(new CaptureFailure('page setup', 'Target.createTarget', null,
      32_000, 28_000, { browserReadyMs: 26_000, createTargetWaitMs: 5_000 }, secret));
    return Promise.reject(new CaptureFailure('browser start', undefined, null, 60_000, 0, {}, secret));
  });
  const result = await captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 10, height: 10 })
    .catch((failure: unknown) => String(failure));
  if (typeof result !== 'string') throw new Error('Expected a capture failure.');
  expect(result).not.toContain(secret);
  expect(JSON.parse(result.slice(result.indexOf('{')))).toMatchObject({
    stage: 'browser start', earlierAttempts: [{ stage: 'page setup', browserReadyMs: 26_000, createTargetWaitMs: 5_000 }],
  });
});

it('keeps capture timing and page counts without exposing exception text, URLs or nested causes', async () => {
  const secret = 'private-capture-marker';
  const page = { paneCount: 3, streamCount: 3, openPaneStreams: ['ws://localhost/stream?grant=' + secret],
    connected: true, rowCount: 24, markerVisible: false, fonts: 'loaded', panes: [
      { id: 's1', size: '100×30 (following)', textarea: true, other: secret },
      { id: 's2', size: '', textarea: false }, { id: secret, size: secret },
    ], promptReplayCount: 2, visibleHeadingCount: 1, errors: [secret], step: secret, pageMs: 1200 };
  vi.mocked(capture).mockRejectedValueOnce(new Error(
    `ENOENT /home/${secret}; capture stage=readiness probe, elapsedMs=1201, remainingMs=0, ` +
    `timings={"browserReadyMs":150,"browserSpawnMs":4,"portFileWrittenMs":120,"devToolsConnectedMs":160}; dashboard diagnostics: ${JSON.stringify(page)}`, { cause: new Error(secret) }));
  const error: unknown = await captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 10, height: 10 })
    .catch((failure: unknown) => failure);
  if (!(error instanceof Error)) throw new Error('Expected a capture failure.');
  expect(error.cause === undefined && !error.message.includes(secret)).toBe(true);
  expect(JSON.parse(error.message.slice(error.message.indexOf('{')))).toMatchObject({
    browserReadyMs: 150,
    browserSpawnMs: 4, portFileWrittenMs: 120, devToolsConnectedMs: 160,
    page: { paneCount: 3, openPaneStreams: 1, connected: true, rowCount: 24, markerVisible: false, fonts: 'loaded', promptReplayCount: 2, visibleHeadingCount: 1, panes: [
      { id: 's1', size: '100×30 (following)', textarea: true },
      { id: 's2', size: '', textarea: false }, { id: null, size: null, textarea: false },
    ] },
  });
});

it('distinguishes an unanswered page from an unanswered readiness poll on a responsive page', () => {
  const timeout = 'DevTools did not answer Runtime.evaluate in time.; capture stage=readiness probe';
  expect(() => checkCaptureTransport(timeout + '; dashboard diagnostics: {"paneCount":1}')).not.toThrow();
  expect(() => checkCaptureTransport(timeout + '; dashboard diagnostics: page did not answer')).toThrow('runner stalled');
});

it('counts prompt frames for the current notice socket across reconnects', () => {
  const events = new EventEmitter();
  const facts = observeNoticeStream('s1', (name, listener) => {
    events.on(name, listener);
    return () => { events.off(name, listener); };
  });
  const connect = (requestId: string, id: string) => events.emit('Network.webSocketCreated', {
    requestId, url: `ws://localhost/sessions/${id}/stream?private-grant`,
  });
  const frame = (requestId: string, type: string) => events.emit('Network.webSocketFrameReceived', {
    requestId, response: { opcode: 1, payloadData: JSON.stringify({ type, question: 'private question' }) },
  });
  connect('first', 's1');
  frame('first', 'prompt-stall');
  expect(facts.stalls).toBe(1);
  connect('second', 's1');
  connect('other', 's2');
  frame('other', 'prompt-stall');
  frame('first', 'prompt-stall');
  events.emit('Network.webSocketClosed', { requestId: 'first' });
  events.emit('Network.webSocketHandshakeResponseReceived', { requestId: 'second', response: { status: 101 } });
  events.emit('Network.webSocketFrameReceived', { requestId: 'second', response: { opcode: 2, payloadData: 'abcd' } });
  expect(facts).toEqual({ id: 's1', attempts: 2, upgradeStatus: 101, closed: false, binaryFrames: 1, stalls: 0, clears: 0 });
  frame('second', 'prompt-stall');
  frame('second', 'prompt-clear');
  events.emit('Network.webSocketClosed', { requestId: 'second' });
  expect(facts).toMatchObject({ closed: true, stalls: 1, clears: 1 });
});

it('names the unanswered setup method without including its URL or parameters', () => {
  expect(() => checkCaptureTransport('DevTools did not answer Page.navigate in time.; private fixture'))
    .toThrow(/^runner stalled: Page\.navigate unanswered$/);
});

it.each([
  [{ createTargetWaitMs: 5_000, restartRemainingMs: 22_000 }, ', restartBlocked=browser-exit-unconfirmed',
    { createTargetWaitMs: 5_000, restartRemainingMs: 22_000, restartBlocked: 'browser-exit-unconfirmed' }],
  [{ createTargetWaitMs: 12_000, browserRestartMs: 36_000 }, '',
    { createTargetWaitMs: 12_000, browserRestartMs: 36_000 }],
])('reports safe restart facts with timings %j', async (timings, restart, expected) => {
  const secret = 'private-grant';
  vi.mocked(capture).mockRejectedValueOnce(new Error(
    `DevTools did not answer Target.createTarget in time.; capture stage=page setup, ` +
    `elapsedMs=35000, remainingMs=25000, timings=${JSON.stringify({ ...timings, unrelated: secret })}${restart}` +
    '; dashboard diagnostics: page did not answer'));
  const failure = await captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 10, height: 10 })
    .catch((error: unknown) => String(error));
  if (typeof failure !== 'string') throw new Error('Expected a capture failure.');
  expect(failure).not.toContain(secret);
  expect(JSON.parse(failure.slice(failure.indexOf('{')))).toMatchObject(expected);
});

it('reports a failed setup command and safe reason without its private parameters', async () => {
  const secret = 'private-capture-marker';
  vi.mocked(capture).mockRejectedValueOnce(new Error(
    `Target.attachToTarget returned a DevTools error after 47 ms (900 ms remaining): ` +
    `{"code":-32602,"message":"No target with given id ${secret}"}; ` +
    `capture stage=page setup, elapsedMs=53, remainingMs=900, timings={}; ` +
    `dashboard diagnostics: page did not answer`));
  const error: unknown = await captureViewer({ browser: 'test', viewerUrl: 'about:blank', width: 10, height: 10 })
    .catch((failure: unknown) => failure);
  if (!(error instanceof Error)) throw new Error('Expected a capture failure.');
  expect(error.message).not.toContain(secret);
  expect(JSON.parse(error.message.slice(error.message.indexOf('{')))).toMatchObject({
    stage: 'page setup',
    setupFailure: { command: 'Target.attachToTarget', durationMs: 47, code: -32602, reason: 'target missing' },
    page: { answered: false },
  });
});

it('samples only the new profile and keeps the last matching browser reply', async () => {
  const root = mkdtempSync(join(tmpdir(), 'capture-monitor-'));
  const previous = 'shellpuppet-capture-AAAAAA';
  const current = 'shellpuppet-capture-BBBBBB';
  mkdirSync(join(root, previous));
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ webSocketDebuggerUrl: 'ws://127.0.0.1:1234/devtools/browser/test' }))
    .mockRejectedValueOnce(new Error('closed'));
  vi.stubGlobal('fetch', fetch);
  const monitor = monitorCapture(root);
  try {
    mkdirSync(join(root, current));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(monitor.details().status).toBe('no port file');
    expect(fetch).not.toHaveBeenCalled();
    writeFileSync(join(root, current, 'DevToolsActivePort'), '1234\n/devtools/browser/test\n');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:1234/json/version', expect.anything());
    expect(monitor.details()).toMatchObject({ profilesBefore: 1, status: 'browser answered', lastReplyMs: 10_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(monitor.details()).toMatchObject({ status: 'probe failed', lastReplyMs: 10_000 });
    expect(monitor.details()).toMatchObject({ firstPortMs: 10_000, probes: [
      { atMs: 5_000, status: 'no port file' },
      { atMs: 10_000, status: 'browser answered' },
      { atMs: 15_000, status: 'probe failed' },
    ] });
  } finally {
    await monitor.stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  }
});
