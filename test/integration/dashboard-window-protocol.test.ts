/** The daemon owns the dashboard window roster and pane assignments. */
import { expect, it, vi } from 'vitest';
import * as http from 'node:http';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { parseDashboardLayout } from '../../src/daemon/dashboardLayout.js';
import { randomUUID } from 'node:crypto';
import { writePrivateRecord } from '../../src/daemon/paths.js';
import WebSocket from 'ws';
import * as auth from '../../src/daemon/auth.js';
import { api, connectWs, eventually, makeTempHome, removeTempHome, startTestDaemon, type TestDaemon } from './helpers.js';

type State = { type: 'window-state'; designated: string; windows: string[]; assignments: Record<string, string[]>; move?: { before?: string } };
const pair = (id: string, instance: string) => JSON.stringify([id, instance]);
const navigation = (port: number, route: string, site: string, cookie = ''): Promise<{
  status: number; headers: http.IncomingHttpHeaders; body: string }> => new Promise((resolve, reject) => {
  const request = http.request({ host: '127.0.0.1', port, path: route, method: 'GET', headers: {
    host: `127.0.0.1:${String(port)}`, 'sec-fetch-site': site,
    'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', ...(cookie ? { cookie } : {}),
  } }, (response) => {
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => chunks.push(chunk));
    response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers,
      body: Buffer.concat(chunks).toString('utf8') }));
  });
  request.on('error', reject);
  request.end();
});

type Peer = { ws: WebSocket; states: State[]; pair: string };
interface Fixture {
  daemon: TestDaemon;
  authorise: () => Promise<void>;
  openDocument: () => Promise<void>;
  socket: (route: string) => WebSocket;
  connect: (id: string, instance: string, continuity?: boolean, focusedAt?: number) => Promise<Peer>;
  closedLaunch: (source: string) => Promise<Response>;
  sessionId: string;
}
async function withDashboard(check: (fixture: Fixture) => Promise<void>) {
  const urls: string[] = [];
  const daemon = await startTestDaemon({
    launcher: (url) => { urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app' as const, browser: 'mock' }); },
    idleCheckIntervalMs: 600_000,
  });
  const sockets: WebSocket[] = [];
  try {
    const session = await api(daemon.port, daemon.token, '/sessions', { body: {
      command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: false, openViewer: false,
    } });
    expect(session.status).toBe(200);
    const sessionId = String(session.body['id']);
    let cookie = '';
    let proof: string | undefined;
    const openDocument = async () => {
      const page = await navigation(daemon.port, '/dashboard', 'same-origin', cookie);
      proof = /<meta name="sp-csrf" content="([^"]*)">/.exec(page.body)?.[1];
      expect(proof).toBeTruthy();
    };
    const authorise = async () => {
      expect((await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
      const grantUrl = new URL(urls.at(-1)!);
      const grant = await navigation(daemon.port, grantUrl.pathname + grantUrl.search, 'none');
      expect(grant.status).toBe(303);
      cookie = grant.headers['set-cookie']?.[0]?.split(';')[0] ?? '';
      expect(cookie).toContain('sp_dash=');
      await openDocument();
    };
    await authorise();
    const socket = (route: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${String(daemon.port)}${route}`, [`sp-csrf.${proof}`], {
        headers: { cookie, origin: `http://127.0.0.1:${String(daemon.port)}`,
          'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'websocket' },
      });
      sockets.push(ws);
      return ws;
    };
    const connect = async (id: string, instance: string, continuity = false, focusedAt?: number) => {
      const ws = socket('/dashboard/events');
      const states: State[] = [];
      ws.on('message', (raw) => {
        const bytes = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as Buffer);
        const frame = JSON.parse(bytes.toString('utf8')) as State;
        if (frame.type === 'window-state') states.push(frame);
      });
      await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
      ws.send(JSON.stringify({ type: 'window-register', id, instance, continuity, focusedAt }));
      await eventually(() => states.length > 0, 10_000);
      return { ws, states, pair: pair(id, instance) };
    };
    const closedLaunch = (source: string) => fetch(`http://127.0.0.1:${String(daemon.port)}/dashboard/launch`, {
      method: 'POST',
      headers: { cookie, origin: `http://127.0.0.1:${String(daemon.port)}`,
        'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors',
        'x-shellpuppet-csrf': proof!, 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'lead', window: source }),
    });
    await check({ daemon, sessionId, socket, connect, authorise, openDocument, closedLaunch });
  } finally {
    for (const ws of sockets) ws.terminate();
    await daemon.stop();
  }
}

