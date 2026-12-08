import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { captureDashboard } from './dashboardCapture.js';
import { api, startTestDaemon } from './helpers.js';
import type { TestDaemon } from './helpers.js';

let browser: string | null = null;
let daemon: TestDaemon | null = null;
beforeAll(async () => { browser = await findBrowser(); }, 60_000);
afterEach(async () => { await daemon?.stop(); daemon = null; }, 120_000);

async function openWithAssetFailure(path: string, failures: number) {
  const urls: string[] = [];
  daemon = await startTestDaemon({ idleCheckIntervalMs: 600_000,
    launcher: url => { urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app', browser: 'mock' }); },
  });
  const server = daemon.daemon['server'];
  const original = server.listeners('request')[0] as (req: IncomingMessage, res: ServerResponse) => void;
  let requests = 0;
  server.removeListener('request', original);
  server.on('request', (req, res) => {
    if (new URL(req.url!, `http://127.0.0.1:${String(daemon!.port)}`).pathname === path && ++requests <= failures) {
      res.writeHead(503, { 'cache-control': 'no-store' });
      res.end();
      return;
    }
    original(req, res);
  });
  const session = await api(daemon.port, daemon.token, '/sessions', { body: {
    command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: false,
    openViewer: false, cwd: process.cwd(), cols: 83, rows: 25,
  } });
  expect(session.status).toBe(200);
  expect((await api(daemon.port, daemon.token, '/dashboard/open', { body: {} })).status).toBe(200);
  return { id: String(session.body['id']), viewerUrl: urls.at(-1)!, requests: () => requests };
}

const requiredAssets = [
  '/viewer/dashboard-layout.js',
  '/viewer/dashboard-folders.js',
  '/viewer/dashboard.js',
  '/viewer/pane.js',
  '/vendor/xterm.js',
  '/viewer/dashboard.css',
  '/vendor/xterm.css',
];

it('allows the asset guard under the dashboard CSP', async context => {
  if (!browser) { context.skip(); return; }
  const page = await openWithAssetFailure('/viewer/dashboard-layout.js', 0);
  await captureDashboard({ browser, viewerUrl: page.viewerUrl, width: 1600, height: 1000,
    drive: true, probeOnly: true, timeoutMs: 60_000, probe: "document.readyState === 'complete'",
    interact: async ({ evaluate }) => {
      expect(await evaluate(`({ assetsReady: window.__shellpuppetAssetsReady,
        dashboardStarted: window.__shellpuppetDashboardStarted,
        cspViolations: window.__dashboardDiagnostics.cspViolations,
        assetErrorVisible: document.getElementById('error').hidden === false })`))
        .toEqual({ assetsReady: true, dashboardStarted: true, cspViolations: 0, assetErrorVisible: false });
    },
  });
}, 120_000);

it('serves required assets during concurrent dashboard loads', async () => {
  daemon = await startTestDaemon();
  const urls = requiredAssets.flatMap(path => Array.from({ length: 4 }, () => `http://127.0.0.1:${daemon!.port}${path}`));
  const responses = await Promise.all(urls.map(url => fetch(url)));
  const bodies = await Promise.all(responses.map(response => response.arrayBuffer()));
  for (const response of responses) expect(response.status).toBe(200);
  for (const body of bodies) expect(body.byteLength).toBeGreaterThan(0);
}, 60_000);

for (const path of requiredAssets) {
  it(`reloads when ${path} fails once`, async context => {
    if (!browser) { context.skip(); return; }
    const page = await openWithAssetFailure(path, 1);
    await captureDashboard({ browser, viewerUrl: page.viewerUrl, width: 1600, height: 1000,
      drive: true, probeOnly: true, timeoutMs: 60_000,
      probe: `!!document.querySelector('.pane[data-session="${page.id}"] .xterm-helper-textarea')`,
      interact: async ({ evaluate }) => {
        expect(page.requests()).toBe(2);
        expect(await evaluate("performance.getEntriesByType('navigation')[0]?.type")).toBe('reload');
      },
    });
  }, 120_000);
}

it('loads a normal dashboard without reloading', async context => {
  if (!browser) { context.skip(); return; }
  const page = await openWithAssetFailure('/viewer/dashboard-layout.js', 0);
  await captureDashboard({ browser, viewerUrl: page.viewerUrl, width: 1600, height: 1000,
    drive: true, probeOnly: true, timeoutMs: 60_000,
    probe: `!!document.querySelector('.pane[data-session="${page.id}"] .xterm-helper-textarea')`,
    interact: async ({ evaluate }) => {
      expect(page.requests()).toBe(1);
      expect(await evaluate("performance.getEntriesByType('navigation')[0]?.type")).toBe('navigate');
    },
  });
}, 120_000);

it('stops after one automatic reload and shows a reload control', async context => {
  if (!browser) { context.skip(); return; }
  const page = await openWithAssetFailure('/viewer/dashboard-layout.js', 2);
  await captureDashboard({ browser, viewerUrl: page.viewerUrl, width: 1600, height: 1000,
    drive: true, probeOnly: true, timeoutMs: 60_000,
    probe: `document.querySelector('#error')?.hidden === false && document.querySelector('#error-close')?.textContent === 'Reload dashboard'`,
    interact: async ({ evaluate }) => {
      expect(page.requests()).toBe(2);
      expect(await evaluate("performance.getEntriesByType('navigation')[0]?.type")).toBe('reload');
      expect(await evaluate("document.querySelector('#error-message')?.textContent")).toContain('required asset');
    },
  });
}, 120_000);

it('reports a failed asset path, status and timing without query credentials', async context => {
  if (!browser) { context.skip(); return; }
  const page = await openWithAssetFailure('/viewer/icon-180.png', 1);
  expect(page.viewerUrl).toContain('dt=');
  let message = '';
  try {
    await captureDashboard({ browser, viewerUrl: page.viewerUrl, width: 1600, height: 1000,
      drive: true, probeOnly: true, timeoutMs: 15_000, probe: 'false',
      beforeNavigateScript: `window.addEventListener('DOMContentLoaded', () => {
        const image = new Image(); image.src = '/viewer/icon-180.png?dt=r2-secret&token=r2-secret&grant=r2-secret';
        window.__redactionImage = image;
      });`,
    });
  } catch (error) { message = String(error); }
  expect(message).toContain('Browser capture failed; ');
  const details = JSON.parse(message.slice(message.indexOf('{'))) as {
    assetFailures: { url: string; status?: number; startedMs: number; durationMs: number }[];
  };
  const failure = details.assetFailures.find(item => item.url === '/viewer/icon-180.png');
  expect(failure?.url).toBe('/viewer/icon-180.png');
  expect(failure?.status).toBe(503);
  expect(failure?.startedMs).toBeGreaterThanOrEqual(0);
  expect(failure?.durationMs).toBeGreaterThanOrEqual(0);
  for (const credential of ['dt=', 'token=', 'grant=', 'r2-secret']) expect(message).not.toContain(credential);
}, 120_000);
