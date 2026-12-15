/** Dashboard page behaviour in the same Chromium harness as the viewer. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { captureDashboard, dashboardTimeoutProbe } from './dashboardCapture.js';
import { createAuditor } from '../../src/daemon/audit.js';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { api, eventually, makeTempHome, repoRoot, startTestDaemon } from './helpers.js';
import type { TestDaemon } from './helpers.js';

let daemon: TestDaemon;
let browser: string | null;
const opened: string[] = [];
const ids: string[] = [];

const instrument = `(() => {
  localStorage.setItem('shellpuppet.dashboard', JSON.stringify({ autoFit: false }));
  window.__dashSockets = [];
  window.__dashResizes = [];
  const Native = window.WebSocket;
  window.WebSocket = new Proxy(Native, {
    construct(Target, args) {
      const socket = new Target(...args);
      const entry = { socket, url: String(args[0]), protocol: args[1], binaryFrames: [] };
      socket.addEventListener('message', (event) => {
        if (event.data instanceof ArrayBuffer) entry.binaryFrames.push(new TextDecoder().decode(event.data));
      });
      window.__dashSockets.push(entry);
      return socket;
    }
  });
  const send = Native.prototype.send;
  Native.prototype.send = function(data) {
    if (typeof data === 'string' && data.includes('"type":"resize"'))
      window.__dashResizes.push(JSON.parse(data));
    return send.call(this, data);
  };
})()`;

async function startSession(label: string): Promise<string> {
  const program = label.includes('second')
    ? "process.stdout.write(Array.from({length:2200},(_,i)=>'line-'+i+'\\r\\n').join('')); setInterval(() => {}, 1000)"
    : 'setInterval(() => {}, 1000)';
  const response = await api(daemon.port, daemon.token, '/sessions', {
    body: { command: process.execPath, args: ['-e', program],
      shell: false, openViewer: false, label, cols: 100, rows: 30 },
  });
  expect(response.status).toBe(200);
  const id = String(response.body['id']);
  ids.push(id);
  return id;
}

async function dashboardUrl(): Promise<string> {
  expect((await fetch(`http://127.0.0.1:${String(daemon.port)}/viewer/dashboard.js`, {
    headers: { authorization: `Bearer ${daemon.token}` },
  })).status).toBe(200);
  const before = opened.length;
  const response = await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} });
  expect(response.status).toBe(200);
  expect(opened.length).toBe(before + 1);
  return opened.at(-1)!;
}

beforeAll(async () => {
  browser = await findBrowser();
  const home = makeTempHome('dashboard-page-');
  daemon = await startTestDaemon({
    home, audit: createAuditor(home),
    exitedGraceMs: 120,
    idleCheckIntervalMs: 40,
    launcher: (url) => {
      opened.push(url);
      return Promise.resolve({ launched: true, mode: 'isolated-app' as const, browser: 'mock' });
    },
  });
}, 60_000);

afterAll(async () => { await daemon.stop(); }, 120_000);

describe('passive dashboard page', () => {
  it('clears a redeemed grant from the address and guides an unauthorised visit', async (context) => {
    if (!browser) { context.skip(); return; }
    const observed: { url: string; referer: string | undefined }[] = [];
    const server = (daemon.daemon as unknown as { server: http.Server }).server;
    const observe = (request: http.IncomingMessage): void => {
      observed.push({ url: request.url ?? '', referer: request.headers.referer });
    };
    server.on('request', observe);
    try {
    const granted = await captureDashboard({ browser, viewerUrl: await dashboardUrl(), width: 800, height: 600,
      drive: true, timeoutMs: 60_000, beforeNavigateScript: 'window.__firstAddress = location.href;',
      probe: `(() => document.getElementById('connection')?.textContent === 'Connected' &&
        JSON.stringify({ path: location.pathname, search: location.search, hash: location.hash,
          first: new URL(window.__firstAddress).pathname + new URL(window.__firstAddress).search }))()`,
    });
    expect(JSON.parse(String(granted.probe))).toEqual({ path: '/dashboard', search: '', hash: '', first: '/dashboard' });
    expect(observed.some((request) => request.url.includes('/dashboard?dt='))).toBe(true);
    expect(observed.filter((request) => !request.url.startsWith('/dashboard?dt='))
      .every((request) => !request.url.includes('dt=') && !request.referer?.includes('dt='))).toBe(true);
    for (const hash of ['#pop=example', '#screen=second&rank=1001']) {
      const shot = await captureDashboard({ browser, viewerUrl: `${await dashboardUrl()}${hash}`, width: 800, height: 600,
        drive: true, timeoutMs: 60_000, beforeNavigateScript: 'window.__firstAddress = location.href;',
        probe: `(() => document.getElementById('connection')?.textContent === 'Connected' &&
          JSON.stringify({ first: new URL(window.__firstAddress).pathname + new URL(window.__firstAddress).search,
            hash: location.hash }))()`,
      });
      expect(JSON.parse(String(shot.probe))).toEqual({ first: '/dashboard', hash });
    }
    const anonymous = await captureDashboard({ browser, viewerUrl: `http://127.0.0.1:${String(daemon.port)}/dashboard`, width: 800, height: 600,
      drive: true, timeoutMs: 60_000,
      probe: `(() => document.getElementById('error-message')?.textContent?.includes('Start ShellPuppet from its shortcut or with shellpuppet desktop') || null)()`,
    });
    expect(anonymous.probe).toBe(true);
    } finally { server.off('request', observe); }
  }, 240_000);

  it('gives a lone focused pane the full width and restores the strip for a second pane', async (context) => {
    if (!browser) { context.skip(); return; }
    const shot = await captureDashboard({ browser, viewerUrl: await dashboardUrl(), width: 900, height: 720,
      drive: true, timeoutMs: 120_000,
      probe: `(() => {
        const feed = window.__dashboardDiagnostics?.streams?.find(s => s.url.endsWith('/dashboard/events'))?.socket;
        if (!feed || document.getElementById('designated-window')?.disabled !== false) return null;
        document.getElementById('focus').click();
        const first = { id: 'one', label: 'one', cols: 100, rows: 30 };
        window.__dashboardDiagnostics.snapshot(feed, [first]);
        const root = document.getElementById('panes');
        const main = document.getElementById('main-pane');
        const strip = document.getElementById('strip');
        const lone = { paneWidth: main.querySelector('.pane').getBoundingClientRect().width,
          rootWidth: root.clientWidth - 12, stripWidth: strip.getBoundingClientRect().width,
          belowFloor: main.querySelector('.pane').classList.contains('below-floor') };
        window.__dashboardDiagnostics.snapshot(feed, [first,
          { id: 'two', label: 'two', cols: 100, rows: 30 }]);
        return JSON.stringify({ lone, pair: { stripWidth: strip.getBoundingClientRect().width,
          stripCount: strip.querySelectorAll('.pane').length,
          mainWidth: main.querySelector('.pane').getBoundingClientRect().width,
          uniqueIds: [...new Set([...root.querySelectorAll('.pane')].map(p => p.dataset.session))].length } });
      })()`,
    });
    const result = JSON.parse(String(shot.probe)) as {
      lone: { paneWidth: number; rootWidth: number; stripWidth: number; belowFloor: boolean };
      pair: { stripWidth: number; stripCount: number; mainWidth: number; uniqueIds: number };
    };
    expect(result.lone.paneWidth).toBeCloseTo(result.lone.rootWidth, 0);
    expect(result.lone.stripWidth).toBe(0);
    expect(result.lone.belowFloor).toBe(false);
    expect(result.pair.stripWidth).toBeCloseTo(300, 0);
    expect(result.pair.stripCount).toBe(1);
    expect(result.pair.mainWidth).toBeLessThan(result.lone.paneWidth);
    expect(result.pair.uniqueIds).toBe(2);
  }, 180_000);

  it('preserves the waiting count text node when a launch opens in Focus', async (context) => {
    if (!browser) { context.skip(); return; }
    const shot = await captureDashboard({ browser, viewerUrl: await dashboardUrl(), width: 1920, height: 1080,
      drive: true, probeOnly: true, timeoutMs: 60_000,
      beforeNavigateScript: `const nativeFetch = window.fetch;
        window.fetch = (url, options) => {
          if (url === '/dashboard/profiles') return Promise.resolve(Response.json({ profiles: [{ name: 'shell' }] }));
          if (url === '/v1/supervised/dashboard/launch') return Promise.resolve(Response.json({ id: 'two', open: 'focus' }));
          return nativeFetch(url, options);
        };`,
      probe: `document.getElementById('profile')?.value === 'shell' && document.getElementById('start')?.disabled === false`,
      interact: async ({ evaluate }) => evaluate(`(async () => {
        const feed = window.__dashboardDiagnostics.streams.find(s => s.url.endsWith('/dashboard/events')).socket;
        window.__dashboardDiagnostics.snapshot(feed, [
          { id: 'one', label: 'Waiting pane', waitingOnPrompt: { waitingMs: 20000 } },
          { id: 'two', label: 'Focus target' },
        ]);
        const attention = document.getElementById('attention-count');
        const node = attention.firstChild;
        const title = document.title;
        // Read as soon as Focus arranges the panes, before any later feed or stream updates.
        await new Promise(resolve => {
          const observer = new MutationObserver(() => {
            if (document.querySelector('#main-pane .pane.selected')?.dataset.session === 'two') {
              observer.disconnect();
              resolve();
            }
          });
          observer.observe(document.getElementById('panes'), { childList: true });
          document.getElementById('start').click();
        });
        return { before: node?.textContent, after: attention.textContent, sameNode: attention.firstChild === node,
          beforeTitle: title, afterTitle: document.title };
      })()`),
    });
    const title = '1 waiting · Waiting pane · ShellPuppet';
    expect(shot.probe).toEqual({ before: '1 waiting', after: '1 waiting', sameNode: true, beforeTitle: title, afterTitle: title });
  }, 90_000);

  it('uses a hint colour with at least 4.5 to 1 contrast', () => {
    const css = fs.readFileSync(path.join(repoRoot, 'src', 'viewer', 'dashboard.css'), 'utf8');
    const hint = /\.hint\s*\{[^}]*color:\s*(#[0-9a-f]{6})/i.exec(css)?.[1];
    const background = /header\s*\{[^}]*background:\s*(#[0-9a-f]{6})/i.exec(css)?.[1];
    expect(hint).toBe('#8b97a6');
    expect(background).toBe('#141922');
    const luminance = (hex: string): number => {
      const channels = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255)
        .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
    };
    expect((luminance(hint!) + 0.05) / (luminance(background!) + 0.05)).toBeGreaterThanOrEqual(4.5);
  });

  it('redeems a grant, shows two live sessions, adds a third and removes it when reaped', async (context) => {
    if (!browser) { context.skip(); return; }
    const first = await startSession('first');
    const second = await startSession('second');
    const url = await dashboardUrl();
    const capture = captureDashboard({ browser, viewerUrl: url, width: 1920, height: 1080,
      drive: true, timeoutMs: 120_000, beforeNavigateScript: instrument,
      probe: `(() => {
        const seen = window.__dashboardDiagnostics?.paneCounts;
        if (seen?.join(',') !== '2,3,2') return null;
        return JSON.stringify({ seen, ids: [...document.querySelectorAll('.pane')].map(p => p.dataset.session),
          sockets: window.__dashSockets.map(s => ({ url: s.url, protocol: s.protocol })),
          labels: [...document.querySelectorAll('.pane-label')].map(e => e.textContent),
          resizes: window.__dashResizes });
      })()`,
    });
    await eventually(() => daemon.daemon.connectedSockets >= 3, 90_000);
    const third = await startSession('third');
    await eventually(() => daemon.daemon.connectedSockets >= 4, 90_000);
    await api(daemon.port, daemon.token, `/sessions/${third}`, { method: 'DELETE' });
    const result = JSON.parse(String((await capture).probe)) as {
      seen: number[]; ids: string[]; labels: string[];
      sockets: { url: string; protocol: string[] }[]; resizes: unknown[];
    };
    expect(result.seen).toEqual([2, 3, 2]);
    expect(result.ids).toEqual([first, second]);
    expect(result.labels).toEqual(['first', 'second']);
    expect(result.sockets.some((s) => s.url.endsWith('/dashboard/events') &&
      s.protocol?.[0]?.startsWith('sp-csrf.'))).toBe(true);
    expect(result.sockets.filter((s) => s.url.includes('/stream')).length).toBeGreaterThanOrEqual(3);
    expect(result.resizes).toEqual([]);
  }, 180_000);

  it('bounds arrangement when layout fires resize and scroll during visibility', async (context) => {
    if (!browser) { context.skip(); return; }
    const loopIds = ids.length < 2
      ? [await startSession('loop-first'), await startSession('loop-second')]
      : [];
    let third: string | null = null;
    try {
      const url = await dashboardUrl();
      const capture = captureDashboard({ browser, viewerUrl: url, width: 1920, height: 1080,
      drive: true, timeoutMs: 120_000,
      beforeNavigateScript: `(() => {
        window.__dashboardTrace = { arrangements: 0, visibility: 0, arrangeDepth: 0,
          visibilityDepth: 0, maxArrangeDepth: 0, maxVisibilityDepth: 0, events: 0 };
        const rect = Element.prototype.getBoundingClientRect;
        Element.prototype.getBoundingClientRect = function() {
          if (this.classList?.contains('pane') && window.__dashboardTrace.events < 12) {
            window.__dashboardTrace.events++;
            window.dispatchEvent(new Event('resize'));
            document.getElementById('strip')?.dispatchEvent(new Event('scroll'));
          }
          return rect.call(this);
        };
      })()`,
      probe: `(() => {
        const seen = window.__dashboardDiagnostics?.paneCounts;
        if (seen?.join(',') !== '2,3,2') return null;
        return JSON.stringify({ ...window.__dashboardTrace, seen });
      })()`,
      });
      await eventually(() => daemon.daemon.connectedSockets >= 3, 90_000);
      third = await startSession('loop-third');
      await eventually(() => daemon.daemon.connectedSockets >= 4, 90_000);
      await api(daemon.port, daemon.token, `/sessions/${third}`, { method: 'DELETE' });
      const shot = await capture;
      const trace = JSON.parse(String(shot.probe)) as { arrangements: number; visibility: number;
        maxArrangeDepth: number; maxVisibilityDepth: number; events: number; seen: number[] };
      expect(trace.seen).toEqual([2, 3, 2]);
      expect(trace.events).toBeGreaterThanOrEqual(1);
      expect(trace.maxArrangeDepth).toBe(1);
      expect(trace.maxVisibilityDepth).toBe(1);
      expect(trace.arrangements).toBeLessThanOrEqual(12);
      expect(trace.visibility).toBeLessThanOrEqual(10);
    } finally {
      const cleanupIds = [...loopIds, ...(third === null ? [] : [third])];
      for (const id of cleanupIds) {
        await api(daemon.port, daemon.token, `/sessions/${id}`, { method: 'DELETE' });
      }
      await eventually(async () => {
        const list = await api(daemon.port, daemon.token, '/sessions');
        return cleanupIds.every((id) => !((list.body['sessions'] as { id: string }[]) ?? []).some((item) => item.id === id));
      }, 10_000);
    }
  }, 180_000);

  it('keeps pane nodes and streams attached through a slow window resize', async (context) => {
    if (!browser) { context.skip(); return; }
    if (ids.length < 2) { await startSession('resize first'); await startSession('resize second'); }
    const url = await dashboardUrl();
    const shot = await captureDashboard({ browser, viewerUrl: url, width: 1920, height: 1080,
      drive: true, timeoutMs: 60_000, beforeNavigateScript: instrument,
      probe: `(() => {
        const state = (window.__slowResize ||= {});
        if (!state.observer) {
          const cards = [...document.querySelectorAll('#panes .pane')];
          if (cards.length < 2 || cards.some(card => !card.querySelector('.pane-size')?.textContent)) return null;
          state.cards = cards;
          state.root = document.getElementById('panes');
          state.streamsBefore = window.__dashSockets.length;
          state.removals = 0;
          state.step = 0;
          state.width = state.root.clientWidth;
          state.originalWidth = Object.getOwnPropertyDescriptor(state.root, 'clientWidth');
          state.observer = new MutationObserver(records => {
            for (const record of records) state.removals += [...record.removedNodes].filter(node => node.classList?.contains('pane')).length;
          });
          state.observer.observe(state.root, { childList: true, subtree: true });
          Object.defineProperty(state.root, 'clientWidth', { configurable: true, get: () => state.width });
        }
        if (state.step < 20) {
          state.width -= 5;
          state.step++;
          window.dispatchEvent(new Event('resize'));
          return null;
        }
        for (const record of state.observer.takeRecords()) {
          state.removals += [...record.removedNodes].filter(node => node.classList?.contains('pane')).length;
        }
        if (state.originalWidth) Object.defineProperty(state.root, 'clientWidth', state.originalWidth);
        else delete state.root.clientWidth;
        state.observer.disconnect();
        return JSON.stringify({ removals: state.removals, streamsBefore: state.streamsBefore,
          streamsAfter: window.__dashSockets.length, sameCards: state.cards.every(card => card.isConnected),
          resizeEvents: state.step });
      })()`,
    });
    const result = JSON.parse(String(shot.probe)) as { removals: number; streamsBefore: number;
      streamsAfter: number; sameCards: boolean; resizeEvents: number };
    expect(result.resizeEvents).toBe(20);
    expect(result.removals).toBe(0);
    expect(result.streamsAfter).toBe(result.streamsBefore);
    expect(result.sameCards).toBe(true);
  }, 90_000);

  it('lays out one to five panes at 1920 by 1080, keeps order, attention and geometry passive', async (context) => {
    if (!browser) { context.skip(); return; }
    const url = await dashboardUrl();
    const shot = await captureDashboard({ browser, viewerUrl: url, width: 1920, height: 1080,
      drive: true, timeoutMs: 120_000, beforeNavigateScript: instrument,
      probe: `(() => {
        if (!window.__dashSockets || !window.__dashboardDiagnostics) return null;
        const feed = window.__dashSockets.find(s => s.url.endsWith('/dashboard/events'))?.socket;
        if (!feed || document.getElementById('designated-window')?.disabled !== false) return null;
        const ids = ['one','two','three','four','five'];
        const summaries = ids.map(id => ({ id, label: id, purpose: '<b>purpose</b>', cols: 100, rows: 30 }));
        const layouts = [];
        for (let n = 1; n <= 5; n++) {
          window.__dashboardDiagnostics.snapshot(feed, summaries.slice(0, n));
          const cards = [...document.querySelectorAll('.pane')];
          layouts.push({ mode: document.getElementById('panes').dataset.layout,
            ids: cards.map(c => c.dataset.session),
            boxes: cards.map(c => { const b = c.getBoundingClientRect(); return [b.x,b.y,b.width,b.height]; }),
            below: cards.map(c => c.classList.contains('below-floor')) });
        }
        const before = [...document.querySelectorAll('.pane')].map(c => {
          const b = c.getBoundingClientRect(); return [b.x,b.y,b.width,b.height]; });
        feed.onmessage({ data: JSON.stringify({ type: 'session-updated',
          session: { ...summaries[1], waitingOnPrompt: { question: '<img src=x>', options: [], waitingMs: 20000, alerted: true } } }) });
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'A', ctrlKey: true, shiftKey: true, bubbles: true }));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
        const jumped = document.querySelector('.pane.selected')?.dataset.session;
        document.querySelector('[data-session="one"]').click();
        document.getElementById('attention-count').click();
        const pillSelected = document.querySelector('.pane.selected')?.dataset.session;
        const after = [...document.querySelectorAll('.pane')].map(c => {
          const b = c.getBoundingClientRect(); return [b.x,b.y,b.width,b.height]; });
        const title = document.title;
        const text = document.querySelector('[data-session="two"] .pane-purpose').textContent;
        const plantedMarkup = document.querySelector('[data-session="two"] b') !== null;
        document.getElementById('grid').click();
        const gridOrder = [...document.querySelectorAll('.pane')].map(c => c.dataset.session);
        document.querySelector('[data-session="two"] button[aria-label="Pin"]').click();
        const pinnedGrid = [...document.querySelectorAll('.pane')].map(c => c.dataset.session);
        document.getElementById('focus').click();
        const mainAfterPin = document.querySelector('#main-pane .pane')?.dataset.session;
        document.querySelector('[data-session="three"] button[aria-label="Pin"]').click();
        const mainAfterTwoPins = document.querySelector('#main-pane .pane')?.dataset.session;
        const stripBeforeReorder = [...document.querySelectorAll('#strip .pane')].map(c => c.dataset.session);
        document.querySelector('[data-session="four"] button[aria-label="Move left"]').click();
        const reordered = [...document.querySelectorAll('#strip .pane')].map(c => c.dataset.session);
        document.getElementById('shortcut').click();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Z', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        const oldKey = new KeyboardEvent('keydown', { key: 'A', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
        const newKey = new KeyboardEvent('keydown', { key: 'Z', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
        document.dispatchEvent(oldKey); document.dispatchEvent(newKey);
        const shortcut = document.getElementById('shortcut-help').textContent;
        const preference = JSON.parse(localStorage.getItem('shellpuppet.dashboard'));
        return JSON.stringify({ layouts, before, after, jumped, pillSelected, title, text,
          plantedMarkup, gridOrder, pinnedGrid, mainAfterPin, mainAfterTwoPins,
          stripBeforeReorder, reordered, shortcut, oldConsumed: oldKey.defaultPrevented,
          newConsumed: newKey.defaultPrevented, preference, resizes: window.__dashResizes });
      })()`,
    });
    const result = JSON.parse(String(shot.probe)) as {
      layouts: { mode: string; ids: string[]; boxes: number[][]; below: boolean[] }[];
      before: number[][]; after: number[][]; jumped: string; pillSelected: string;
      title: string; text: string; plantedMarkup: boolean; gridOrder: string[];
      pinnedGrid: string[]; mainAfterPin: string; mainAfterTwoPins: string;
      stripBeforeReorder: string[]; reordered: string[];
      shortcut: string; oldConsumed: boolean; newConsumed: boolean;
      preference: { mode: string; order: string[]; pins: string[]; prefix: string; autoFit: boolean; fontSize: number | null }; resizes: unknown[];
    };
    expect(result.layouts.map((layout) => layout.mode)).toEqual(['grid','grid','grid','grid','focus']);
    for (const layout of result.layouts.slice(0, 4)) expect(layout.ids).toEqual(['one','two','three','four','five'].slice(0, layout.ids.length));
    expect(result.layouts[4]!.boxes[1]![2]).toBeCloseTo(300, 0);
    expect(result.layouts[2]!.boxes).toEqual(result.layouts[3]!.boxes.slice(0, 3));
    for (const layout of result.layouts.slice(0, 4)) expect(layout.below).not.toContain(true);
    expect(result.before).toEqual(result.after);
    expect(result.jumped).toBe('two');
    expect(result.pillSelected).toBe('two');
    expect(result.title).toContain('1 waiting');
    expect(result.title).not.toContain('[ANSWER ME]');
    expect(result.text).toBe('<b>purpose</b>');
    expect(result.plantedMarkup).toBe(false);
    expect(result.gridOrder).toEqual(result.pinnedGrid);
    expect(result.mainAfterPin).toBe('two');
    expect(result.mainAfterTwoPins).toBe('two');
    expect(result.stripBeforeReorder).toEqual(['one', 'three', 'four', 'five']);
    expect(result.reordered).toEqual(['one', 'four', 'three', 'five']);
    expect(result.shortcut).toBe('Ctrl+Shift+Z');
    expect(result.oldConsumed).toBe(false);
    expect(result.newConsumed).toBe(true);
    expect(result.preference).toEqual({ mode: 'focus', order: ['one', 'two', 'four', 'three', 'five'], pins: ['two', 'three'], prefix: 'z', autoFit: false, fontSize: null });
    expect(result.resizes).toEqual([]);
  }, 180_000);

  it('uses focus at 1200 by 720 and marks a forced small grid without resizing', async (context) => {
    if (!browser) { context.skip(); return; }
    const url = await dashboardUrl();
    const shot = await captureDashboard({ browser, viewerUrl: url, width: 1200, height: 720,
      drive: true, timeoutMs: 120_000, beforeNavigateScript: instrument,
      probe: `(async () => {
        const feed = window.__dashSockets?.find(s => s.url.endsWith('/dashboard/events'))?.socket;
        if (!feed || document.getElementById('designated-window')?.disabled !== false) return null;
        const sessions = ['one','two'].map(id => ({ id, label: id, cols: 100, rows: 30 }));
        window.__dashboardDiagnostics.snapshot(feed, sessions);
        const auto = document.getElementById('panes').dataset.layout;
        document.getElementById('grid').click();
        const forced = document.getElementById('panes').dataset.layout;
        await new Promise(resolve => requestAnimationFrame(resolve));
        const below = [...document.querySelectorAll('.pane')].map(c => c.classList.contains('below-floor'));
        document.getElementById('auto').click();
        return JSON.stringify({ auto, forced, below, resizes: window.__dashResizes });
      })()`,
    });
    const result = JSON.parse(String(shot.probe)) as { auto: string; forced: string; below: boolean[]; resizes: unknown[] };
    expect(result.auto).toBe('focus');
    expect(result.forced).toBe('grid');
    expect(result.below).toEqual([true, true]);
    expect(result.resizes).toEqual([]);
  }, 180_000);

  it('double-clicks only the title bar to enlarge and restore the real terminal', async (context) => {
    if (!browser) { context.skip(); return; }
    // Keep the restored Grid below the floor in both isolated and whole-file runs.
    while (ids.length < 2) await startSession('title bar neighbour');
    const id = await startSession('double click pane');
    const shot = await captureDashboard({ browser, viewerUrl: await dashboardUrl(), width: 1280, height: 720,
      drive: true, timeoutMs: 120_000, beforeNavigateScript: instrument,
      probe: `(() => {
        const state = (window.__doubleClickProbe ||= { phase: 0 });
        const feed = window.__dashSockets?.find(s => s.url.endsWith('/dashboard/events'))?.socket;
        if (!feed || document.getElementById('designated-window')?.disabled !== false) return null;
        if (state.phase === 0) {
          // Connected precedes the initial snapshot. Use the real session
          // list and an explicit Grid layout, including in a whole-file run.
          const snapshot = window.__dashboardDiagnostics.streams.find(s => s.socket === feed)?.snapshotIds;
          if (!snapshot?.includes(${JSON.stringify(id)})) return null;
          document.getElementById('grid').click();
          state.phase = 1;
        }
        const card = document.querySelector('[data-session=${JSON.stringify(id)}]');
        if (!card || (state.phase === 1 && !card.querySelector('.pane-size')?.textContent.includes('100×30'))) return null;
        const root = document.getElementById('panes');
        const head = card.querySelector('.pane-label');
        if (!root || !head || !card.querySelector('.pane-term')) return null;
        const doubleClick = (element) => element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        if (state.phase === 1) {
          doubleClick(card.querySelector('.pane-term'));
          state.terminalUntouched = root.dataset.layout === 'grid' && window.__dashResizes.length === 0;
          doubleClick(head);
          state.enlarged = root.dataset.layout === 'enlarged' &&
            card.querySelector('button[aria-label="Restore"]') !== null;
          if (!state.enlarged) return JSON.stringify({ error: 'title did not enlarge', ...state,
            diagnostics: ${dashboardTimeoutProbe} });
          state.phase = 2;
          return null;
        }
        const frames = window.__dashResizes;
        const size = card.querySelector('.pane-size')?.textContent || '';
        const acknowledged = frame => {
          const geometry = window.__dashboardDiagnostics.streams.filter(s =>
            s.url.includes('/sessions/${id}/stream') && s.socket.readyState === 1).at(-1)?.geometry.at(-1);
          return frame && geometry?.control === 'yours' && geometry.cols === frame.cols &&
            geometry.rows === frame.rows && size === frame.cols + '×' + frame.rows;
        };
        if (state.phase === 2) {
          if (!acknowledged(frames[0])) return null;
          state.enlargedSize = size;
          doubleClick(head);
          state.restored = root.dataset.layout === 'grid';
          if (!state.restored) return JSON.stringify({ error: 'second title click did not restore', ...state,
            diagnostics: ${dashboardTimeoutProbe} });
          state.phase = 3;
          return null;
        }
        if (state.phase === 3) {
          if (!acknowledged(frames[1])) return null;
          state.restoredSize = size;
          doubleClick(head);
          state.phase = 4;
          return null;
        }
        if (state.phase === 4) {
          if (!acknowledged(frames[2])) return null;
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
          state.escapeRestored = root.dataset.layout === 'grid';
          if (!state.escapeRestored) return JSON.stringify({ error: 'Escape did not restore', ...state,
            diagnostics: ${dashboardTimeoutProbe} });
          state.phase = 5;
          return null;
        }
        if (!acknowledged(frames[3])) return null;
        return JSON.stringify({ ...state, finalSize: size, frames, diagnostics: ${dashboardTimeoutProbe} });
      })()`,
    });
    await api(daemon.port, daemon.token, `/sessions/${id}`, { method: 'DELETE' });
    ids.splice(ids.indexOf(id), 1);
    const result = JSON.parse(String(shot.probe)) as {
      error?: string; terminalUntouched: boolean; enlarged: boolean; restored: boolean;
      escapeRestored: boolean; enlargedSize: string; restoredSize: string; finalSize: string;
      frames: { cols: number; rows: number; take: boolean }[];
    };
    expect(result.error, JSON.stringify(result)).toBeUndefined();
    expect(result.terminalUntouched, JSON.stringify(result)).toBe(true);
    expect(result.enlarged, JSON.stringify(result)).toBe(true);
    expect(result.restored, JSON.stringify(result)).toBe(true);
    expect(result.escapeRestored, JSON.stringify(result)).toBe(true);
    expect(result.frames, JSON.stringify(result)).toHaveLength(4);
    expect(result.frames.every((frame) => frame.take)).toBe(true);
    expect(result.frames[0]!.cols).toBeGreaterThan(100);
    expect(result.frames[1]).toMatchObject({ cols: 80, rows: 24 });
    expect(result.frames[3]).toMatchObject({ cols: 80, rows: 24 });
    expect(result.enlargedSize).toContain(`${result.frames[0]!.cols}×${result.frames[0]!.rows}`);
    expect(result.restoredSize).toBe('80×24');
    expect(result.finalSize).toBe('80×24');
  }, 180_000);

  it('delivers Escape to an enlarged focused terminal and restores from navigation', async (context) => {
    if (!browser) { context.skip(); return; }
    const started = await api(daemon.port, daemon.token, '/sessions', {
      body: { command: process.execPath, args: ['-e',
        "process.stdin.setRawMode?.(true); process.stdin.resume(); process.stdin.on('data', b => { if (b.includes(27)) process.stdout.write('ESC-RECEIVED\\r\\n'); }); process.stdout.write('ESC-READY\\r\\n'); setInterval(() => {}, 1000)"],
      shell: false, openViewer: false, label: 'Escape probe', cols: 100, rows: 30 },
    });
    expect(started.status).toBe(200);
    const id = String(started.body['id']);
    try {
      const ready = await api(daemon.port, daemon.token, `/sessions/${id}/wait?text=ESC-READY&timeout=10000`);
      expect(ready.body['matched']).toBe(true);
      const shot = await captureDashboard({ browser, viewerUrl: await dashboardUrl(), width: 1280, height: 720,
        drive: true, timeoutMs: 90_000,
        probe: `(() => document.getElementById('connection')?.textContent === 'Connected' &&
          document.querySelector('[data-session=${JSON.stringify(id)}] .xterm-rows')?.textContent.includes('ESC-READY') &&
          document.querySelector('[data-session=${JSON.stringify(id)}] textarea') ? true : null)()`,
        interact: async (page) => {
          await page.evaluate(`(() => {
            const card = document.querySelector('[data-session=${JSON.stringify(id)}]');
            card.querySelector('button[aria-label="Enlarge"]').click();
          })()`);
          await eventually(async () => await page.evaluate(`__dashboardDiagnostics.streams.some(stream =>
            new URL(stream.url).pathname === '/sessions/' + ${JSON.stringify(id)} + '/stream' &&
            stream.socket.readyState === 1 && stream.geometry.at(-1)?.control === 'yours')`) === true,
            10_000, 50, 'the enlarged terminal stream to receive grid ownership');
          await page.evaluate(`document.querySelector('[data-session=${JSON.stringify(id)}] textarea').focus()`);
          const focusedBeforeEscape = await page.evaluate("document.activeElement?.closest('.pane-term') !== null");
          const press = async (key: string, code: string, keyCode: number, modifiers = 0): Promise<void> => {
            const details = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers };
            await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...details });
            await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...details });
          };
          await press('Escape', 'Escape', 27);
          // A Windows console can buffer a lone escape as the start of a key sequence.
          await page.send('Input.insertText', { text: '.' });
          const terminalEscape = await page.evaluate(`(() => ({
            enlarged: document.getElementById('panes').dataset.layout === 'enlarged'
          }))()`);
          const echo = await api(daemon.port, daemon.token, `/sessions/${id}/wait?text=ESC-RECEIVED&timeout=10000`);
          expect(echo.body['matched']).toBe(true);
          await eventually(async () => await page.evaluate(`document.querySelector(
            '[data-session=${JSON.stringify(id)}] .xterm-rows')?.textContent.includes('ESC-RECEIVED')`) === true,
            10_000, 50, 'Escape echoed from the programme to the enlarged pane');
          await press('A', 'KeyA', 65, 10);
          await press('Escape', 'Escape', 27);
          const navigationEscape = await page.evaluate(`(() => ({
            restored: document.getElementById('panes').dataset.layout !== 'enlarged'
          }))()`);
          return { focusedBeforeEscape, terminalEscape, navigationEscape };
        },
      });
      const result = shot.probe as {
        focusedBeforeEscape: boolean; terminalEscape: { enlarged: boolean };
        navigationEscape: { restored: boolean };
      };
      expect(result.focusedBeforeEscape).toBe(true);
      expect(result.terminalEscape.enlarged).toBe(true);
      expect(result.navigationEscape.restored).toBe(true);
    } finally {
      await api(daemon.port, daemon.token, `/sessions/${id}`, { method: 'DELETE' });
    }
  }, 150_000);

  it('takes the grid only for Fit, Enlarge and Restore, and disconnects covered and scrolled-off panes', async (context) => {
    if (!browser) { context.skip(); return; }
    if (ids.length < 2) { await startSession('geometry first'); await startSession('geometry second'); }
    for (const id of ids.slice(0, 2)) {
      expect((await api(daemon.port, daemon.token, `/sessions/${id}/resize`,
        { body: { cols: 100, rows: 30 } })).status).toBe(200);
    }
    const history = await api(daemon.port, daemon.token, `/sessions/${ids[1]}/wait?text=line-2199&timeout=8000`);
    expect(history.body['matched']).toBe(true);
    const url = await dashboardUrl();
    const shot = await captureDashboard({ browser, viewerUrl: url, width: 1280, height: 720,
      drive: true, timeoutMs: 120_000, beforeNavigateScript: instrument,
      probe: `(async () => {
        const deadline = performance.now() + 8000;
        const wait = async (observation, predicate) => {
          while (!predicate()) {
            if (performance.now() >= deadline) throw new Error(observation);
            await new Promise(resolve => requestAnimationFrame(resolve));
          }
        };
        const cards = () => [...document.querySelectorAll('.pane')];
        await wait('both original grids', () => cards().length === 2 && cards().every(card =>
          card.querySelector('.pane-size')?.textContent.includes('100×30')));
        const [first, second] = cards();
        const acknowledged = count => {
          const sent = window.__dashResizes[count - 1];
          const socket = window.__dashboardDiagnostics.streams.find(s => s.url.endsWith('/sessions/' + first.dataset.session + '/stream'));
          const reply = socket?.geometry.at(-1);
          return window.__dashResizes.length === count && reply?.control === 'yours' &&
            reply.cols === sent.cols && reply.rows === sent.rows &&
            first.querySelector('.pane-size').textContent === sent.cols + '×' + sent.rows;
        };
        const secondSockets = () => window.__dashSockets.filter(s => s.url.includes('/sessions/' + second.dataset.session + '/stream'));
        const ready = () => secondSockets().at(-1)?.socket.readyState === WebSocket.OPEN &&
          !!secondSockets().at(-1).binaryFrames.length;
        await wait('initial snapshot', ready);
        const original = secondSockets().length;
        const state = {};
        first.querySelector('button[aria-label="Fit"]').click();
        await wait('Fit acknowledgement', () => acknowledged(1));
        first.querySelector('button[aria-label="Enlarge"]').click();
        await wait('Enlarge take and covered socket closure',
          () => acknowledged(2) && secondSockets().at(-1).socket.readyState === WebSocket.CLOSED);
        state.coveredClosed = true;
        first.querySelector('button[aria-label="Restore"]').click();
        await wait('Restore acknowledgement and replacement snapshot', () => acknowledged(3) && secondSockets().length > original && ready());
        state.returned = true;
        const snapshotLines = () => secondSockets().at(-1).binaryFrames[0].match(/line-\\d+/g)?.length || 0;
        state.returnedSnapshotLines = snapshotLines();
        document.getElementById('focus').click();
        await wait('Focus acknowledgement', () => acknowledged(4));
        const strip = document.getElementById('strip');
        strip.style.height = '80px'; strip.style.paddingTop = '180px';
        strip.dispatchEvent(new Event('scroll'));
        await wait('scrolled socket closure', () => secondSockets().at(-1).socket.readyState === WebSocket.CLOSED);
        state.scrolledClosed = true;
        const beforeScroll = secondSockets().length;
        strip.scrollTop = 180; strip.dispatchEvent(new Event('scroll'));
        await wait('scrolled replacement snapshot', () => secondSockets().length > beforeScroll && ready());
        state.scrolledReturned = true;
        state.scrolledSnapshotLines = snapshotLines();
        state.socketCount = secondSockets().length;
        state.beforeFont = window.__dashResizes.length;
        for (let i = 0; i < 50; i++) document.getElementById('text-smaller').click();
        state.smallFont = first.querySelector('.pane-term').dataset.fontSize;
        for (let i = 0; i < 50; i++) document.getElementById('text-larger').click();
        state.largeFont = first.querySelector('.pane-term').dataset.fontSize;
        state.chosenFont = JSON.parse(localStorage.getItem('shellpuppet.dashboard')).fontSize;
        const screen = first.querySelector('.xterm-screen').getBoundingClientRect();
        const wrap = first.querySelector('.pane-wrap').getBoundingClientRect();
        state.whole = screen.left >= wrap.left && screen.top >= wrap.top &&
          screen.right <= wrap.right && screen.bottom <= wrap.bottom;
        state.transform = getComputedStyle(first.querySelector('.xterm')).transform;
        state.afterFont = window.__dashResizes.length;
        return JSON.stringify({ ...state, frames: window.__dashResizes });
      })().catch(error => JSON.stringify({ failedAt: error.message, frames: window.__dashResizes }))`,
    });
    const result = JSON.parse(String(shot.probe)) as {
      frames: { type: string; take?: boolean; cols: number; rows: number }[];
      coveredClosed: boolean; returned: boolean; scrolledClosed: boolean; scrolledReturned: boolean;
      socketCount: number; beforeFont: number; afterFont: number;
      returnedSnapshotLines: number; scrolledSnapshotLines: number;
      smallFont: string; largeFont: string; chosenFont: number; whole: boolean; transform: string;
    };
    expect(result.frames, JSON.stringify(result)).toHaveLength(4);
    expect(result.frames.every((f) => f.type === 'resize' && f.take === true)).toBe(true);
    expect(result.frames[2]).toMatchObject({ cols: result.frames[0]!.cols, rows: result.frames[0]!.rows });
    expect(result.coveredClosed).toBe(true);
    expect(result.returned).toBe(true);
    expect(result.scrolledClosed).toBe(true);
    expect(result.scrolledReturned).toBe(true);
    expect(result.socketCount).toBeGreaterThanOrEqual(3);
    expect(result.returnedSnapshotLines).toBeGreaterThan(1900);
    expect(result.returnedSnapshotLines).toBeLessThanOrEqual(2030);
    expect(result.scrolledSnapshotLines).toBeGreaterThan(1900);
    expect(result.scrolledSnapshotLines).toBeLessThanOrEqual(2030);
    expect(result.afterFont).toBe(result.beforeFont);
    expect(result.smallFont).toBe('8');
    // Auto fit is off: keep the chosen size, but fit the retained screen.
    expect(result.chosenFont).toBe(32);
    expect(result.largeFont).toBe('13');
    expect(result.whole).toBe(true);
    expect(result.transform).toBe('none');
  }, 180_000);

  it('updates covered and scrolled panes immediately while assignment and visibility frames lag', async (context) => {
    if (!browser) { context.skip(); return; }
    if (ids.length < 2) { await startSession('geometry first'); await startSession('geometry second'); }
    const shot = await captureDashboard({ browser, viewerUrl: await dashboardUrl(), width: 1280, height: 720,
      drive: true, timeoutMs: 30_000, beforeNavigateScript: instrument,
      probe: `(() => {
        const state = (window.__restoreProbe ||= { phase: 0, started: Date.now() });
        const cards = [...document.querySelectorAll('#panes .pane')];
        const sockets = () => window.__dashboardDiagnostics.streams.filter(s =>
          s.url.includes('/sessions/' + state.second + '/stream'));
        const ready = entry => entry?.socket.readyState === 1 && entry.geometry.length > 0 && entry.binaryFrames > 0;
        if (state.phase === 0) {
          if (cards.length !== 2 || !cards.every(c => c.querySelector('.pane-size')?.textContent.includes('×'))) return null;
          state.first = cards[0].dataset.session; state.second = cards[1].dataset.session;
          if (!ready(sockets().at(-1))) return null;
          state.original = sockets().length;
          const frame = window.requestAnimationFrame;
          const cancel = window.cancelAnimationFrame;
          const held = new Map();
          let serial = 0;
          // Hold these until both reconnects complete. A slow handshake must
          // not let the delayed work resume and accidentally satisfy the test.
          state.framesHeld = true; state.heldFrames = 0;
          window.requestAnimationFrame = callback => {
            const id = --serial; held.set(id, callback); state.heldFrames = held.size; return id;
          };
          window.cancelAnimationFrame = id => {
            if (!held.delete(id)) cancel.call(window, id);
            state.heldFrames = held.size;
          };
          window.__releaseVisibilityFrames = () => {
            window.requestAnimationFrame = frame; window.cancelAnimationFrame = cancel;
            state.framesHeld = false;
            for (const callback of held.values()) frame.call(window, callback);
          };
          cards[0].querySelector('button[aria-label="Enlarge"]').click();
          state.coveredClosed = sockets().at(-1)?.socket.readyState >= 2;
          state.phase = 1; return null;
        }
        if (state.phase === 1) {
          if (sockets().at(-1)?.socket.readyState !== 3) return null;
          cards[0].querySelector('button[aria-label="Restore"]').click();
          state.returnStarted = sockets().length === state.original + 1 && sockets().at(-1)?.socket.readyState <= 1;
          state.visible = document.querySelector('[data-session="' + state.second + '"]')?.isConnected === true;
          state.phase = 2; return null;
        }
        if (state.phase === 2) {
          if (!ready(sockets().at(-1))) return null;
          state.returned = true;
          document.getElementById('focus').click();
          const strip = document.getElementById('strip');
          strip.style.height = '80px'; strip.style.paddingTop = '180px';
          strip.dispatchEvent(new Event('scroll'));
          state.scrolledClosed = sockets().at(-1)?.socket.readyState >= 2;
          state.beforeScrollReturn = sockets().length;
          strip.scrollTop = 180; strip.dispatchEvent(new Event('scroll'));
          state.scrollReturnStarted = sockets().length === state.beforeScrollReturn + 1 && sockets().at(-1)?.socket.readyState <= 1;
          state.phase = 3; return null;
        }
        if (state.phase === 3 && ready(sockets().at(-1))) {
          const result = JSON.stringify({ ...state, scrolledReturned: true, diagnostics: ${dashboardTimeoutProbe} });
          window.__releaseVisibilityFrames();
          return result;
        }
        return null;
      })()`,
    });
    const result = JSON.parse(String(shot.probe)) as {
      coveredClosed: boolean; returned: boolean; visible: boolean;
      scrolledClosed: boolean; scrolledReturned: boolean; returnStarted: boolean; scrollReturnStarted: boolean; framesHeld: boolean;
    };
    expect(result.coveredClosed, JSON.stringify(result)).toBe(true);
    expect(result.visible, JSON.stringify(result)).toBe(true);
    expect(result.returned, JSON.stringify(result)).toBe(true);
    expect(result.returnStarted, JSON.stringify(result)).toBe(true);
    expect(result.scrolledClosed, JSON.stringify(result)).toBe(true);
    expect(result.scrolledReturned, JSON.stringify(result)).toBe(true);
    expect(result.scrollReturnStarted, JSON.stringify(result)).toBe(true);
    expect(result.framesHeld, JSON.stringify(result)).toBe(true);
  }, 60_000);
});
