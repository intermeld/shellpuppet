/** Chair's Chromium test: real documents across a daemon restart, with Node sessions. */
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { captureDashboard } from './dashboardCapture.js';
import { api, eventually, makeTempHome, startTestDaemon, type TestDaemon } from './helpers.js';

type Layout = { daemonInstanceId: string; revision: number; newSessionsWindow: string; windows: { id: string; state: string; sessions: string[] }[] };
const layout = async (td: TestDaemon): Promise<Layout> => (await api(td.port, td.token, '/dashboard/layout')).body as unknown as Layout;
const change = async (td: TestDaemon, fields: Record<string, unknown>) => {
  const before = await layout(td);
  return api(td.port, td.token, '/dashboard/layout', { body: { ...fields, operationId: randomUUID(),
    daemonInstanceId: before.daemonInstanceId, expectedRevision: before.revision } });
};
const start = async (td: TestDaemon, label: string) => {
  const response = await api(td.port, td.token, '/sessions', { body: {
    command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: false, label, openViewer: false,
  } });
  expect(response.status).toBe(200);
  return String(response.body['id']);
};
const paneIds = `[...document.querySelectorAll('#panes .pane')].map(p => p.dataset.session)`;

it('reopens three dashboards on a fresh origin, restores relaunch order and closes an empty restored window', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  const home = makeTempHome('shellpuppet-layout-browser-');
  const urls: string[] = [];
  const options = { home, launcher: (url: string) => {
    urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app' as const });
  } };
  let td = await startTestDaemon(options);
  try {
    const first = await start(td, 'first');
    const second = await start(td, 'second');
    const third = await start(td, 'third');
    await api(td.port, td.token, '/dashboard/open', { body: {} });
    const capture = await captureDashboard({ browser, viewerUrl: urls[0]!, width: 1280, height: 720,
      drive: true, timeoutMs: 180_000, probeOnly: true,
      probe: `document.getElementById('connection')?.textContent === 'Connected' && document.querySelectorAll('#panes .pane').length === 3`,
      interact: async primary => {
        await primary.openPage({ url: `http://127.0.0.1:${td.port}/dashboard#screen=w-second`, newWindow: true });
        await eventually(async () => (await layout(td)).windows.length === 2);
        await primary.openPage({ url: `http://127.0.0.1:${td.port}/dashboard#screen=w-empty`, newWindow: true });
        await eventually(async () => (await layout(td)).windows.length === 3);
        const [a, b, c] = (await layout(td)).windows;
        expect((await change(td, { op: 'add', window: b!.id, session: second })).status).toBe(200);
        expect((await change(td, { op: 'reorder', window: a!.id, session: third, before: first })).status).toBe(200);
        expect((await change(td, { op: 'designate', window: b!.id })).status).toBe(200);
        await eventually(async () => JSON.stringify(await primary.evaluate(paneIds)) === JSON.stringify([third, first]));
        await td.daemon.stop({ restart: true, reopenDashboards: true });
        return [a!.id, b!.id, c!.id];
      },
    });
    const savedIds = capture.probe as string[];
    urls.length = 0;
    td = await startTestDaemon(options);
    await eventually(() => urls.length === 1);
    let phase = 'first restored window';
    const restored = await captureDashboard({ browser, viewerUrl: urls[0]!, width: 1280, height: 720,
      drive: true, timeoutMs: 180_000, probeOnly: true,
      probe: `document.getElementById('connection')?.textContent === 'Connected' && !document.getElementById('designated-window').disabled && document.querySelectorAll('#panes .pane').length === 0`,
      failureFacts: () => ({ phase, launches: urls.length }),
      interact: async primary => {
        phase = 'second restored window';
        await eventually(() => urls.length === 2);
        const secondPage = await primary.openPage({ url: urls[1]!, newWindow: true });
        phase = 'third restored popup';
        await eventually(() => urls.length === 3);
        // This target is opened by a document, so Chromium permits script-close.
        const popup = await primary.send('Runtime.evaluate', { expression: `!!window.open(${JSON.stringify(urls[2])}, 'restored-empty', 'popup')`,
          userGesture: true, returnByValue: true }) as { result: { value?: unknown } };
        expect(popup.result.value).toBe(true);
        await eventually(async () => (await layout(td)).windows.every(window => window.state === 'open'));
        const empty = await layout(td);
        expect(empty.windows.map(window => window.id)).toEqual(savedIds);
        expect(empty.windows.every(window => window.sessions.length === 0)).toBe(true);
        expect(empty.newSessionsWindow).toBe(savedIds[1]);
        phase = 'relaunch order';
        const r1 = await start(td, 'first');
        const r2 = await start(td, 'second');
        const r3 = await start(td, 'third');
        expect((await layout(td)).windows.map(window => window.sessions)).toEqual([[r3, r1], [r2], []]);
        await eventually(async () => JSON.stringify(await primary.evaluate(paneIds)) === JSON.stringify([r3, r1]));
        await eventually(async () => {
          const result = await primary.send('Runtime.evaluate', { expression: paneIds, returnByValue: true }, secondPage.sessionId) as { result: { value: unknown } };
          return JSON.stringify(result.result.value) === JSON.stringify([r2]);
        });
        phase = 'script-close restored popup';
        const close = await change(td, { op: 'close', window: savedIds[2] });
        expect(close.status).toBe(202);
        await eventually(async () => (await api(td.port, td.token, `/dashboard/layout?operation=${String(close.body['operationId'])}`)).body['outcome'] === 'applied');
        return (await layout(td)).windows.map(window => window.sessions);
      },
    });
    expect(restored.probe).toEqual([[expect.stringMatching(/^s\d+$/), expect.stringMatching(/^s\d+$/)], [expect.stringMatching(/^s\d+$/)]]);
  } finally { await td.stop(); }
}, 420_000);