it('refuses a stale automatic take and accepts a virtual layout registered on the returning pane', () =>
  withDashboard(async ({ daemon, sessionId, socket, connect }) => {
    await connect('owner-window', 'i-first', true);
    const driver = await connectWs(daemon.port, sessionId, daemon.token);
    try {
      const original = await driver.waitForControl(frame => frame.control === 'yours');
      const openPane = async () => {
        const ws = socket(`/sessions/${sessionId}/stream`);
        const geometry: Record<string, unknown>[] = [];
        ws.on('message', (data: Buffer, binary) => {
          if (binary) return;
          const frame = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
          if (frame.type === 'geometry') geometry.push(frame);
        });
        await eventually(() => geometry.length > 0);
        return { ws, geometry };
      };
      const first = await openPane();
      expect(first.geometry[0]).toMatchObject({ control: 'adopt', owned: true });
      first.ws.send(JSON.stringify({ type: 'layout', layoutId: 7, eligible: true, real: true }));
      await eventually(() => [...daemon.daemon['sessionSockets'].get(sessionId)!.keys()].some(ws =>
        daemon.daemon['dashboardLayouts'].get(ws)?.realId === 7));
      first.ws.close();
      await eventually(() => daemon.daemon['sessionSockets'].get(sessionId)?.size === 1);
      driver.close();
      await eventually(() => daemon.daemon['sessionSockets'].get(sessionId)?.size === 0 &&
        !daemon.daemon['geometryController'].has(sessionId));

      const returning = await openPane();
      expect(returning.geometry[0]).toMatchObject({ control: 'adopt', owned: false,
        cols: original['cols'], rows: original['rows'] });
      const take = { type: 'resize', cols: 130, rows: 40, automatic: true, take: true,
        choiceRevision: returning.geometry[0]!['choiceRevision'] };
      returning.ws.send(JSON.stringify({ type: 'layout', layoutId: 8, eligible: true, real: false }));
      returning.ws.send(JSON.stringify({ ...take, layoutId: 1008, takeId: 1 }));
      await eventually(() => returning.geometry.some(frame => frame['refusedTakeId'] === 1));
      expect(returning.geometry.at(-1)).toMatchObject({ refusedTakeId: 1, staleLayoutId: true,
        owned: false, cols: original['cols'], rows: original['rows'] });
      returning.ws.send(JSON.stringify({ type: 'layout', layoutId: 9, eligible: true, real: false }));
      returning.ws.send(JSON.stringify({ ...take, layoutId: 9, takeId: 2,
        choiceRevision: returning.geometry.at(-1)!['choiceRevision'] }));
      await eventually(() => returning.geometry.some(frame => frame['acceptedTakeId'] === 2));
      expect(returning.geometry.at(-1)).toMatchObject({ acceptedTakeId: 2, control: 'yours', cols: 130, rows: 40 });
      expect((await api(daemon.port, daemon.token, `/sessions/${sessionId}/snapshot`)).body)
        .toMatchObject({ cols: 130, rows: 40 });
    } finally { driver.close(); }
  }), 120_000);

it('transfers a disconnected window to a live survivor before its continuity reconnect', () =>
  withDashboard(async ({ connect, openDocument, sessionId }) => {
    const owner = await connect('owner-window', 'i-first', true);
    await openDocument();
    const next = await connect('next-window', 'i-next', true);
    owner.ws.close();
    await eventually(() => next.states.at(-1)?.designated === next.pair && next.states.at(-1)?.assignments[next.pair]?.includes(sessionId) === true);
    await openDocument();
    const reconnected = await connect('owner-window', 'i-reconnected', true);
    expect(reconnected.states.at(-1)?.designated).toBe(next.pair);
    expect(reconnected.states.at(-1)?.assignments[reconnected.pair]).toEqual([]);
    expect(reconnected.states.at(-1)?.assignments[next.pair]).toEqual([sessionId]);
  }), 120_000);

it('designates a new document while the sole previous window is waiting to reconnect', () =>
  withDashboard(async ({ connect, openDocument, sessionId }) => {
    const owner = await connect('owner-window', 'i-first', true);
    owner.ws.close();
    await new Promise<void>(resolve => owner.ws.once('close', () => resolve()));
    await openDocument();
    const next = await connect('next-window', 'i-next', true);
    expect(next.states.at(-1)?.designated).toBe(next.pair);
    expect(next.states.at(-1)?.assignments[next.pair]).toEqual([sessionId]);
  }), 120_000);

