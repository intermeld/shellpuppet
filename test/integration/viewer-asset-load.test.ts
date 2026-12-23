import { afterAll, beforeAll, expect, it } from 'vitest';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { failAssetRequests } from './assetRequests.js';
import { captureViewer } from './browserCapture.js';
import { api, eventually, startTestDaemon, type TestDaemon } from './helpers.js';

let browser: string | null;
let td: TestDaemon;
let route: string;
const grants: boolean[] = [];
let streams = 0;

// Each browser gets a fresh link to the same live session with an unfinished line.
beforeAll(async () => {
  browser = await findBrowser();
  if (!browser) return;
  td = await startTestDaemon();
  const started = await api(td.port, td.token, '/sessions', { body: {
    command: process.execPath, shell: false, openViewer: false, cols: 83, rows: 25,
    args: ['-e', "process.stdin.setRawMode(true); process.stdin.pipe(process.stdout); console.log('READY')"],
  } });
  expect(started.status).toBe(200);
  route = `/sessions/${String(started.body['id'])}`;
  expect((await api(td.port, td.token, `${route}/wait?text=READY&timeout=20000`)).body['matched']).toBe(true);
  expect((await api(td.port, td.token, `${route}/input`, { body: { data: 'unfinished' } })).status).toBe(200);

  // Record only whether each navigation presented the one-use grant.
  td.daemon['server'].on('request', req => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    if (url.pathname === '/view') grants.push(url.searchParams.has('vt'));
  });
  td.daemon['server'].on('upgrade', () => { streams++; });
}, 60_000);
afterAll(async () => { await td?.stop(); }, 120_000);

async function viewer(asset: string, failures: number) {
  grants.length = 0;
  streams = 0;
  const minted = await api(td.port, td.token, `${route}/viewer`, { body: {} });
  expect(minted.status).toBe(200);
  return {
    options: { browser: browser!, viewerUrl: String(minted.body['viewerUrl']) + '&drive=0',
      width: 900, height: 600, drive: true, captureNetwork: true, probeOnly: true, timeoutMs: 60_000 },
    requests: failAssetRequests(td, asset, failures),
    snapshot: async () => (await api(td.port, td.token, `${route}/snapshot`)).body,
  };
}

const connected = `document.querySelector('#dot:not(.off)') &&
  document.querySelector('#term .xterm-rows')?.textContent.includes('unfinished')`;
const navigation = "performance.getEntriesByType('navigation')[0]?.type";

for (const asset of ['/vendor/xterm.js', '/vendor/addon-fit.js', '/viewer/pane.js', '/viewer/viewer.js',
  '/vendor/xterm.css', '/viewer/viewer.css']) {
  it(`opens the same session after ${asset} fails once`, async context => {
    if (!browser) { context.skip(); return; }
    const page = await viewer(asset, 1);
    const result = await captureViewer({ ...page.options, probe: connected,
      interact: ({ evaluate }) => evaluate(`({ navigation: ${navigation},
        passive: new URLSearchParams(location.search).get('drive'),
        retryCleared: sessionStorage.length === 0 })`),
    });
    expect(page.requests()).toBe(2);
    expect(grants).toEqual([true, false]);
    expect(streams).toBe(1);
    expect(result.probe).toEqual({ navigation: 'reload', passive: '0', retryCleared: true });
    const snapshot = await page.snapshot();
    expect(snapshot).toMatchObject({ cols: 83, rows: 25 });
    expect(snapshot['screen']).toContain('unfinished');
  }, 120_000);
}

it('opens the viewer without reloading when all files load', async context => {
  if (!browser) { context.skip(); return; }
  const page = await viewer('/viewer/viewer.js', 0);
  const result = await captureViewer({ ...page.options, probe: connected,
    interact: ({ evaluate }) => evaluate(navigation),
  });
  expect(result.probe).toBe('navigate');
  expect(page.requests()).toBe(1);
  expect(grants).toEqual([true]);
  expect(streams).toBe(1);
}, 120_000);

it('keeps capture and redaction enabled across a reload', async context => {
  if (!browser) { context.skip(); return; }
  const page = await viewer('/vendor/xterm.js', 1);
  const result = await captureViewer({ ...page.options, drive: false, hiddenRows: [0],
    probe: "document.body?.classList.contains('capture') && typeof window.__shellpuppetCoverRows === 'function'",
  });
  expect(result.probe).toBe(true);
  expect(grants).toEqual([true, false]);
  expect(streams).toBe(1);
}, 120_000);

it('offers a manual reload straight away when the browser blocks session storage', async context => {
  if (!browser) { context.skip(); return; }
  const page = await viewer('/vendor/xterm.js', 1);
  const result = await captureViewer({ ...page.options,
    beforeNavigateScript: "Object.defineProperty(window, 'sessionStorage', { get() { throw new Error('blocked'); } })",
    probe: "document.querySelector('#banner:not([hidden]) button')?.innerText",
  });
  expect(result.probe).toBe('Reload viewer');
  expect(page.requests()).toBe(1);
  expect(grants).toEqual([true]);
  expect(streams).toBe(0);
}, 120_000);

it('stops after one reload if the viewer script fails twice and lets the person try again', async context => {
  if (!browser) { context.skip(); return; }
  const page = await viewer('/viewer/viewer.js', 2);
  const result = await captureViewer({ ...page.options,
    probe: "document.readyState === 'complete' && !!document.querySelector('#banner:not([hidden]) button')",
    interact: async ({ evaluate, onEvent }) => {
      const failure = await evaluate(`({ navigation: ${navigation}, message: document.getElementById('banner').innerText,
        grant: new URLSearchParams(location.search).has('vt') })`);
      const attempts = page.requests();
      const streamsBeforeRetry = streams;
      let loaded = false;
      const unsubscribe = onEvent('Page.loadEventFired', () => { loaded = true; });
      await evaluate("document.querySelector('#banner button').click()");
      await eventually(async () => loaded && await evaluate(connected) === true, 15_000, 50, 'viewer after manual reload');
      unsubscribe();
      return { failure, attempts, streamsBeforeRetry };
    },
  });
  expect(result.probe).toMatchObject({ attempts: 2, streamsBeforeRetry: 0,
    failure: { navigation: 'reload', grant: false } });
  expect((result.probe as { failure: { message: string } }).failure.message).toMatch(/could not load.*Reload viewer/s);
  expect(page.requests()).toBe(3);
  expect(grants).toEqual([true, false, false]);
  expect(streams).toBe(1);
}, 120_000);
