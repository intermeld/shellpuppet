/**
 * Dashboard human controls (design §5.1, ADR-009).
 *
 * Typing stays in the focused pane until Ctrl+Shift+A. The follow-up keys,
 * bound or not, stay out of the session. Kill is one DELETE with the same
 * origin and document proof as launch. Copy writes the session id and makes
 * no request. Layout memory stays in the browser.
 */

import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { createAuditor } from '../../src/daemon/audit.js';
import { createFileLogger } from '../../src/daemon/logger.js';
import type { LauncherConfig } from '../../src/daemon/launchProfiles.js';
import { captureDashboard } from './dashboardCapture.js';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { api, eventually, makeTempHome, startTestDaemon } from './helpers.js';
import type { TestDaemon } from './helpers.js';

interface RawResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface AuditLine {
  actor?: string;
  action?: string;
  session?: string;
  meta?: { reason?: string };
}

interface PageDaemon extends TestDaemon {
  urls: string[];
}

const running: PageDaemon[] = [];
const tempDirs: string[] = [];
let browser: string | null = null;

beforeAll(async () => {
  browser = await findBrowser();
}, 60_000);

afterEach(async () => {
  const pending = running.splice(0);
  for (const daemon of pending) await daemon.stop();
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows can hold a folder a killed process ran in for a moment.
    }
  }
}, 120_000);

function raw(
  port: number,
  method: string,
  requestPath: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<RawResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: requestPath,
        // Content-Length frames the body. Without it Node writes those bytes
        // after the headers, so the request arrives empty and a DELETE kills.
        headers: {
          host: `127.0.0.1:${String(port)}`,
          ...headers,
          ...(body !== undefined ? { 'content-length': String(Buffer.byteLength(body)) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function headerList(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function cookiePair(headers: http.IncomingHttpHeaders): string {
  const line = headerList(headers['set-cookie'])[0] ?? '';
  return line.split(';')[0] ?? '';
}

function csrfMeta(html: string): string {
  const match = /<meta name="sp-csrf" content="([^"]*)">/.exec(html);
  return match?.[1] ?? '';
}

function auditEntries(home: string): AuditLine[] {
  const file = path.join(home, 'audit.log');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as AuditLine);
}

async function sessionIds(daemon: TestDaemon): Promise<string[]> {
  const list = await api(daemon.port, daemon.token, '/sessions');
  expect(list.status).toBe(200);
  return ((list.body['sessions'] as { id: string }[] | undefined) ?? []).map((session) => session.id);
}

async function startPageDaemon(extra: { launcher?: LauncherConfig } = {}): Promise<PageDaemon> {
  const home = makeTempHome('dash-controls-');
  const urls: string[] = [];
  const daemon = await startTestDaemon({
    home,
    logger: createFileLogger(path.join(home, 'daemon.log')),
    audit: createAuditor(home),
    ...(extra.launcher !== undefined ? { launchProfiles: extra.launcher } : {}),
    exitedGraceMs: 600_000,
    idleCheckIntervalMs: 600_000,
    promptScanIntervalMs: 600_000,
    launcher: (url) => {
      urls.push(url);
      return Promise.resolve({ launched: true, mode: 'isolated-app' as const, browser: 'mock' });
    },
  });
  const wrapped = Object.assign(daemon, { urls });
  running.push(wrapped);
  return wrapped;
}

async function freshDashboardUrl(daemon: PageDaemon): Promise<string> {
  const before = daemon.urls.length;
  const opened = await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} });
  expect(opened.status).toBe(200);
  expect(daemon.urls).toHaveLength(before + 1);
  return daemon.urls.at(-1) ?? '';
}