it('compares the launching document with the registered window in constant time', () =>
  withDashboard(async ({ connect, openDocument, closedLaunch }) => {
    const owner = await connect('owner-window', 'i-first');
    await openDocument();
    const neighbour = await connect('next-window', 'i-next');
    const compared = vi.spyOn(auth, 'tokensEqual');
    try {
      expect((await closedLaunch(owner.pair)).status).toBe(409);
      expect(compared).toHaveBeenCalledWith(owner.ws.protocol, neighbour.ws.protocol);
    } finally { compared.mockRestore(); }
  }), 120_000);

it('compares the document proofs in constant time when offering and redirecting a grid', () =>
  withDashboard(async ({ sessionId, socket, connect, openDocument }) => {
    const owner = await connect('owner-window', 'i-first');
    const pane = socket(`/sessions/${sessionId}/stream`);
    const geometry: Record<string, unknown>[] = [];
    pane.on('message', (data: Buffer, binary) => {
      if (binary) return;
      const frame = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      if (frame.type === 'geometry') geometry.push(frame);
    });
    await eventually(() => geometry.length > 0);
    pane.send(JSON.stringify({ type: 'resize', cols: 90, rows: 30, take: true }));
    await eventually(() => geometry.at(-1)?.control === 'yours');
    await openDocument();
    const next = await connect('next-window', 'i-next');
    const compared = vi.spyOn(auth, 'tokensEqual');
    try {
      pane.send(JSON.stringify({ type: 'release-grid' }));
      await eventually(() => geometry.at(-1)?.dashboardTransferable === true);
      expect(compared).toHaveBeenCalledWith(owner.ws.protocol, pane.protocol);
      compared.mockClear();
      next.ws.send(JSON.stringify({ type: 'window-move', session: sessionId, source: owner.pair, target: next.pair }));
      await eventually(() => geometry.at(-1)?.dashboardTransferable === false);
      expect(compared).toHaveBeenCalledWith(owner.ws.protocol, next.ws.protocol);
    } finally { compared.mockRestore(); }
  }), 120_000);

it('accepts moves only from the recorded owner and reassigns a closed window', () =>
  withDashboard(async ({ connect, sessionId, closedLaunch }) => {
    const first = await connect('first-window', 'i-first');
    expect(first.states.at(-1)).toMatchObject({ designated: first.pair,
      assignments: { [first.pair]: [sessionId] } });
    const second = await connect('second-window', 'i-second');
    await eventually(() => first.states.at(-1)?.windows.length === 2, 10_000);
    expect(second.states.at(-1)?.assignments[second.pair] ?? []).toEqual([]);

    second.ws.send(JSON.stringify({ type: 'window-move', session: sessionId,
      source: first.pair, target: second.pair }));
    await eventually(() => second.states.at(-1)?.assignments[second.pair]?.includes(sessionId) === true, 10_000);
    expect(second.states.at(-1)?.assignments[first.pair]).toEqual([]);

    const before = first.states.length;
    first.ws.send(JSON.stringify({ type: 'window-move', session: sessionId,
      source: first.pair, target: first.pair }));
    first.ws.send(JSON.stringify({ type: 'window-focus' }));
    await eventually(() => first.states.length > before, 10_000);
    expect(first.states.at(-1)?.assignments[second.pair]).toEqual([sessionId]);

    const third = await connect('third-window', 'i-third');
    await eventually(() => first.states.at(-1)?.windows.length === 3, 10_000);
    const thirdPartyMove = first.states.length;
    third.ws.send(JSON.stringify({ type: 'window-move', session: sessionId,
      source: second.pair, target: first.pair }));
    third.ws.send(JSON.stringify({ type: 'window-focus' }));
    await eventually(() => first.states.length > thirdPartyMove, 10_000);
    expect(first.states.at(-1)?.assignments[second.pair]).toEqual([sessionId]);
    second.ws.send(JSON.stringify({ type: 'window-designate' }));
    await eventually(() => first.states.at(-1)?.designated === second.pair, 10_000);
    const focusedAt = first.states.length;
    first.ws.send(JSON.stringify({ type: 'window-focus' }));
    await eventually(() => first.states.length > focusedAt, 10_000);
    second.ws.close();
    await eventually(() => first.states.at(-1)?.windows.length === 2, 10_000);
    expect(first.states.at(-1)).toMatchObject({ designated: first.pair,
      assignments: { [first.pair]: [sessionId] } });
    expect(first.states.at(-1)?.assignments[second.pair]).toBeUndefined();
    expect(first.states.at(-1)?.assignments[third.pair] ?? []).toEqual([]);
    expect((await closedLaunch(second.pair)).status).toBe(409);
  }), 120_000);

