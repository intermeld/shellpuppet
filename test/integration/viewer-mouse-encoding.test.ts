import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { sessionFixture } from '../core/sessionFixture.js';
import { captureViewer, type TestCaptureOptions } from './browserCapture.js';
import { captureDashboard } from './dashboardCapture.js';
import { api, connectWs, eventually, startTestDaemon } from './helpers.js';

const browser = await findBrowser();

// CDP keeps the latest pane stream's delivery facts even if the page stops
// answering evaluations. Discard the frame bytes after checking fixture markers.
function observeMouseStream(sessionId: string) {
  let streamId: string | undefined;
  let attempts = 0;
  let upgradeStatus: number | null = null;
  let closed = false;
  let binaryFrames = 0;
  const markers = new Set<string>();
  const beforeNavigate: NonNullable<TestCaptureOptions['beforeNavigate']> = ({ onEvent }) => {
    onEvent('Network.webSocketCreated', ({ requestId, url }) => {
      if (typeof requestId !== 'string' || typeof url !== 'string' ||
          new URL(url).pathname !== `/sessions/${sessionId}/stream`) return;
      streamId = requestId;
      attempts++;
      upgradeStatus = null;
      closed = false;
      binaryFrames = 0;
      markers.clear();
    });
    onEvent('Network.webSocketHandshakeResponseReceived', ({ requestId, response }) => {
      const status = (response as { status?: number })?.status;
      if (requestId === streamId && typeof status === 'number') upgradeStatus = status;
    });
    onEvent('Network.webSocketClosed', ({ requestId }) => {
      if (requestId === streamId) closed = true;
    });
    onEvent('Network.webSocketFrameReceived', ({ requestId, response }) => {
      if (requestId !== streamId) return;
      const { opcode, payloadData } = response as { opcode: number; payloadData: string };
      if (opcode !== 2) return;
      binaryFrames++;
      const bytes = Buffer.from(payloadData, 'base64');
      for (const marker of ['READY', 'REJOINED', 'DEFAULT']) {
        if (bytes.includes(marker)) markers.add(marker);
      }
    });
    return Promise.resolve(); // captureNetwork has already enabled Network events.
  };
  return {
    beforeNavigate,
    facts: (marker: string) => ({ attempts, upgradeStatus, closed, binaryFrames, markerInFrame: markers.has(marker) }),
  };
}