async function openDashboard(daemon: PageDaemon): Promise<{ cookie: string; proof: string; url: string }> {
  const before = daemon.urls.length;
  const opened = await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} });
  expect(opened.status).toBe(200);
  expect(daemon.urls).toHaveLength(before + 1);
  const url = daemon.urls.at(-1) ?? '';
  const grant = new URL(url).searchParams.get('dt') ?? '';
  const redeemed = await raw(daemon.port, 'GET', `/dashboard?dt=${grant}`, {
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
    'sec-fetch-site': 'none',
  });
  expect(redeemed.status).toBe(303);
  const cookie = cookiePair(redeemed.headers);
  const page = await raw(daemon.port, 'GET', '/dashboard', {
    'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-site': 'same-origin', cookie,
  });
  expect(page.status).toBe(200);
  const proof = csrfMeta(page.body);
  expect(cookie).toMatch(/^sp_dash=/);
  expect(proof).toMatch(/^[0-9a-f]{64}$/);
  return { cookie, proof, url };
}

function originHeaders(port: number, cookie: string, proof: string): Record<string, string> {
  return {
    cookie,
    'x-shellpuppet-csrf': proof,
    origin: `http://127.0.0.1:${String(port)}`,
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
  };
}

function upgradeStatus(
  port: number,
  requestPath: string,
  headers: Record<string, string>,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: requestPath,
      headers: {
        host: `127.0.0.1:${String(port)}`,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': Buffer.from('0123456789abcdef').toString('base64'),
        ...headers,
      },
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

async function startLive(daemon: TestDaemon, label: string, program = 'setInterval(() => {}, 1000)'): Promise<string> {
  const started = await api(daemon.port, daemon.token, '/sessions', {
    body: {
      command: process.execPath,
      args: ['-e', program],
      shell: false,
      openViewer: false,
      label,
      cols: 100,
      rows: 30,
    },
  });
  expect(started.status).toBe(200);
  return String(started.body['id']);
}

const instrument = `(() => {
  window.__sent = [];
  window.__fetches = [];
  window.__timeouts = [];
  window.__copied = [];
  window.__confirms = [];
  window.__sockets = [];
  const Native = window.WebSocket;
  const send = Native.prototype.send;
  Native.prototype.send = function(data) {
    window.__sent.push(typeof data === 'string' ? data : '[binary]');
    return send.call(this, data);
  };
  window.WebSocket = new Proxy(Native, {
    construct(Target, args) {
      const socket = new Target(...args);
      window.__sockets.push({ socket: socket, url: String(args[0]) });
      return socket;
    }
  });
  const nativeFetch = window.fetch.bind(window);
  window.fetch = function(url, init) {
    const method = (init && init.method) || 'GET';
    const body = init && typeof init.body === 'string' ? init.body : null;
    window.__fetches.push({ url: String(url), method: String(method).toUpperCase(), body: body });
    return nativeFetch(url, init);
  };
  const nativeTimeout = window.setTimeout.bind(window);
  window.setTimeout = function(fn, delay) {
    if (typeof delay === 'number') window.__timeouts.push(delay);
    return nativeTimeout(fn, delay);
  };
  const writeText = (text) => {
    window.__copied.push(String(text));
    return Promise.resolve();
  };
  try {
    if (!navigator.clipboard) Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {} });
    Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, writable: true, value: writeText });
  } catch (error) {
    window.__copied.push('stub-failed');
  }
  window.confirm = () => { window.__confirms.push('confirm'); return false; };
})()`;

describe('the cookie kills only with the proof and the right origin', () => {
  it('refuses a kill that lacks the proof, the origin or a JSON body, and leaves every other route shut', async () => {
    const daemon = await startPageDaemon();
    const id = await startLive(daemon, 'closed');
    const { cookie, proof } = await openDashboard(daemon);
    const port = daemon.port;
    const authed = originHeaders(port, cookie, proof);
    const wrong = proof.replace(/[0-9a-f]/, (char) => (char === 'a' ? 'b' : 'a'));

    const noCookie = await raw(port, 'DELETE', `/sessions/${id}`, {
      'x-shellpuppet-csrf': proof,
      origin: `http://127.0.0.1:${String(port)}`,
      'sec-fetch-site': 'same-origin',
    });
    expect(noCookie.status).toBe(401);

    const missingProof = await raw(port, 'DELETE', `/sessions/${id}`, {
      cookie,
      origin: `http://127.0.0.1:${String(port)}`,
      'sec-fetch-site': 'same-origin',
    });
    expect(missingProof.status).toBe(403);
    const wrongProof = await raw(port, 'DELETE', `/sessions/${id}`, { ...authed, 'x-shellpuppet-csrf': wrong });
    expect(wrongProof.status).toBe(403);

    const missingOrigin = await raw(port, 'DELETE', `/sessions/${id}`, {
      cookie,
      'x-shellpuppet-csrf': proof,
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
    });
    expect(missingOrigin.status).toBe(403);
    const foreignOrigin = await raw(port, 'DELETE', `/sessions/${id}`, {
      ...authed,
      origin: 'http://evil.example',
    });
    expect(foreignOrigin.status).toBe(403);
    const crossSite = await raw(port, 'DELETE', `/sessions/${id}`, {
      ...authed,
      'sec-fetch-site': 'cross-site',
    });
    expect(crossSite.status).toBe(403);

    const notJson = await raw(port, 'DELETE', `/sessions/${id}`, authed, 'not-json');
    expect(notJson.status).toBe(400);

    expect((await raw(port, 'POST', '/daemon/shutdown', authed, '{}')).status).toBe(401);
    expect((await raw(port, 'POST', `/sessions/${id}/screenshot`, authed, '{}')).status).toBe(401);
    expect((await raw(port, 'POST', '/sessions', authed, JSON.stringify({ command: process.execPath }))).status).toBe(401);
    expect((await raw(port, 'POST', `/sessions/${id}/viewer`, authed, '{}')).status).toBe(401);
    expect((await raw(port, 'GET', '/environment', authed)).status).toBe(401);
    expect((await raw(port, 'POST', `/sessions/${id}/input`, authed, JSON.stringify({ text: 'echo secret' }))).status).toBe(401);
    expect((await raw(port, 'POST', `/sessions/${id}/key`, authed, JSON.stringify({ key: 'enter' }))).status).toBe(401);
    expect((await raw(port, 'POST', '/dashboard/launch', {
      ...authed,
      'content-type': 'application/json',
    }, JSON.stringify({ profile: 'nope', command: 'calc.exe' }))).status).toBe(400);
    expect(await upgradeStatus(port, '/events', {
      cookie,
      origin: `http://127.0.0.1:${String(port)}`,
      'sec-fetch-site': 'same-origin',
      'sec-websocket-protocol': `sp-csrf.${proof}`,
    })).toBe(401);

    expect(await sessionIds(daemon)).toEqual([id]);
    const reasons = auditEntries(daemon.home)
      .filter((line) => line.action === 'refuse')
      .map((line) => line.meta?.reason);
    expect(reasons).toEqual(expect.arrayContaining(['proof', 'origin', 'fetch-site', 'body']));
    const killLines = auditEntries(daemon.home).filter((line) => line.action === 'kill');
    expect(killLines).toEqual([]);
  });

  // Two sequential DELETEs each wait for a Windows process-tree stop, which
  // can take 30 seconds under load before the assertions can finish.
  it('kills with one DELETE when the cookie, proof and origin all match, and a client token stays a client kill', async () => {
    const daemon = await startPageDaemon();
    const id = await startLive(daemon, 'target');
    const other = await startLive(daemon, 'client-owned');
    const { cookie, proof } = await openDashboard(daemon);
    const headers = originHeaders(daemon.port, cookie, proof);

    const killed = await raw(daemon.port, 'DELETE', `/sessions/${id}`, headers);
    expect(killed.status).toBe(200);
    expect(JSON.parse(killed.body)).toEqual({ ok: true, killed: id });
    expect(killed.headers['access-control-allow-origin']).toBeUndefined();
    expect(await sessionIds(daemon)).toEqual([other]);
    const again = await raw(daemon.port, 'DELETE', `/sessions/${id}`, headers);
    expect(again.status).toBe(404);
    expect(again.body).toContain(`No such session: ${id}`);

    const dashboardKills = auditEntries(daemon.home).filter((line) => line.action === 'kill' && line.session === id);
    expect(dashboardKills).toEqual([expect.objectContaining({ actor: 'dashboard', action: 'kill', session: id })]);

    const byClient = await raw(daemon.port, 'DELETE', `/sessions/${other}`, {
      authorization: `Bearer ${daemon.token}`,
      cookie,
      'x-shellpuppet-csrf': proof,
      origin: `http://127.0.0.1:${String(daemon.port)}`,
      'sec-fetch-site': 'same-origin',
    });
    expect(byClient.status).toBe(200);
    expect(await sessionIds(daemon)).toEqual([]);
    const clientKills = auditEntries(daemon.home).filter((line) => line.action === 'kill' && line.session === other);
    expect(clientKills).toEqual([expect.objectContaining({ actor: 'client', action: 'kill', session: other })]);
  }, 120_000);
});

describe('human controls in the browser', () => {
  it('mounts a new pane after Messages closes and preserves its enlarged view across another visit', async (context) => {
    if (!browser) { context.skip(); return; }
    const daemon = await startPageDaemon();
    const timeoutMs = 120_000;
    await captureDashboard({
      browser, viewerUrl: await freshDashboardUrl(daemon), width: 1920, height: 1080,
      drive: true, probeOnly: true, timeoutMs,
      probe: `document.getElementById('share-count')?.textContent === '0 of 0 here, 1 window'`,
      interact: async ({ evaluate }) => {
        await evaluate("document.getElementById('messages-toggle').click()");
        const id = await startLive(daemon, 'arrived while reading messages');
        const card = `document.querySelector('.pane[data-session="${id}"]')`;
        await eventually(async () => await evaluate(`document.getElementById('panes').hidden && !!${card}`) === true, timeoutMs);
        await evaluate("document.getElementById('messages-toggle').click()");
        await eventually(async () => await evaluate(`(() => {
          const card = ${card};
          return card?.getBoundingClientRect().height > 0 && card.querySelector('.pane-size')?.textContent.includes('×') &&
            !!card.querySelector('.xterm textarea');
        })()`) === true, timeoutMs);
        expect(await evaluate(`(() => {
          const panes = document.getElementById('panes');
          const messages = document.getElementById('messages-view');
          const toggle = document.getElementById('messages-toggle');
          const card = ${card};
          card.querySelector('.pane-head [aria-label="Enlarge"]').click();
          const enlarged = () => panes.dataset.layout === 'enlarged' &&
            panes.firstElementChild === card && card.getBoundingClientRect().height > 0;
          if (!enlarged()) return false;
          toggle.click();
          const reading = getComputedStyle(panes).display === 'none' &&
            card.getClientRects().length === 0 && messages.getBoundingClientRect().height > 0;
          toggle.click();
          return reading && messages.getClientRects().length === 0 && enlarged();
        })()`)).toBe(true);
      },
    });
  }, 180_000);

  it('keeps the prefix and an unbound follow-up out of the session, copies the id, and kills once', async (context) => {
    if (!browser) { context.skip(); return; }
    const daemon = await startPageDaemon();
    const first = await startLive(daemon, 'first');
    const second = await startLive(daemon, 'second');
    const url = await freshDashboardUrl(daemon);
    const shot = await captureDashboard({
      browser, viewerUrl: url, width: 1920, height: 1080,
      drive: true, timeoutMs: 120_000, beforeNavigateScript: instrument,
      failureFacts: () => ({ expectedPanes: [first, second], inputPane: first }),
      probe: `(() => { try {
        const state = (window.__controlsProbe ||= { acted: false });
        const firstId = ${JSON.stringify(first)};
        const secondId = ${JSON.stringify(second)};
        const card = (id) => document.querySelector('[data-session="' + id + '"]');
        if (!state.acted) {
          const area = card(firstId)?.querySelector('.xterm textarea');
          if (document.getElementById('connection')?.textContent !== 'Connected' || !area ||
              ![firstId, secondId].every(id => card(id)?.querySelector('.pane-size')?.textContent.includes('×'))) return null;
          const feed = window.__sockets?.find((entry) => entry.url.endsWith('/dashboard/events'))?.socket;
          if (!feed) return null;
          feed.onmessage({ data: JSON.stringify({ type: 'session-updated', session: {
            id: secondId, label: 'second', cols: 100, rows: 30,
            waitingOnPrompt: { question: 'ready', options: [], waitingMs: 20000, alerted: true } } }) });
          const boxes = () => [...document.querySelectorAll('.pane')].map((pane) => {
            const box = pane.getBoundingClientRect();
            return [box.x, box.y, box.width, box.height];
          });
          const before = boxes();
          area.focus();
          const press = (init, keyCode) => {
            const event = new KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true }, init));
            if (keyCode) {
              Object.defineProperty(event, 'keyCode', { get: () => keyCode });
              Object.defineProperty(event, 'which', { get: () => keyCode });
            }
            area.dispatchEvent(event);
          };
          const mark = window.__sent.length;
          press({ key: 'A', code: 'KeyA', ctrlKey: true, shiftKey: true }, 65);
          press({ key: 'j', code: 'KeyJ' }, 74);
          const afterJump = boxes();
          const jumped = document.querySelector('.pane.selected')?.dataset.session || '';
          press({ key: 'p', code: 'KeyP' }, 80);
          const pins = JSON.parse(localStorage.getItem('shellpuppet.dashboard') || '{}').pins || [];
          press({ key: 'f', code: 'KeyF' }, 70);
          press({ key: 'c', code: 'KeyC', ctrlKey: true }, 67);
          const duringNav = window.__sent.slice(mark);
          press({ key: 'Escape', code: 'Escape' }, 27);
          const markSlash = window.__sent.length;
          press({ key: '\\\\', code: 'Backslash', ctrlKey: true }, 220);
          const slash = window.__sent.slice(markSlash);
          const copy = card(firstId).querySelector('[data-action="copy"]');
          const fetchesBefore = window.__fetches.length;
          const sentBefore = window.__sent.length;
          if (copy) copy.click();
          const kill = card(firstId).querySelector('[data-action="kill"]');
          state.stash = {
            duringNav, afterJump, before, jumped, pins, slash,
            copied: window.__copied.slice(),
            copyFetches: window.__fetches.length - fetchesBefore,
            copySends: window.__sent.length - sentBefore,
            killInHead: kill ? kill.closest('.pane-head') !== null : null,
            help: document.getElementById('help')?.textContent || '',
            shortcut: document.getElementById('shortcut-help')?.textContent || '',
          };
          state.acted = true;
          if (kill) kill.click();
          else return JSON.stringify(Object.assign({ ok: true, deletes: 0, paneGone: false, confirms: window.__confirms.slice() }, state.stash));
          return null;
        }
        const gone = card(firstId) === null;
        // The capture's deadline bounds this wait. The pane leaves after the
        // process tree is stopped and the roster event reaches this document.
        if (!gone) return null;
        if (gone && state.goneAt === undefined) { state.goneAt = Date.now(); return null; }
        if (gone && Date.now() - state.goneAt < 500) return null;
        const deletes = window.__fetches.filter((entry) => entry.method === 'DELETE' && entry.url.indexOf('/sessions/') !== -1);
        return JSON.stringify(Object.assign({
          ok: true, deletes: deletes.length, paneGone: gone, confirms: window.__confirms.slice(),
        }, state.stash));
      } catch (error) { return JSON.stringify({ ok: false, error: String(error) }); } })()`,
    });
    const result = JSON.parse(String(shot.probe)) as {
      ok: boolean; phase?: string; duringNav?: string[]; before?: number[][]; afterJump?: number[][];
      jumped?: string; pins?: string[]; slash?: string[]; copied?: string[]; copyFetches?: number;
      copySends?: number; killInHead?: boolean | null; help?: string; shortcut?: string;
      deletes?: number; paneGone?: boolean; confirms?: string[];
    };
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const duringInput = (result.duringNav ?? []).filter((entry) => !entry.startsWith('{') && !entry.startsWith('\u001b'));
    const auditDeadline = Date.now() + 3_000;
    for (;;) {
      const lines = auditEntries(daemon.home);
      if (lines.some((line) => line.action === 'input' || line.action === 'kill') || Date.now() > auditDeadline) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const inputs = auditEntries(daemon.home).filter((line) => line.action === 'input');
    const kills = auditEntries(daemon.home).filter((line) => line.action === 'kill' && line.session === first);
    expect({
      duringInput,
      slash: result.slash,
      jumped: result.jumped,
      rects: JSON.stringify(result.before) === JSON.stringify(result.afterJump),
      pins: result.pins,
      fit: (result.duringNav ?? []).some((entry) => entry.includes('"type":"resize"') && entry.includes('"take":true')),
      copied: result.copied,
      copyFetches: result.copyFetches,
      copySends: result.copySends,
      deletes: result.deletes,
      killInHead: result.killInHead,
      paneGone: result.paneGone,
      confirms: result.confirms,
      shortcut: result.shortcut,
      helpListsBackslash: (result.help ?? '').includes('Ctrl+\\'),
      inputs: inputs.map((line) => ({ actor: line.actor, session: line.session })),
      kills: kills.map((line) => ({ actor: line.actor, session: line.session })),
    }).toEqual({
      duringInput: [],
      slash: ['\u001c'],
      jumped: second,
      rects: true,
      pins: [second],
      fit: true,
      copied: [first],
      copyFetches: 0,
      copySends: 0,
      deletes: 1,
      killInHead: false,
      paneGone: true,
      confirms: [],
      shortcut: 'Ctrl+Shift+A',
      helpListsBackslash: false,
      inputs: [{ actor: 'dashboard', session: first }],
      kills: [{ actor: 'dashboard', session: first }],
    });
  }, 180_000);

  it('restores browser mode and pins while retaining daemon order across reload', async (context) => {
    if (!browser) { context.skip(); return; }
    const daemon = await startPageDaemon();
    const first = await startLive(daemon, 'layout-first');
    const second = await startLive(daemon, 'layout-second');
    const beforeNames = fs.readdirSync(daemon.home).sort();
    const beforeConfig = fs.readFileSync(path.join(daemon.home, 'config.json'));
    const url = await freshDashboardUrl(daemon);
    const timeoutMs = 120_000;
    const deadline = Date.now() + timeoutMs;
    let interactionStage = 'capture probe';
    let interactionErrorKind: string | null = null;
    const shot = await captureDashboard({
      browser, viewerUrl: url, width: 1920, height: 1080,
      drive: true, timeoutMs, beforeNavigateScript: instrument,
      failureFacts: () => ({ expectedPanes: [first, second], interactionStage, interactionErrorKind }),
      probe: `(() => { try {
        const cards = [...document.querySelectorAll('.pane')];
        if (document.getElementById('connection')?.textContent !== 'Connected' || cards.length !== 2 ||
            !cards.every(pane => pane.querySelector('.pane-size')?.textContent.includes('×'))) return null;
        const firstId = ${JSON.stringify(first)};
        const secondId = ${JSON.stringify(second)};
        const grid = document.getElementById('grid');
        if (!grid) return null;
        grid.click();
        const pin = document.querySelector('[data-session="' + firstId + '"] button[aria-label="Pin"]');
        if (!pin) return null;
        pin.click();
        const feed = window.__sockets.find((entry) => entry.url.endsWith('/dashboard/events'));
        if (feed) feed.socket.close();
        localStorage.setItem('shellpuppet.dashboard', JSON.stringify({
          mode: 'grid', order: ['gone-session', secondId, firstId], pins: [firstId], prefix: 'a',
        }));
        return JSON.stringify({ ok: true });
      } catch (error) { return JSON.stringify({ ok: false, error: String(error) }); } })()`,
      interact: async ({ evaluate, send, onEvent }) => {
        interactionStage = 'pre-reload evaluation';
        const ready = await evaluate(`JSON.parse(localStorage.getItem('shellpuppet.dashboard') || '{}').order?.[0] === 'gone-session'`);
        if (!ready) return JSON.stringify({ ok: false, phase: 'ready after probe' });
        // Reload only after the first evaluation has replied. A timer inside
        // that evaluation can destroy its own context before DevTools replies.
        let reloaded = false;
        let releaseLoad = () => {};
        let releaseFrame = () => {};
        let loadTimer: NodeJS.Timeout | undefined;
        const loaded = new Promise<void>((resolve, reject) => {
          releaseFrame = onEvent('Page.frameNavigated', ({ frame }) => {
            if (!(frame as { parentId?: string }).parentId) reloaded = true;
          });
          releaseLoad = onEvent('Page.loadEventFired', () => { if (reloaded) resolve(); });
          loadTimer = setTimeout(() => reject(new Error('Dashboard reload did not load within the capture budget.')),
            Math.max(0, deadline - Date.now()));
        });
        try {
          interactionStage = 'reload command';
          await send('Page.reload');
          interactionStage = 'reload load event';
          await loaded;
        } finally {
          releaseLoad();
          releaseFrame();
          if (loadTimer) clearTimeout(loadTimer);
        }
        while (Date.now() < deadline) {
          try {
            interactionStage = 'post-reload evaluation';
            const restored = await evaluate(`(() => {
              if (performance.getEntriesByType('navigation')[0]?.type !== 'reload') return null;
              const cards = [...document.querySelectorAll('.pane')];
              if (document.getElementById('connection')?.textContent !== 'Connected' || cards.length !== 2) return null;
              return JSON.stringify({ ok: true, layout: document.getElementById('panes').dataset.layout,
                pref: JSON.parse(localStorage.getItem('shellpuppet.dashboard') || '{}'),
                ids: cards.map(pane => pane.dataset.session),
                connection: document.getElementById('connection').textContent });
            })()`);
            if (restored) return restored;
          } catch (error) {
            if (!/Execution context was destroyed|Cannot find context|Inspected target navigated or closed/i.test(String(error))) {
              interactionErrorKind = error instanceof Error ? error.name : typeof error;
              throw error;
            }
          }
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw new Error('Dashboard did not reconnect after reload within the capture budget.');
      },
    });
    const result = JSON.parse(String(shot.probe)) as {
      ok: boolean; layout?: string; ids?: string[]; connection?: string;
      pref?: { mode?: string; order?: string[]; pins?: string[]; prefix?: string };
    };
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.connection).toBe('Connected');
    expect(result.layout).toBe('grid');
    expect(result.ids).toEqual([first, second]);
    expect(result.pref).toEqual({ mode: 'grid', pins: [first], prefix: 'a', autoFit: true, fontSize: null });
    expect(result.pref?.order).toBeUndefined();
    expect(fs.readdirSync(daemon.home).sort()).toEqual(beforeNames);
    expect(fs.readFileSync(path.join(daemon.home, 'config.json'))).toEqual(beforeConfig);
    expect(fs.existsSync(path.join(daemon.home, 'dashboard.json'))).toBe(false);
  }, 180_000);

});