it('removes the previous credential before assigning the replacement window', () =>
  withDashboard(async ({ authorise, connect, sessionId }) => {
    const old = await connect('old-window', 'i-old');
    await authorise();
    const next = await connect('next-window', 'i-next');
    expect(next.states.at(-1)).toMatchObject({ windows: [next.pair], designated: next.pair,
      assignments: { [next.pair]: [sessionId] } });
    await eventually(() => old.ws.readyState === WebSocket.CLOSED);
  }), 120_000);

it('retires a disconnected registration when a new bootstrap credential is redeemed', () =>
  withDashboard(async ({ authorise, connect, sessionId }) => {
    const old = await connect('old-window', 'i-old', true);
    old.ws.close();
    await new Promise<void>(resolve => old.ws.once('close', () => resolve()));
    await authorise();
    const next = await connect('next-window', 'i-next', true);
    expect(next.states.at(-1)).toMatchObject({ windows: [next.pair], designated: next.pair,
      assignments: { [next.pair]: [sessionId] }, layout: { windows: [{ id: 'next-window' }] } });
  }), 120_000);

it('keeps all twelve documents connected and their panes assigned as windows open', () =>
  withDashboard(async ({ openDocument, connect, sessionId }) => {
    const first = await connect('first-window', 'i-first');
    const peers = [first];
    for (let index = 2; index <= 12; index++) {
      await openDocument();
      const peer = await connect(`window-${index}`, `instance-${index}`);
      peers.push(peer);
      expect(peer.states.at(-1)).toMatchObject({ windows: peers.map(p => p.pair),
        designated: first.pair, assignments: { [first.pair]: [sessionId] } });
    }
    expect(peers.every(peer => peer.ws.readyState === WebSocket.OPEN)).toBe(true);
  }), 120_000);

it('keeps the original window and its session through repeated reloads of a neighbour', () =>
  withDashboard(async ({ openDocument, connect, sessionId }) => {
    const first = await connect('first-window', 'i-first');
    for (let index = 0; index < 10; index++) {
      await openDocument();
      const neighbour = await connect('second-window', `instance-${index}`);
      expect(neighbour.states.at(-1)).toMatchObject({ windows: [first.pair, neighbour.pair],
        designated: first.pair, assignments: { [first.pair]: [sessionId] } });
      neighbour.ws.close();
      await eventually(() => first.states.at(-1)?.windows.length === 1);
    }
  }), 120_000);

it('prefers the focused survivor to a later background registration', () =>
  withDashboard(async ({ connect }) => {
    const designated = await connect('first-window', 'i-first');
    const focused = await connect('focused-window', 'i-focused');
    const count = focused.states.length;
    focused.ws.send(JSON.stringify({ type: 'window-focus' }));
    await eventually(() => focused.states.length > count);
    await connect('background-window', 'i-background');
    designated.ws.close();
    await eventually(() => focused.states.at(-1)?.windows.includes(designated.pair) === false);
    expect(focused.states.at(-1)?.designated).toBe(focused.pair);
  }), 120_000);

it.for(['offline', 'online'])('elects the last focused survivor when its focus was %s', { timeout: 120_000 }, (last) =>
  withDashboard(async ({ connect, openDocument, sessionId }) => {
    // All reported times are in the past, so the receipt-time cap cannot reorder them.
    const base = Date.now() - 1000;
    const primary = await connect('primary-window', 'i-primary', true, base + 50);
    await openDocument();
    const online = await connect('online-window', 'i-online', true, base + 20);
    await openDocument();
    const offline = await connect('offline-window', 'i-offline', true, base + 10);
    await eventually(() => online.states.at(-1)?.windows.includes(offline.pair) === true);
    offline.ws.close();
    await eventually(() => online.states.at(-1)?.windows.includes(offline.pair) === false);
    if (last === 'online') {
      const before = online.states.length;
      online.ws.send(JSON.stringify({ type: 'window-focus', focusedAt: base + 40 }));
      await eventually(() => online.states.length > before);
    }
    // Reuse B's document proof but give its new feed a fresh registration.
    const reconnected = await connect('offline-window', 'i-reconnected', true, base + 30);
    expect(reconnected.states.at(-1)?.designated).toBe(primary.pair);
    primary.ws.close();
    const winner = last === 'offline' ? reconnected : online;
    const other = last === 'offline' ? online : reconnected;
    await eventually(() => winner.states.at(-1)?.windows.length === 2 &&
      winner.states.at(-1)?.windows.includes(reconnected.pair) === true);
    expect(winner.states.at(-1)).toMatchObject({ designated: winner.pair,
      assignments: { [winner.pair]: [sessionId], [other.pair]: [] } });
  }));

