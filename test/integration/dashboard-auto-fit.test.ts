import { afterEach, beforeAll, expect, it } from 'vitest';
import { captureDashboard, dashboardDiagnosticsScript, dashboardTimeoutProbe } from './dashboardCapture.js';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { parseDaemonConfig } from '../../src/daemon/config.js';
import { api, eventually, setUnheldGrid, startTestDaemon } from './helpers.js';
import type { TestDaemon } from './helpers.js';
import { decisionStall, deliveredPairs } from './decision-stall.js';

let running: TestDaemon | null = null;

it('retries an initial fit lost on socket close', async (context) => {
  const found = await findBrowser();
  if (!found) { context.skip(); return; }
  const urls: string[] = [];
  const daemon = running = await startTestDaemon({
    launcher: (url) => { urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app', browser: 'mock' }); },
    idleCheckIntervalMs: 600_000,
  });
  const started = await api(daemon.port, daemon.token, '/sessions', { body: {
    command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: false,
    openViewer: false, cols: 129, rows: 49,
  } });
  expect(started.status).toBe(200);
  expect((await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
  // Windows CI has spent over 23 s reaching the DevTools endpoint alone.
  // Start the fit retry budget after the dashboard readiness probe succeeds.
  const shot = await captureDashboard({ browser: found, viewerUrl: urls.at(-1)!, width: 1400, height: 900,
    drive: true, probeOnly: true, setupTimeoutMs: 90_000, timeoutMs: 30_000,
    beforeNavigateScript: `(() => {
      window.__droppedTakes = 0;
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data) {
        if (typeof data === 'string' && data.includes('"type":"resize"') && data.includes('"take":true')) {
          window.__droppedTakes++;
          if (window.__droppedTakes === 1) { this.close(); return; }
        }
        return send.call(this, data);
      };
    })()`,
    probe: `(() => document.getElementById('connection')?.textContent === 'Connected' &&
      document.querySelector('.pane-size')?.textContent.includes('×') ? true : null)()`,
    interact: async ({ evaluate }) => {
      await eventually(async () => Number(await evaluate('window.__droppedTakes')) >= 1, 10_000);
      await eventually(async () => await evaluate(`window.__droppedTakes >= 2 &&
        window.__dashboardDiagnostics.streams.some(stream => stream.socket.readyState === 1 &&
          stream.resizes.some(frame => frame.take) && stream.geometry.at(-1)?.control === 'yours')`) === true,
        10_000, 50, 'the replacement stream to receive grid ownership');
      return await evaluate(`({ takes: window.__droppedTakes, size: document.querySelector('.pane-size')?.textContent })`);
    },
  });
  const result = shot.probe as { takes: number; size: string };
  expect(result.takes, JSON.stringify(result)).toBeGreaterThanOrEqual(2);
  expect(result.size).not.toContain('following');
}, 150_000);

it('retries the same Auto fit size after a held take is refused', async (context) => {
  const found = await findBrowser();
  if (!found) { context.skip(); return; }
  const urls: string[] = [];
  const daemon = running = await startTestDaemon({
    launcher: (url) => { urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app', browser: 'mock' }); },
    idleCheckIntervalMs: 600_000,
  });
  const started = await api(daemon.port, daemon.token, '/sessions', { body: {
    command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: false,
    openViewer: false, cols: 129, rows: 49,
  } });
  expect(started.status).toBe(200);
  const id = String(started.body['id']);
  expect((await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
  const shot = await captureDashboard({ browser: found, viewerUrl: urls.at(-1)!, width: 1400, height: 900,
    drive: true, probeOnly: true, setupTimeoutMs: 90_000, timeoutMs: 60_000,
    beforeNavigateScript: `(() => {
      window.__heldAttempts = [];
      window.__paneClients = [];
      let paneApi;
      Object.defineProperty(window, 'ShellPuppetPane', {
        configurable: true,
        get: () => paneApi,
        set: (value) => {
          paneApi = value;
          const create = value.create;
          value.create = (...args) => {
            const client = create(...args);
            window.__paneClients.push(client);
            return client;
          };
        },
      });
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data) {
        if (typeof data === 'string' && data.includes('"type":"resize"') && data.includes('"take":true')) {
          window.__heldAttempts.push(JSON.parse(data));
          if (window.__holdNextTake) {
            window.__holdNextTake = false;
            window.__heldRequest = { socket: this, data, send };
            return;
          }
        }
        return send.call(this, data);
      };
    })()`,
    probe: `(() => document.getElementById('connection')?.textContent === 'Connected' &&
      document.querySelector('.pane-size')?.textContent.includes('×') ? true : null)()`,
    interact: async ({ evaluate }) => {
      await eventually(async () => (await evaluate('window.__heldAttempts?.length')) === 1 &&
        !String(await evaluate(`document.querySelector('.pane-size')?.textContent`)).includes('following'), 10_000);
      await setUnheldGrid(daemon, id, 129, 49);
      await eventually(async () => String(await evaluate(`document.querySelector('.pane-size')?.textContent`)).includes('following'),
        10_000);
      await evaluate(`(() => {
        window.__holdNextTake = true;
        window.__paneClients.at(-1).takeGrid(window.__heldAttempts[0].cols, window.__heldAttempts[0].rows);
      })()`);
      await eventually(async () => (await evaluate('window.__heldAttempts?.length')) === 2, 10_000);
      expect((await api(daemon.port, daemon.token, `/sessions/${id}/resize`,
        { body: { cols: 129, rows: 49, hold: true } })).status).toBe(200);
      await eventually(async () => String(await evaluate(`document.querySelector('.pane-size')?.textContent`)).includes('fixed'),
        10_000);
      const beforeRefusal = Number(await evaluate(`window.__dashboardDiagnostics.streams.find(x =>
        x.url.includes('/sessions/${id}/stream')).geometry.length`));
      await evaluate('window.__heldRequest.send.call(window.__heldRequest.socket, window.__heldRequest.data)');
      await eventually(async () => Number(await evaluate(`window.__dashboardDiagnostics.streams.find(x =>
        x.url.includes('/sessions/${id}/stream')).geometry.length`)) > beforeRefusal, 10_000);
      expect((await api(daemon.port, daemon.token, `/sessions/${id}/resize`,
        { body: { cols: 129, rows: 49, hold: false } })).status).toBe(200);
      await eventually(async () => String(await evaluate(`document.querySelector('.pane-size')?.textContent`)).includes('following'),
        10_000);
      const retried = await evaluate(`(() => {
        window.__paneClients.at(-1).autoFitGrid(80, 24, true);
        return window.__heldAttempts.slice();
      })()`);
      return retried;
    },
  });
  const attempts = shot.probe as { cols: number; rows: number }[];
  expect(attempts.length, JSON.stringify(attempts)).toBeGreaterThanOrEqual(3);
  expect(attempts[2]).toEqual(attempts[1]);
}, 180_000);

it.for(['keep', 'drop', 'dismiss', 'reload', 'pop'])(
  'a second dashboard pane follows a human fit after %s', { timeout: 200_000 }, async (action, context) => {
  const found = await findBrowser();
  if (!found) { context.skip(); return; }
  const urls: string[] = [];
  const daemon = running = await startTestDaemon({
    launcher: (url) => { urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app', browser: 'mock' }); },
    idleCheckIntervalMs: 600_000,
  });
  const started = await api(daemon.port, daemon.token, '/sessions', { body: {
    command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: false,
    openViewer: false, cols: 129, rows: 49,
  } });
  expect(started.status).toBe(200);
  const id = String(started.body['id']);
  expect((await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
  const shot = await captureDashboard({ browser: found, viewerUrl: urls.at(-1)!, width: 1400, height: 900,
    drive: true, probeOnly: true, setupTimeoutMs: 90_000, timeoutMs: 80_000,
    probe: `(() => document.getElementById('connection')?.textContent === 'Connected' &&
      document.querySelector('.pane-size')?.textContent.includes('×') ? true : null)()`,
    interact: async ({ evaluate, send, openPage }) => {
      await evaluate(`(() => {
        window.__humanStream = __dashboardDiagnostics.streams.findLast(entry =>
          entry.socket.readyState === 1 && entry.url.endsWith('/sessions/${id}/stream'));
        window.__beforeFit = __humanStream.geometry.length;
        document.querySelector('.pane button[aria-label="Fit"]').click();
      })()`);
      await eventually(async () => await evaluate(
        "__humanStream.geometry.slice(__beforeFit).some(frame => frame.control === 'yours')") === true,
        10_000, 50, 'acknowledged human Fit');
      const { sessionId } = await openPage({ url: `${new URL(urls.at(-1)!).origin}/dashboard`, newWindow: true,
        viewport: { width: 1400, height: 900 }, beforeNavigateScript: dashboardDiagnosticsScript });
      const second = async (expression: string): Promise<unknown> => {
        const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true },
          sessionId) as { result: { value?: unknown }; exceptionDetails?: { text: string } };
        if (response.exceptionDetails) throw new Error(response.exceptionDetails.text);
        return response.result.value;
      };
      await eventually(async () => (await second(`!!window.ShellPuppetPane &&
        !!document.querySelector('meta[name="sp-csrf"]')`)) === true, 10_000);
      await second(`(() => {
        const box = document.createElement('div');
        box.style.cssText = 'position:fixed;left:0;top:0;width:350px;height:250px';
        document.body.append(box);
        window.__secondPane = ShellPuppetPane.create({ container: box, sessionId: '${id}',
          dashboardProof: document.querySelector('meta[name="sp-csrf"]').content,
          onGeometryReady: () => { window.__secondPaneAuto = window.__secondPane.autoFitGrid(); } });
        window.__follower = __dashboardDiagnostics.streams.at(-1);
      })()`);
      await eventually(async () => await second("typeof window.__secondPaneAuto === 'boolean'") === true,
        10_000, 50, 'second pane to exercise Auto fit after receiving its grid');
      const beforeDeparture = await second('__follower.geometry.length') as number;
      if (action !== 'keep') {
        const controller = (daemon.daemon as unknown as {
          geometryController: Map<string, { close: () => void; readyState: number }>;
        }).geometryController.get(id);
        expect(controller).toBeDefined();
        if (action === 'drop') controller!.close();
        if (action === 'dismiss') await evaluate(`document.querySelector('.pane [data-action="dismiss"]').click()`);
        if (action === 'reload') await send('Page.reload');
        if (action === 'pop') await evaluate(`(() => {
          window.__releaseFrames = 0;
          const send = WebSocket.prototype.send;
          WebSocket.prototype.send = function(data) {
            if (typeof data === 'string' && data.includes('"type":"release-grid"')) window.__releaseFrames++;
            return send.call(this, data);
          };
        })()`);
        if (action === 'pop') await send('Runtime.evaluate', {
          expression: 'document.querySelector(\'.pane [data-action="pop"]\').click()',
          returnByValue: true, userGesture: true,
        });
        await eventually(() => controller!.readyState === 3, 10_000);
        await eventually(async () => await second(`__follower.geometry.slice(${String(beforeDeparture)})
          .some(frame => frame.control === 'adopt')`) === true, 10_000, 50, 'follower to receive the owner departure');
        if (action === 'pop') {
          expect(await evaluate('window.__releaseFrames')).toBe(1);
          const { targetInfos } = await send('Target.getTargets', {}, true) as {
            targetInfos: { targetId: string; url: string }[] };
          const popped = targetInfos.find(info => info.url.includes('/dashboard#screen='))!;
          const { sessionId } = await send('Target.attachToTarget', { targetId: popped.targetId, flatten: true }, true) as { sessionId: string };
          await send('Page.bringToFront', {}, sessionId);
          const proof = await send('Runtime.evaluate', {
            expression: "document.querySelector('meta[name=sp-csrf]').content", returnByValue: true,
          }, sessionId) as { result: { value: string } };
          const owners = (daemon.daemon as unknown as {
            geometryController: Map<string, { protocol: string }>;
          }).geometryController;
          await eventually(async () => {
            const frame = await send('Runtime.evaluate', { expression:
              "document.querySelector('.pane-size')?.textContent", returnByValue: true }, sessionId) as { result: { value?: string } };
            return !!frame.result.value?.includes('×') && !frame.result.value.includes('following') &&
              owners.get(id)?.protocol === 'sp-csrf.' + proof.result.value;
          }, 30_000);
        }
      }
      return await second(`({ auto: window.__secondPaneAuto, after: __secondPane.autoFitGrid(),
        takes: __follower.resizes.filter(frame => frame.take).length,
        geometry: __follower.geometry[0], latestControl: __follower.geometry.at(-1)?.control,
        offeredTransfer: __follower.geometry.some(frame => frame.dashboardTransferable) })`);
    },
  });
  const result = shot.probe as { auto: boolean; after: boolean; takes: number;
    geometry?: { dashboardTransferable?: boolean; control: string };
    latestControl?: string; offeredTransfer: boolean };
  expect(result.geometry?.control, JSON.stringify(result)).toBe('adopt');
  expect(result.geometry?.dashboardTransferable, JSON.stringify(result)).toBe(false);
  expect(result.auto, JSON.stringify(result)).toBe(false);
  expect(result.after, JSON.stringify(result)).toBe(false);
  expect(result.takes).toBe(0);
  expect(result.offeredTransfer, JSON.stringify(result)).toBe(false);
  expect(result.latestControl).toBe('adopt');
});

let browser: string | null = null;
const FIT_SETTLE_MS = 3000 + 250 + 100;
beforeAll(async () => { browser = await findBrowser(); }, 60_000);
afterEach(async () => { await running?.stop(); running = null; }, 120_000);

it('fits a settled layout once per free pane, keeps the floor, and stops when switched off', async (context) => {
  if (!browser) { context.skip(); return; }
  const urls: string[] = [];
  const daemon = running = await startTestDaemon({
    launcher: (url) => { urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app', browser: 'mock' }); },
    idleCheckIntervalMs: 600_000,
  });
  const ids: string[] = [];
  for (let index = 0; index < 2; index++) {
    const started = await api(daemon.port, daemon.token, '/sessions', {
      body: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: false,
        openViewer: false, cols: 100, rows: 30 },
    });
    expect(started.status).toBe(200);
    ids.push(String(started.body['id']));
  }
  expect((await api(daemon.port, daemon.token, `/sessions/${ids[1]}/resize`,
    { body: { cols: 100, rows: 30, hold: true } })).status).toBe(200);
  expect((await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
  const shot = await captureDashboard({ browser, viewerUrl: urls.at(-1)!, width: 1920, height: 1080,
    drive: true, probeOnly: true, timeoutMs: 120_000,
    beforeNavigateScript: `(() => {
      window.__resizes = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data) {
        if (typeof data === 'string' && data.includes('"type":"resize"'))
          window.__resizes.push({ url: this.url, frame: JSON.parse(data) });
        return send.call(this, data);
      };
    })()`,
    probe: `(() => {
      if (document.getElementById('connection')?.textContent !== 'Connected' ||
          [...document.querySelectorAll('.pane-size')].filter(x => x.textContent.includes('×')).length !== 2) return null;
      return true;
    })()`,
    interact: async ({ evaluate }) => evaluate(`(async () => {
      const initial = document.getElementById('auto-fit').getAttribute('aria-pressed');
      window.__resizes.length = 0;
      document.getElementById('focus').click();
      const waitFor = async (step, read, ready) => {
        let last;
        const started = Date.now();
        while (Date.now() - started < 5000) {
          last = read();
          if (ready(last)) return;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw new Error('Timed out waiting for ' + step + '; last observed: ' + JSON.stringify(last));
      };
      await waitFor('the Focus pane take', () => ({
        active: document.getElementById('focus').classList.contains('active'),
        resizes: window.__resizes.slice(),
      }), state => state.active && state.resizes.some(frame => frame.url.includes(${JSON.stringify(ids[0])}) && frame.frame.take));
      await new Promise(resolve => setTimeout(resolve, ${FIT_SETTLE_MS}));
      const on = window.__resizes.slice();
      document.getElementById('auto-fit').click();
      window.__resizes.length = 0;
      document.getElementById('grid').click();
      await waitFor('the settled Grid layout', () => ({
        active: document.getElementById('grid').classList.contains('active'),
        panes: [...document.querySelectorAll('.pane')].map(pane => pane.getBoundingClientRect().width),
      }), state => state.active && state.panes.length === 2 && state.panes.every(width => width > 0));
      await new Promise(resolve => setTimeout(resolve, ${FIT_SETTLE_MS}));
      return { initial, on, off: window.__resizes.slice(),
        saved: JSON.parse(localStorage.getItem('shellpuppet.dashboard')).autoFit };
    })()`),
  });
  const result = shot.probe as { initial: string; on: { url: string; frame: { cols: number; rows: number } }[];
    off: unknown[]; saved: boolean };
  expect(result.initial).toBe('true');
  expect(result.on.filter(x => x.url.includes(ids[0]!))).toHaveLength(1);
  expect(result.on.filter(x => x.url.includes(ids[1]!))).toHaveLength(0);
  expect(result.on.every(x => x.frame.cols >= 80 && x.frame.rows >= 24)).toBe(true);
  expect(result.off).toEqual([]);
  expect(result.saved).toBe(false);
}, 150_000);

it('takes a newly arrived pane within three seconds during ten seconds of session churn', async (context) => {
  if (!browser) { context.skip(); return; }
  const urls: string[] = [];
  const daemon = running = await startTestDaemon({
    launcher: (url) => { urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app', browser: 'mock' }); },
    idleCheckIntervalMs: 600_000,
  });
  expect((await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
  const shot = await captureDashboard({ browser, viewerUrl: urls.at(-1)!, width: 1280, height: 720,
    drive: true, timeoutMs: 120_000,
    beforeNavigateScript: `(() => {
      new MutationObserver(() => {
        if (window.__arrivedAt === undefined && document.querySelector('.pane[data-session]')) {
          window.__arrivedAt = performance.now();
        }
      }).observe(document, { childList: true, subtree: true });
      window.__takes = [];
      window.__takeFrames = [];
      requestAnimationFrame(function recordTakeFrame(time) {
        window.__takeFrames.push(time);
        requestAnimationFrame(recordTakeFrame);
      });
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data) {
        if (typeof data === 'string' && data.includes('"type":"window-register"')) window.__feed = this;
        if (typeof data === 'string' && data.includes('"type":"resize"'))
          window.__takes.push({ at: performance.now(), url: this.url, ...JSON.parse(data) });
        return send.call(this, data);
      };
    })()`,
    probe: `(() => document.getElementById('connection')?.textContent === 'Connected' && window.__feed ? true : null)()`,
    interact: async ({ evaluate }) => {
      const started = await api(daemon.port, daemon.token, '/sessions', { body: {
        command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: false,
        openViewer: false, cols: 100, rows: 30,
      } });
      expect(started.status).toBe(200);
      const id = String(started.body['id']);
      const measured = await evaluate(`(async () => {
        const waitFor = async (step, read, ready) => {
          let last;
          const started = performance.now();
          while (performance.now() - started < 15000) {
            last = read();
            if (ready(last)) return last;
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          throw new Error('Timed out waiting for ' + step + '; last observed: ' + JSON.stringify(last));
        };
        await waitFor('the arriving pane', () => document.querySelectorAll('.pane[data-session=${JSON.stringify(id)}]').length,
          count => count === 1);
        const arrivedAt = window.__arrivedAt;
        window.__churnChanges = 0;
        const change = () => {
          const index = ++window.__churnChanges;
          const churnId = 'churn-' + Math.ceil(index / 2);
          const frame = index % 2 === 1
            ? { type: 'session-added', session: { id: churnId, label: churnId } }
            : { type: 'session-removed', session: churnId };
          const roster = window.__dashboardDiagnostics.streams.find(s => s.socket === window.__feed).windowState;
          const local = roster.assignments[roster.designated];
          window.__feed.onmessage({ data: JSON.stringify(frame) });
          window.__feed.onmessage({ data: JSON.stringify({ ...roster, assignments: {
            [roster.designated]: index % 2 === 1 ? [...local, churnId] : local
          } }) });
        };
        change();
        window.__churnTimer = setInterval(change, 800);
        await waitFor('13 churn changes over ten seconds', () => window.__churnChanges, count => count >= 13);
        clearInterval(window.__churnTimer);
        const takes = window.__takes.filter(frame => frame.url.includes(${JSON.stringify(id)}) && frame.take);
        const until = takes[0]?.at ?? performance.now();
        let maxFrameGap = 0, measuredFrames = 0;
        const decisionGaps = [];
        for (let index = 1; index < window.__takeFrames.length; index++) {
          const previous = window.__takeFrames[index - 1], current = window.__takeFrames[index];
          if (current >= arrivedAt && previous <= until) {
            measuredFrames++;
            maxFrameGap = Math.max(maxFrameGap, current - previous);
          }
          if (previous < arrivedAt + 3000 && current > arrivedAt && previous < until)
            decisionGaps.push({ from: previous, to: current, gap: current - previous });
        }
        return { arrivedAt, changes: window.__churnChanges,
          takes, maxFrameGap, measuredFrames, decisionGaps, frames: window.__takeFrames.slice() };
      })()`) as { arrivedAt: number; changes: number; takes: { at: number }[]; maxFrameGap: number; measuredFrames: number;
        decisionGaps: { from: number; to: number; gap: number }[]; frames: number[] };
      return measured;
    },
  });
  const result = shot.probe as { arrivedAt: number; changes: number; takes: { at: number }[];
    maxFrameGap: number; measuredFrames: number; decisionGaps: { from: number; to: number; gap: number }[]; frames: number[] };
  // Stall evidence counts only frame pairs delivered inside the arrival-to-deadline interval.
  const decisionPairs = deliveredPairs(result.frames, result.arrivedAt, result.arrivedAt + 3000);
  const takeDelay = result.takes[0] === undefined ? undefined : result.takes[0].at - result.arrivedAt;
  const gap = decisionStall(result.decisionGaps, decisionPairs, result.arrivedAt, result.arrivedAt + 3000);
  const details = JSON.stringify({ takeDelay, changes: result.changes, decisionPairs, gap });
  if ((takeDelay === undefined || takeDelay > 3000) && gap !== null) {
    throw new Error(`runner stalled during the Auto fit decision: ${details}`);
  }
  expect(result.changes, details).toBeGreaterThanOrEqual(13);
  expect(result.takes.length, details).toBeGreaterThan(0);
  expect(takeDelay, details).toBeLessThanOrEqual(3000);
}, 240_000);

it.each([true, false])('focus profile keeps one floor-sized fit with Auto fit %s', async (enabled) => {
  if (!browser) return;
  const { config, problems } = parseDaemonConfig({ launcher: { profiles: [{
    name: 'focus-shell', command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
    shell: false, open: 'focus',
  }] } });
  expect(problems).toEqual([]);
  const urls: string[] = [];
  const daemon = running = await startTestDaemon({
    launchProfiles: config.launcher,
    launcher: (url) => { urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app', browser: 'mock' }); },
    idleCheckIntervalMs: 600_000,
  });
  expect((await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
  const shot = await captureDashboard({ browser, viewerUrl: urls.at(-1)!, width: 600, height: 210,
    drive: true, timeoutMs: 120_000,
    beforeNavigateScript: `(() => {
      window.__resizes = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data) {
        if (typeof data === 'string' && data.includes('"type":"resize"')) window.__resizes.push(JSON.parse(data));
        return send.call(this, data);
      };
    })()`,
    probe: `(() => {
      const state = (window.__focusProbe ||= { phase: 0 });
      if (state.started && Date.now() - state.started > 20000 + ${FIT_SETTLE_MS}) return JSON.stringify({ timeout: true, phase: state.phase,
        connection: document.getElementById('connection')?.textContent,
        error: document.getElementById('error-message')?.textContent,
        paneSize: document.querySelector('.pane-size')?.textContent,
        terminalHeight: document.querySelector('.pane-term')?.clientHeight,
        headerHeight: document.querySelector('header')?.clientHeight,
        layout: document.getElementById('panes')?.dataset.layout,
        frames: window.__resizes });
      if (state.phase === 0) {
        const profile = document.getElementById('profile');
        if (document.getElementById('connection')?.textContent !== 'Connected' ||
            !profile?.querySelector('option[value="focus-shell"]') ||
            document.getElementById('start')?.disabled !== false ||
            (!${String(enabled)} && !document.getElementById('auto-fit'))) return null;
        state.started = Date.now();
        if (!${String(enabled)}) document.getElementById('auto-fit').click();
        document.getElementById('launcher-toggle').click();
        profile.value = 'focus-shell';
        profile.dispatchEvent(new Event('change'));
        document.getElementById('start').click();
        state.phase = 1;
        return null;
      }
      const card = document.querySelector('.pane');
      if (!card || !card.querySelector('.pane-size')?.textContent.includes('×')) return null;
      const tile = card.querySelector('.pane-term');
      if (!tile || !window.__resizes?.length || typeof Terminal !== 'function' || typeof window.FitAddon?.FitAddon !== 'function') return null;
      if (!state.firstResizeAt) state.firstResizeAt = Date.now();
      if (Date.now() - state.firstResizeAt < ${FIT_SETTLE_MS}) return null;
      const host = document.createElement('div');
      host.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;width:' + tile.clientWidth +
        'px;height:' + tile.clientHeight + 'px';
      document.body.append(host);
      const terminal = new Terminal({ fontSize: 6,
        fontFamily: 'ui-monospace, "Cascadia Code", Consolas, monospace' });
      const fit = new FitAddon.FitAddon();
      terminal.loadAddon(fit); terminal.open(host);
      const proposal = fit.proposeDimensions();
      terminal.dispose(); host.remove();
      return JSON.stringify({ frames: window.__resizes, proposal,
        layout: document.getElementById('panes').dataset.layout,
        tile: [tile.clientWidth, tile.clientHeight] });
    })()`,
  });
  const result = JSON.parse(String(shot.probe)) as { timeout?: boolean; frames: { cols: number; rows: number; take: boolean }[];
    proposal?: { cols: number; rows: number }; layout?: string; tile?: number[] };
  expect(result.timeout, JSON.stringify(result)).toBeUndefined();
  expect(result.layout).toBe('focus');
  expect(result.proposal?.rows, JSON.stringify(result)).toBeLessThan(24);
  expect(result.frames, JSON.stringify(result)).toHaveLength(1);
  expect(result.frames[0]).toMatchObject({ take: true });
  expect(result.frames[0]!.cols).toBeGreaterThanOrEqual(80);
  expect(result.frames[0]!.rows).toBeGreaterThanOrEqual(24);
}, 150_000);

it('debounces a changing-width drag into one resize after settling', async (context) => {
  if (!browser) { context.skip(); return; }
  const urls: string[] = [];
  const daemon = running = await startTestDaemon({
    launcher: (url) => { urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app', browser: 'mock' }); },
    idleCheckIntervalMs: 600_000,
  });
  expect((await api(daemon.port, daemon.token, '/sessions', { body: {
    command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: false,
    openViewer: false, cols: 100, rows: 30,
  } })).status).toBe(200);
  expect((await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
  const shot = await captureDashboard({ browser, viewerUrl: urls.at(-1)!, width: 1800, height: 900,
    drive: true, timeoutMs: 120_000,
    beforeNavigateScript: `(() => {
      window.__resizes = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data) {
        if (typeof data === 'string' && data.includes('"type":"resize"')) window.__resizes.push(JSON.parse(data));
        return send.call(this, data);
      };
    })()`,
    probe: `(() => document.getElementById('connection')?.textContent === 'Connected' &&
      document.querySelector('.pane-size')?.textContent.includes('×') ? true : null)()`,
    interact: async ({ evaluate }) => evaluate(`(async () => {
      await new Promise(resolve => setTimeout(resolve, 450));
      window.__resizes.length = 0;
      const root = document.getElementById('panes');
      for (const width of [1600, 1450, 1300, 1150, 1000, 850]) {
        root.style.width = width + 'px';
        window.dispatchEvent(new Event('resize'));
        await new Promise(resolve => setTimeout(resolve, 35));
      }
      await new Promise(resolve => setTimeout(resolve, 500));
      return { frames: window.__resizes, width: root.clientWidth };
    })()`),
  });
  const result = shot.probe as { frames: { cols: number; rows: number; take: boolean }[]; width: number };
  expect(result.width).toBe(850);
  expect(result.frames, JSON.stringify(result)).toHaveLength(1);
  expect(result.frames[0]).toMatchObject({ take: true });
}, 150_000);

it('clears a same-size Fit request and sends no repeat take across three relayouts', async (context) => {
  if (!browser) { context.skip(); return; }
  type Grid = { cols: number; rows: number; control?: string };
  type State = { passes: number; taken: number; takes: Grid[]; geometry: Grid[]; arrangements: number };
  let observed: State | undefined;
  let relayout = 0;
  const urls: string[] = [];
  const daemon = running = await startTestDaemon({
    launcher: (url) => { urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app', browser: 'mock' }); },
    idleCheckIntervalMs: 600_000,
  });
  const started = await api(daemon.port, daemon.token, '/sessions', { body: {
    command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: false,
    openViewer: false, cols: 100, rows: 30,
  } });
  expect(started.status).toBe(200);
  expect((await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
  const shot = await captureDashboard({ browser, viewerUrl: urls.at(-1)!, width: 1400, height: 900,
    drive: true, probeOnly: true, timeoutMs: 120_000,
    failureFacts: () => ({ relayout, passes: observed?.passes, taken: observed?.taken, arrangements: observed?.arrangements,
      takeCount: observed?.takes.length, takes: observed?.takes.slice(-6), geometry: observed?.geometry.slice(-6) }),
    beforeNavigateScript: `(() => {
      const fit = window.__fit = { passes: 0, taken: 0 };
      let api;
      Object.defineProperty(window, 'ShellPuppetPane', {
        configurable: true, get: () => api,
        set(value) {
          api = value;
          const create = api.create;
          api.create = options => {
            const client = create({ ...options, onGridTaken() { fit.taken++; options.onGridTaken(); } });
            const auto = client.autoFitGrid.bind(client);
            client.autoFitGrid = (...args) => { const result = auto(...args); fit.passes++; return result; };
            return client;
          };
        }
      });
    })()`,
    probe: `(() => {
      const stream = window.__dashboardDiagnostics?.streams?.find(s => s.url.endsWith('/stream') && s.socket.readyState === 1);
      return window.__fit?.passes > 0 && stream?.geometry.at(-1)?.control === 'yours';
    })()`,
    interact: async ({ evaluate }) => {
      await evaluate('document.fonts.ready.then(() => true)');
      const state = `(() => {
        const stream = window.__dashboardDiagnostics.streams.find(s => s.url.endsWith('/stream') && s.socket.readyState === 1);
        const grid = frame => ({ cols: Number(frame.cols), rows: Number(frame.rows),
          control: ['yours', 'adopt', 'held'].includes(frame.control) ? frame.control : undefined });
        return { ...window.__fit, takes: stream.resizes.filter(frame => frame.take).map(grid), geometry: stream.geometry.map(grid),
          arrangements: window.__dashboardDiagnostics.arrangements };
      })()`;
      const read = async () => {
        observed = await evaluate(state) as State;
        return observed;
      };
      const before = await read();
      const grid = before.geometry.at(-1)!;
      // Vary the dashboard width while keeping the pane's measured grid constant.
      await evaluate(`(() => {
        const term = document.querySelector('.pane-term');
        const size = getComputedStyle(term);
        term.style.width = size.width;
        term.style.height = size.height;
        document.querySelector('.pane button[aria-label="Fit"]').click();
      })()`);
      let last = before;
      await eventually(async () => {
        last = await read();
        return last.taken > before.taken && last.geometry.length > before.geometry.length;
      }, 10_000, 50, 'same-size Fit acknowledgement on the pane', () => last);
      const wanted = { cols: grid.cols, rows: grid.rows };
      expect(last.takes.slice(before.takes.length), JSON.stringify(last)).toMatchObject([wanted]);
      expect(last.geometry.at(-1), JSON.stringify(last)).toMatchObject({ ...wanted, control: 'yours' });
      const acknowledged = last;
      for (const margin of [1, 2, 3]) {
        relayout = margin;
        const previous = last;
        await evaluate(`(() => {
          document.getElementById('panes').style.marginRight = '${margin}px';
          window.dispatchEvent(new Event('resize'));
        })()`);
        await eventually(async () => {
          last = await read();
          return last.arrangements > previous.arrangements;
        }, 10_000, 50, 'arrangement after relayout ' + String(margin), () => last);
        // An unchanged pane need not run Auto fit. Let any scheduled pass settle before checking for a repeat take.
        await evaluate('new Promise(resolve => setTimeout(resolve, 400))');
        last = await read();
        expect(last.takes.slice(acknowledged.takes.length), JSON.stringify(last)).toEqual([]);
      }
      return last.arrangements - acknowledged.arrangements;
    },
  });
  expect(shot.probe).toBeGreaterThanOrEqual(3);
}, 150_000);

// The daemon publishes the registered window pairs before it accepts a move.
async function movePanes(evaluate: (expression: string) => Promise<unknown>, ids: string[],
  target: 'primary' | 'second', before?: string): Promise<void> {
  const feed = "window.__dashboardDiagnostics.streams.findLast(entry => entry.url.endsWith('/dashboard/events'))";
  await eventually(async () => await evaluate(`${feed}?.windowState?.windows.length === 2`) === true,
    20_000, 50, 'both dashboard windows to register');
  await evaluate(`(() => {
    const feed = ${feed};
    const [primary, second] = feed.windowState.windows;
    for (const session of ${JSON.stringify(ids)}) feed.socket.send(JSON.stringify({
      type: 'window-move', session, source: ${target === 'primary' ? 'second' : 'primary'},
      target: ${target}, before: ${JSON.stringify(before)},
    }));
  })()`);
}

it('keeps pane control through Enlarge, a closed session, and Restore in two windows', async (context) => {
  if (!browser) { context.skip(); return; }
  const urls: string[] = [];
  const daemon = running = await startTestDaemon({
    launcher: (url) => { urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app', browser: 'mock' }); },
    idleCheckIntervalMs: 600_000,
  });
  const ids: string[] = [];
  for (let index = 0; index < 6; index++) {
    const started = await api(daemon.port, daemon.token, '/sessions', { body: {
      command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: false,
      openViewer: false, cols: 129, rows: 49,
    } });
    expect(started.status).toBe(200);
    ids.push(String(started.body['id']));
  }
  expect((await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
  const shot = await captureDashboard({ browser, viewerUrl: urls.at(-1)!, width: 1920, height: 1080,
    drive: true, probeOnly: true, timeoutMs: 120_000,
    beforeNavigateScript: `(() => {
      window.__resizes = [];
      window.__fitFrames = [];
      window.__fitSteps = [];
      window.__fitPhase = 'initial';
      window.__recordFitStep = step => window.__fitSteps.push({
        step, at: performance.now(), viewport: [innerWidth, innerHeight], scale: devicePixelRatio,
        share: document.getElementById('share-count')?.textContent,
        panes: [...document.querySelectorAll('.pane')].map(card => ({
          id: card.dataset.session, size: card.querySelector('.pane-size')?.textContent,
          width: card.querySelector('.pane-term')?.clientWidth,
          height: card.querySelector('.pane-term')?.clientHeight,
          geometry: window.__dashboardDiagnostics?.streams.findLast(entry =>
            entry.socket.readyState === 1 && entry.url.endsWith('/sessions/' + card.dataset.session + '/stream'))
            ?.geometry.at(-1),
        })),
        resizes: window.__resizes.slice(),
      });
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data) {
         if (typeof data === 'string' && data.includes('"type":"resize"')) {
           const frame = { url: this.url, ...JSON.parse(data), at: performance.now(),
             phase: window.__fitPhase, caller: new Error().stack?.split(String.fromCharCode(10)).slice(1, 5).join(' | ') };
           window.__fitFrames.push(frame);
           if (window.__delayRestoredTake && frame.take) {
             setTimeout(() => { window.__resizes.push(frame); send.call(this, data); }, 4500);
             if (this === window.__enlarged.socket && !frame.automatic) queueMicrotask(window.__deliverEnlarge);
             return;
           }
           window.__resizes.push(frame);
         }
        return send.call(this, data);
      };
    })()`,
    probe: `(() => document.getElementById('connection')?.textContent === 'Connected' &&
      document.querySelectorAll('.pane-size').length === 6 &&
      [...document.querySelectorAll('.pane')].every(pane => window.__dashboardDiagnostics?.streams?.some(entry =>
        entry.url.endsWith('/sessions/' + pane.dataset.session + '/stream') &&
        entry.socket.readyState === 1 && entry.geometry.at(-1)?.control === 'yours')) ? true : null)()`,
    interact: async ({ evaluate, send, openPage }) => {
      const { sessionId } = await openPage({ url: `${new URL(urls.at(-1)!).origin}/dashboard`, newWindow: true,
        viewport: { width: 1920, height: 1080 }, beforeNavigateScript: dashboardDiagnosticsScript });
      const evaluateSecond = async (expression: string): Promise<unknown> => {
        const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true },
          sessionId) as { result: { value?: unknown } };
        return response.result.value;
      };
      const waitFor = async (step: string, read: () => Promise<unknown>, ready: (value: unknown) => boolean) => {
        let last: unknown;
        const started = Date.now();
        while (Date.now() - started < 20_000) {
          try { last = await read(); if (ready(last)) return; }
          catch (error) { last = String(error); }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new Error(`${step} did not settle after ${String(Date.now() - started)} ms: ${JSON.stringify(last)}`);
      };
      const share = (read: (expression: string) => Promise<unknown>) => read("document.getElementById('share-count')?.textContent");
      await movePanes(evaluate, ids.slice(4), 'second');
      await waitFor('primary sharing six sessions', () => share(evaluate), value => value === '4 of 6 here, 2 windows');
      await waitFor('second window sharing six sessions', () => share(evaluateSecond), value => value === '2 of 6 here, 2 windows');
      // Restore must take the returning pane back from its acknowledged owner.
      await eventually(async () => await evaluateSecond(`${JSON.stringify(ids.slice(4))}.every(id =>
        window.__dashboardDiagnostics.streams.findLast(entry => entry.socket.readyState === 1 &&
          entry.url.endsWith('/sessions/' + id + '/stream'))?.geometry.at(-1)?.control === 'yours')`) === true,
        20_000, 50, 'second window to control both moved panes before Enlarge');
      await evaluateSecond(`(() => {
        window.__resizes = [];
        const secondSend = WebSocket.prototype.send;
        WebSocket.prototype.send = function(data) {
          if (typeof data === 'string' && data.includes('"type":"resize"'))
            window.__resizes.push({ url: this.url, ...JSON.parse(data) });
          return secondSend.call(this, data);
        };
      })()`);
      await send('Page.bringToFront');
      // Let the diagnostics see the real Enlarge reply, but deliver it to the
      // pane only once Restore has asked for its smaller grid on the same socket.
      await evaluate(`(() => { window.__fitPhase = 'enlarge'; window.__recordFitStep('before Enlarge');
        const stream = window.__enlarged = window.__dashboardDiagnostics.streams.findLast(entry =>
          entry.socket.readyState === 1 && entry.url.endsWith('/sessions/${ids[1]}/stream'));
        const socket = stream.socket, receive = socket.onmessage, messages = [];
        socket.onmessage = event => messages.push(event);
        window.__deliverEnlarge = () => {
          socket.onmessage = receive;
          for (const event of messages) receive.call(socket, event);
        };
        document.querySelector('.pane[data-session="${ids[1]}"] button[aria-label="Enlarge"]').click();
        window.__recordFitStep('after Enlarge'); })()`);
      await waitFor('Enlarge reply', () => evaluate(`(() => {
        const reply = window.__enlarged.geometry.at(-1);
        return document.querySelectorAll('.pane').length === 1 &&
          !!document.querySelector('.pane button[aria-label="Restore"]') && reply?.control === 'yours' &&
          window.__fitFrames.some(frame => frame.phase === 'enlarge' && frame.url === window.__enlarged.url &&
            frame.take && !frame.automatic && frame.cols === reply.cols && frame.rows === reply.rows);
      })()`), value => value === true);
      expect((await api(daemon.port, daemon.token, `/sessions/${ids[0]}`, { method: 'DELETE' })).status).toBe(200);
      await evaluateSecond(`window.__resizes.length = 0`);
      await movePanes(evaluate, [ids[4]!], 'primary');
      await waitFor('primary sharing five sessions', () => share(evaluate), value => value === '4 of 5 here, 2 windows');
      await evaluate(`(() => { window.__fitPhase = 'restore'; window.__recordFitStep('before Restore');
        window.__resizes.length = 0; window.__delayRestoredTake = true;
        document.querySelector('.pane button[aria-label="Restore"]').click();
        window.__recordFitStep('after Restore'); })()`);
      const state = `(() => ({
        share: document.getElementById('share-count')?.textContent,
        viewport: [innerWidth, innerHeight], scale: devicePixelRatio,
        steps: window.__fitSteps?.slice(), frames: window.__fitFrames?.slice(),
        panes: [...document.querySelectorAll('.pane')].map(card => {
          const stream = window.__dashboardDiagnostics.streams.findLast(entry =>
            entry.socket.readyState === 1 && entry.url.endsWith('/sessions/' + card.dataset.session + '/stream'));
          const geometry = stream?.geometry.at(-1);
          const term = card.querySelector('.pane-term');
          return { id: card.dataset.session, size: card.querySelector('.pane-size')?.textContent,
            width: term?.clientWidth, height: term?.clientHeight,
            font: term && getComputedStyle(term).fontSize, geometry };
        }),
        resizes: window.__resizes.slice(),
      }))()`;
      const owns = (value: unknown, count: number) => {
        const { panes } = value as { panes: { size: string; geometry?: { control: string; cols: number; rows: number } }[] };
        return panes.length === count && panes.every(({ size, geometry }) => geometry?.control === 'yours' &&
          size === `${geometry.cols}×${geometry.rows}`);
      };
      const readFirst = () => evaluate(state), readSecond = () => evaluateSecond(state);
      await waitFor('acknowledged restored takes', readFirst, value => owns(value, 4));
      await send('Page.bringToFront', {}, sessionId);
      await waitFor('acknowledged second window fit', readSecond, value => owns(value, 1));
      await evaluate(`window.__recordFitStep('after acknowledgements')`);
      const first = await readFirst();
      const second = await readSecond();
      return { ...first as object, second };
    },
  });
  const result = shot.probe as { share: string; panes: { id: string; size: string }[];
    frames: { url: string; phase: string; cols: number; rows: number; take?: boolean; automatic?: boolean }[];
    second: { share: string; panes: { id: string; size: string }[];
      resizes: { url: string; cols: number; rows: number; take: boolean }[] } };
  expect(result.share).toBe('4 of 5 here, 2 windows');
  expect(result.panes.map((pane) => pane.id)).toEqual(ids.slice(1, 5));
  expect(result.panes.every((pane) => !pane.size.includes('following')), JSON.stringify(result)).toBe(true);
  expect(result.second.share).toBe('1 of 5 here, 2 windows');
  expect(result.second.panes.map((pane) => pane.id)).toEqual(ids.slice(5));
  expect(result.second.panes.every((pane) => !pane.size.includes('following')), JSON.stringify(result)).toBe(true);
  // Count requests when the pane makes them, including any still held by the send delay.
  for (const pane of result.panes) {
    const requests = result.frames.filter(frame => frame.phase === 'restore' && frame.url.endsWith(`/sessions/${pane.id}/stream`));
    expect(requests.length, JSON.stringify(result)).toBeLessThanOrEqual(1);
    if (pane.id === ids[1]) {
      expect(requests[0]?.take).toBe(true);
      expect(requests[0]?.automatic).not.toBe(true);
      expect(pane.size).toBe(`${requests[0]!.cols}×${requests[0]!.rows}`);
    }
  }
  expect(result.second.resizes.filter((frame) => frame.url.includes(`/sessions/${ids[5]}/stream`)).length,
    JSON.stringify(result)).toBeLessThanOrEqual(1);
}, 180_000);

it('takes only the final grid when two window assignments arrive in separate steps', async (context) => {
  if (!browser) { context.skip(); return; }
  const urls: string[] = [];
  const daemon = running = await startTestDaemon({
    launcher: (url) => { urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app', browser: 'mock' }); },
    idleCheckIntervalMs: 600_000,
  });
  const ids: string[] = [];
  const startSession = async () => {
    const started = await api(daemon.port, daemon.token, '/sessions', { body: {
      command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: false,
      openViewer: false, cols: 129, rows: 49,
    } });
    expect(started.status).toBe(200);
    ids.push(String(started.body['id']));
  };
  for (let index = 0; index < 6; index++) await startSession();
  expect((await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
  const shot = await captureDashboard({ browser, viewerUrl: urls.at(-1)!, width: 1920, height: 1080,
    drive: true, probeOnly: true, timeoutMs: 120_000,
    probe: `(() => document.getElementById('connection')?.textContent === 'Connected' &&
      document.querySelectorAll('.pane-size').length === 6 &&
      [...document.querySelectorAll('.pane')].every(pane => window.__dashboardDiagnostics?.streams?.some(entry =>
        entry.url.endsWith('/sessions/' + pane.dataset.session + '/stream') &&
        entry.socket.readyState === 1 && entry.geometry.at(-1)?.control === 'yours')) ? true : null)()`,
    interact: async ({ evaluate, send, openPage }) => {
      const { sessionId } = await openPage({ url: `${new URL(urls.at(-1)!).origin}/dashboard`, newWindow: true,
        viewport: { width: 1920, height: 1080 }, beforeNavigateScript: dashboardDiagnosticsScript });
      const evaluateSecond = async (expression: string): Promise<unknown> => {
        const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true },
          sessionId) as { result: { value?: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } } };
        if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
        return response.result.value;
      };
      type Grid = { cols: number; rows: number; control: string };
      type WindowState = { share: string; panes: { id: string; size: string }[];
        resizes: { url: string; cols: number; rows: number; take: boolean }[];
        streams: { url: string; readyState: number; geometry: Grid[] }[] };
      const read = async (run: (expression: string) => Promise<unknown>): Promise<WindowState> =>
        await run(`(() => {
          const state = ${dashboardTimeoutProbe};
          return { ...state, resizes: state.streams.flatMap(entry =>
            entry.resizes.map(frame => ({ url: entry.url, ...frame }))) };
        })()`) as WindowState;
      const waitFor = async (step: string, run: () => Promise<unknown>, ready: (value: unknown) => boolean) => {
        let last: unknown;
        await eventually(async () => {
          last = await run();
          return ready(last);
        }, 20_000, 100, step, () => last);
      };
      await movePanes(evaluate, ids.slice(4), 'second');
      await waitFor('initial primary share', () => read(evaluate),
        value => (value as { share?: string })?.share === '4 of 6 here, 2 windows');
      await waitFor('initial second share',
        () => evaluateSecond("document.getElementById('share-count')?.textContent"),
        value => value === '2 of 6 here, 2 windows');
      const fitted = (state: WindowState): boolean => state.panes.length > 0 && state.panes.every(pane => {
        const geometry = state.streams.filter(entry => entry.readyState === 1 &&
          entry.url.includes(`/sessions/${pane.id}/stream`)).at(-1)?.geometry.at(-1);
        return geometry?.control === 'yours' && pane.size === `${geometry.cols}×${geometry.rows}`;
      });
      const waitForQuietFit = async (step: string, run: (expression: string) => Promise<unknown>) => {
        let last: WindowState | undefined;
        let signature = '';
        let quietSince = Date.now();
        await eventually(async () => {
          last = await read(run);
          const current = JSON.stringify({ share: last.share, panes: last.panes.map(pane => [pane.id, pane.size]),
            geometry: last.streams.map(entry => [entry.url, entry.readyState, entry.geometry.at(-1)]) });
          if (current !== signature) { signature = current; quietSince = Date.now(); }
          // Assignment settling is bounded at 900 ms; this quiet period means
          // no earlier fit can arrive after the test clears the traffic log.
          return fitted(last) && Date.now() - quietSince >= 1100;
        }, 20_000, 100, step, () => last);
      };
      // Chromium pauses animation frames in the background document. Give each
      // window foreground time to finish its own fit before checking both.
      await send('Page.bringToFront');
      await waitForQuietFit('settled initial primary fit', evaluate);
      await send('Page.bringToFront', {}, sessionId);
      await waitForQuietFit('settled initial second fit', evaluateSecond);
      const clearResizes = 'window.__dashboardDiagnostics.streams.forEach(entry => { entry.resizes.length = 0; })';
      await evaluate(clearResizes);
      await evaluateSecond(clearResizes);
      await send('Page.bringToFront');
      await evaluate(`(() => {
        // Keep the old window's controller alive while the transferred pane
        // connects, so its first geometry explicitly reports that owner.
        const close = WebSocket.prototype.close;
        WebSocket.prototype.close = function(...args) {
          if (this.url.includes('/sessions/${ids[3]}/stream') && !this.__delayedClose) {
            this.__delayedClose = true;
            setTimeout(() => close.apply(this, args), 2500);
            return;
          }
          return close.apply(this, args);
        };
      })()`);
      await movePanes(evaluate, [ids[4]!], 'primary');
      await waitFor('intermediate primary assignment', () => evaluate("document.getElementById('share-count').textContent"),
        value => value === '5 of 6 here, 2 windows');
      await movePanes(evaluate, [ids[3]!], 'second', ids[5]);
      await waitFor('final primary assignment', () => read(evaluate),
        value => {
          const state = value as { share?: string; panes?: { id: string }[] };
          return state?.share === '4 of 6 here, 2 windows' &&
            JSON.stringify(state.panes?.map(pane => pane.id)) === JSON.stringify([...ids.slice(0, 3), ids[4]]);
        });
      await waitForQuietFit('settled final primary fit', evaluate);
      await send('Page.bringToFront', {}, sessionId);
      // Assignment is synchronous, but a take needs a daemon round trip. A
      // fitted second window says nothing about the primary window's reply.
      await waitFor('both final assignments and acknowledged fits',
        async () => [await read(evaluate), await read(evaluateSecond)], value => {
        const [first, second] = value as [WindowState, WindowState];
        return first.share === '4 of 6 here, 2 windows' && second.share === '2 of 6 here, 2 windows' &&
          JSON.stringify(first.panes.map(pane => pane.id)) === JSON.stringify([...ids.slice(0, 3), ids[4]]) &&
          JSON.stringify(second.panes.map(pane => pane.id)) === JSON.stringify([ids[3], ids[5]]) &&
          [first, second].every(state => fitted(state) && state.resizes.filter(frame => frame.take).every(frame =>
            state.panes.find(pane => frame.url.includes(`/sessions/${pane.id}/stream`))?.size === `${frame.cols}×${frame.rows}`)) &&
          second.panes.every(pane => pane.size === second.panes[0]!.size) &&
          second.resizes.some(frame => frame.url.includes(`/sessions/${ids[3]}/stream`) && frame.take);
      });
      return { first: await read(evaluate), second: await read(evaluateSecond) };
    },
  });
  const result = shot.probe as { first: { panes: { id: string; size: string }[];
    resizes: { url: string; cols: number; rows: number; take: boolean }[] };
    second: { panes: { id: string; size: string }[];
      resizes: { url: string; cols: number; rows: number; take: boolean }[] } };
  expect(result.first.panes.map(pane => pane.id)).toEqual([...ids.slice(0, 3), ids[4]]);
  expect(result.second.panes.map(pane => pane.id)).toEqual([ids[3], ids[5]]);
  for (const state of [result.first, result.second]) {
    for (const frame of state.resizes.filter(frame => frame.take)) {
      const id = ids.find(id => frame.url.includes(`/sessions/${id}/stream`));
      expect(state.panes.find(pane => pane.id === id)?.size, JSON.stringify(result)).toBe(`${frame.cols}×${frame.rows}`);
    }
  }
  for (const id of [...ids.slice(0, 3), ids[4]])
    expect(result.first.resizes.filter(frame => frame.take && frame.url.includes(`/sessions/${id}/stream`)).length,
      JSON.stringify(result)).toBeLessThanOrEqual(1);
  for (const id of [ids[3]!, ids[5]!])
    expect(result.second.resizes.filter(frame => frame.take && frame.url.includes(`/sessions/${id}/stream`)).length,
      JSON.stringify(result)).toBeLessThanOrEqual(1);
  expect(result.second.resizes.filter(frame => frame.take && frame.url.includes(`/sessions/${ids[3]}/stream`)),
    JSON.stringify(result)).toHaveLength(1);
  expect(result.first.resizes.filter(frame => frame.take && frame.url.includes(`/sessions/${ids[3]}/stream`)),
    JSON.stringify(result)).toHaveLength(0);
}, 180_000);