it.skipIf(!browser)('delivers mouse movement in the session encoding on attach, reconnect and reset', async () => {
  let dashboardUrl = '';
  const td = await startTestDaemon({ launcher: url => {
    dashboardUrl = url;
    return Promise.resolve({ launched: true, mode: 'isolated-app', browser: 'mock' });
  } });
  try {
    const input = path.join(td.home, 'mouse-input');
    fs.writeFileSync(input, '');
    const program = [
      'process.stdin.setRawMode(true);',
      'process.stdin.on("data", bytes => {',
      'if (bytes.toString() === "r") process.stdout.write("REJOINED\\r\\n");',
      'else if (bytes.toString() === "d") process.stdout.write("\\x1b[?1006lDEFAULT\\r\\n");',
      'else require("node:fs").appendFileSync(process.argv[1], bytes); });',
      'process.stdout.write("\\x1b[?1003h\\x1b[?1006hREADY\\r\\n");',
    ].join(' ');
    const started = await api(td.port, td.token, '/sessions', { body: {
      command: process.execPath, args: ['-e', program, input], shell: false, openViewer: false,
      cols: 80, rows: 24, hold: true,
    } });
    expect(started.status).toBe(200);
    const id = String(started.body['id']);
    const observer = await connectWs(td.port, id, td.token, {}, { drive: false });
    try {
      await observer.waitForData('READY');
      const grant = async () => {
        const response = await api(td.port, td.token, `/sessions/${id}/viewer`, { body: {} });
        expect(response.status).toBe(200);
        return String(response.body['viewerUrl']);
      };
      const markerVisible = (marker: string) =>
        `document.querySelector('.xterm-rows')?.textContent.includes(${JSON.stringify(marker)}) === true`;
      const visible = (marker: string) => `document.fonts.status === 'loaded' && ${markerVisible(marker)}`;
      const move = async (viewerUrl: string, phase: 'attach' | 'reconnect' | 'reset', col: number) => {
        let marker = phase === 'reset' ? 'DEFAULT' : 'READY';
        const capture = phase === 'reconnect' ? captureDashboard : captureViewer;
        const stream = observeMouseStream(id);
        await capture({ browser: browser!, viewerUrl, drive: true, probeOnly: true,
          width: 1280, height: 800, setupTimeoutMs: 60_000, timeoutMs: 60_000, probe: visible(marker),
          captureNetwork: true, beforeNavigate: stream.beforeNavigate,
          failureFacts: () => ({ phase, marker, observerHasMarker: observer.received().includes(marker),
            daemonHasMarker: td.daemon['manager'].get(id)?.currentSnapshot().screen.includes(marker) ?? null,
            stream: stream.facts(marker) }),
          // The dashboard supplies its own timeout probe. These are the two
          // halves of the standalone viewer's readiness check.
          timeoutProbe: `({ readyState: document.readyState, fonts: document.fonts.status,
            documentVisibility: document.visibilityState, terminalScript: typeof window.Terminal,
            paneScript: typeof window.ShellPuppetPane, rowCount: document.querySelectorAll('.xterm-rows > div').length,
            markerVisible: ${markerVisible(marker)} })`,
          interact: async ({ evaluate, send }) => {
            if (phase === 'reconnect') {
              // The marker reaches the reopened stream in its snapshot or as later live output.
              await evaluate(`new Promise(resolve => {
                const stream = window.__dashboardDiagnostics.streams.find(s => s.url.includes('/stream'));
                stream.socket.addEventListener('close', () => resolve(true), { once: true });
                stream.socket.close();
              })`);
              marker = 'REJOINED';
              observer.ws.send('r');
              await observer.waitForData(marker);
              await eventually(async () => await evaluate(visible(marker)) === true);
            }
            // The held 80 x 24 grid puts this point in the centre of row 5.
            const point = await evaluate(`(() => {
              const r = document.querySelector('.xterm-screen').getBoundingClientRect();
              return { x: r.left + ${col - 0.5} * r.width / 80, y: r.top + 4.5 * r.height / 24 };
            })()`) as { x: number; y: number };
            await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
            return true;
          },
        });
        const sgr = `\x1b[<35;${col};5M`;
        const legacy = '\x1b[M' + String.fromCharCode(35 + 32, col + 32, 5 + 32);
        const received = () => fs.readFileSync(input, 'latin1');
        await eventually(() => received().includes(sgr) || received().includes(legacy),
          10_000, 50, `mouse movement at the PTY after ${phase}`, () => Buffer.from(received(), 'latin1').toString('hex'));
        return received().includes(sgr) ? sgr : legacy;
      };
      const attached = await move(await grant(), 'attach', 10);
      expect((await api(td.port, td.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
      const reconnected = await move(dashboardUrl, 'reconnect', 11);
      observer.ws.send('d');
      await observer.waitForData('DEFAULT');
      const reset = await move(await grant(), 'reset', 12);

      expect({ attached, reconnected, reset }).toEqual({
        attached: '\x1b[<35;10;5M', reconnected: '\x1b[<35;11;5M', reset: '\x1b[MC,%',
      });
    } finally { observer.close(); }
  } finally { await td.stop(); }
}, 240_000);

it.skipIf(!browser)('replays cell and pixel mode changes with the same mouse reports as live xterm', async () => {
  const track = '\x1b[?1003h';
  const cell = '\x1b[?1006h';
  const pixel = '\x1b[?1016h';
  const wipe = '\x1bc\x1b[3J';
  const changes = {
    'pixel alone': pixel,
    'pixel after cell': cell + pixel,
    'cell after pixel': pixel + cell,
    'cell reasserted': '\x1b[?1006;1016;1006h',
    'both set together': '\x1b[?1006;1016h',
    'pixel reset after cell': cell + '\x1b[?1016l',
    'cell reset after pixel': pixel + '\x1b[?1006l',
    'full reset after pixel': pixel + '\x1bc' + track,
  };
  const f = sessionFixture('mouse-reports');
  try {
    type MouseStreams = { name: string; live: string; viewer: string; frozen: string };
    const streams: MouseStreams[] = [];
    for (const [name, change] of Object.entries(changes)) {
      const live = track + change;
      f.data(wipe + live);
      streams.push({ name, live, viewer: wipe + await f.session.viewerState(),
        frozen: wipe + (await f.session.captureViewerScreen(0, 0)).state });
    }
    const result = await captureViewer({ browser: browser!,
      viewerUrl: new URL('../fixtures/mouse-encoding.html', import.meta.url).href,
      replayableFile: true,
      width: 1000, height: 700, drive: true, probeOnly: true, probe: 'typeof mouseReport === "function"',
      interact: ({ evaluate }) => evaluate(`(async () => {
        const reports = [];
        for (const { name, live, viewer, frozen } of ${JSON.stringify(streams)}) {
          reports.push({ name, live: await mouseReport(live),
            viewer: await mouseReport(viewer), frozen: await mouseReport(frozen) });
        }
        return reports;
      })()`),
    });
    const reports = result.probe as MouseStreams[];
    expect(reports).toHaveLength(streams.length);
    expect(reports[0]?.live).toBe('\x1b[<35;93;72M');
    for (const { name, live, viewer, frozen } of reports) {
      expect(live, name).toBeTruthy();
      expect.soft({ viewer, frozen }, name).toEqual({ viewer: live, frozen: live });
    }
  } finally { f.exit(); await f.session.kill(); }
}, 90_000);