it('acknowledges an append when the requested anchor is absent', () =>
  withDashboard(async ({ connect, sessionId }) => {
    const source = await connect('first-window', 'i-first');
    const target = await connect('second-window', 'i-second');
    target.ws.send(JSON.stringify({ type: 'window-move', source: source.pair, target: target.pair,
      session: sessionId, before: 'departed-pane' }));
    await eventually(() => target.states.at(-1)?.assignments[target.pair]?.includes(sessionId) === true);
    expect(target.states.at(-1)?.move).toEqual({ target: target.pair, session: sessionId });
  }), 120_000);

it('records a covered grant-bound reply and keeps its intended display through two replays', async () => {
  const home = makeTempHome('shellpuppet-window-placement-');
  const initial = { position: { x: 50, y: 70 }, size: { width: 800, height: 500 }, state: 'normal',
    display: { width: 1600, height: 900, availLeft: 0, availTop: 0, availWidth: 1600, availHeight: 840 } };
  const placement = { ...initial, position: { x: -1350, y: 100 }, display: { ...initial.display, availLeft: -1600 } };
  writePrivateRecord(join(home, 'dashboard-layout.json'), { version: 2, outgoingInstanceId: randomUUID(),
    savedAt: new Date().toISOString(), restorePending: true, newSessionsWindow: 'w-restore', parked: [],
    windows: [{ id: 'w-restore', entries: [], placement }] });
  try {
    for (let attempt = 0; attempt < 2; ++attempt) {
      const urls: string[] = [];
      const td = await startTestDaemon({ home, launcher: url => {
        urls.push(url);
        return Promise.resolve({ launched: true, mode: 'isolated-app' as const });
      } });
      let socket: WebSocket | undefined;
      try {
        await eventually(() => urls.length === 1);
        const url = new URL(urls[0]!);
        const grant = await navigation(td.port, url.pathname + url.search, 'none');
        const cookie = grant.headers['set-cookie']![0]!.split(';')[0]!;
        const next = new URL(grant.headers.location!, url);
        const page = await navigation(td.port, next.pathname + next.search, 'same-origin', cookie);
        const proof = /<meta name="sp-csrf" content="([^"]+)">/.exec(page.body)![1]!;
        const ws = new WebSocket(`ws://127.0.0.1:${td.port}/dashboard/events`, ['sp-csrf.' + proof], { headers: {
          cookie, origin: `http://127.0.0.1:${td.port}`, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'websocket',
        } });
        socket = ws;
        const commands: { op: string; bounds?: object }[] = [];
        ws.on('message', raw => {
          const frame = JSON.parse(Buffer.from(raw as Buffer).toString('utf8')) as {
            type: string; op: string; operationId: string; bounds?: { x: number; y: number };
          };
          if (frame.type !== 'window-place') return;
          commands.push(frame);
          if (frame.op === 'end') return;
          ws.send(JSON.stringify({ type: 'window-placement', placement: initial }));
          ws.send(JSON.stringify({ type: 'window-place-result', operationId: frame.operationId, outcome: 'ready',
            placement: frame.op === 'observe' ? { ...initial, position: { x: 250, y: 100 } } : initial }));
        });
        await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
        ws.send(JSON.stringify({ type: 'window-register', id: 'w-restore', instance: 'i-restore', canPlace: true }));
        await eventually(() => commands.some(c => c.op === 'end'));
        expect(commands.map(c => c.op)).toEqual(['identify', 'fit', 'observe', 'end']);
        expect(commands[1]?.bounds).toEqual({ x: 250, y: 100, width: 800, height: 500 });
        const layout = await api(td.port, td.token, '/dashboard/layout');
        // Like a covered document this socket sends no passive update after 'end'.
        expect(layout.body['windows']).toMatchObject([{ id: 'w-restore', placementResult: 'Used browser placement on the current display.',
          placementObservedAt: expect.any(String) as unknown, placement: { ...initial, position: { x: 250, y: 100 } } }]);
        await td.daemon.stop({ restart: true, reopenDashboards: true });
        const saved = parseDashboardLayout(readFileSync(join(home, 'dashboard-layout.json'), 'utf8'));
        expect(saved.windows[0]?.placement).toEqual(placement);
      } finally { socket?.terminate(); await td.daemon.stop(); }
    }
  } finally { removeTempHome(home); }
}, 120_000);
