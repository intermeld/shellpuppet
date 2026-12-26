import { randomUUID } from 'node:crypto';
import { readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as http from 'node:http';
import WebSocket from 'ws';
import { expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createAuditor } from '../../src/daemon/audit.js';
import { parseDaemonConfig } from '../../src/daemon/config.js';
import { parseDashboardLayout, type DashboardPredecessor, type SavedDashboardLayout } from '../../src/daemon/dashboardLayout.js';
import { api, eventually, makeTempHome, outsideSessionEnv, removeTempHome, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';

type WindowRow = { id: string; state: string; sessions: string[]; entries: Record<string, unknown>[];
  awaitingRelaunch?: string[]; awaitingRelaunchKeys?: string[]; placement: unknown };
type Layout = { daemonInstanceId: string; revision: number; newSessionsWindow: string | null; windows: WindowRow[]; restoreWarnings: string[] };
type Peer = { ws: WebSocket; id: string; instance: string; cookie: string; proof: string; frames: Record<string, unknown>[] };

async function read(td: TestDaemon): Promise<Layout> {
  const result = await api(td.port, td.token, '/dashboard/layout');
  expect(result.status).toBe(200);
  return result.body as unknown as Layout;
}

async function change(td: TestDaemon, fields: Record<string, unknown>, layout?: Layout) {
  const current = layout ?? await read(td);
  return api(td.port, td.token, '/dashboard/layout', { method: 'POST', body: { ...fields,
    operationId: randomUUID(), daemonInstanceId: current.daemonInstanceId, expectedRevision: current.revision } });
}

const navigationHeaders = (cookie?: string) => ({ 'sec-fetch-site': cookie ? 'same-origin' : 'none',
  'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', ...(cookie ? { cookie } : {}) });

function navigate(url: string | URL, cookie?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { headers: navigationHeaders(cookie) }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
  });
}

async function connect(td: TestDaemon, url: string, cookie?: string, ordinaryId?: string): Promise<Peer> {
  const grant = await navigate(url, cookie);
  expect(grant.status).toBe(303);
  const nextCookie = grant.headers['set-cookie']?.[0]?.split(';')[0] ?? '';
  const pageUrl = new URL(grant.headers.location!, url);
  const id = pageUrl.searchParams.get('window') ?? ordinaryId!;
  const document = (await navigate(pageUrl, nextCookie)).body;
  const proof = /<meta name="sp-csrf" content="([^"]+)">/.exec(document)?.[1];
  expect(proof).toBeTruthy();
  const instance = `i-${randomUUID().replaceAll('-', '')}`;
  const ws = new WebSocket(`ws://127.0.0.1:${td.port}/dashboard/events`, [`sp-csrf.${proof}`], { headers: {
    cookie: nextCookie, origin: `http://127.0.0.1:${td.port}`, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'websocket',
  } });
  const frames: Record<string, unknown>[] = [];
  ws.on('message', raw => {
    const bytes = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as Buffer);
    frames.push(JSON.parse(bytes.toString('utf8')) as Record<string, unknown>);
  });
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({ type: 'window-register', id, instance }));
  await eventually(() => frames.some(frame => frame.type === 'window-state'));
  return { ws, id, instance, cookie: nextCookie, proof: proof!, frames };
}

async function start(td: TestDaemon, label: string): Promise<string> {
  const response = await api(td.port, td.token, '/sessions', { body: { command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'], label, shell: false, openViewer: false } });
  expect(response.status).toBe(200);
  return String(response.body['id']);
}

it('reads, changes and restores the ordered layout through authenticated clients and a mock browser', async () => {
  const home = makeTempHome('shellpuppet-layout-');
  const urls: string[] = [];
  const peers: Peer[] = [];
  const options = { home, audit: createAuditor(home), launcher: (url: string) => {
    urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app' as const });
  } };
  let td = await startTestDaemon(options);
  try {
    const s1 = await start(td, 'first');
    const s2 = await start(td, 'second');
    const s3 = await start(td, 'third');
    expect((await api(td.port, td.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
    const first = await connect(td, urls.at(-1)!, undefined, 'w-first'); peers.push(first);
    const layoutUrl = `http://127.0.0.1:${td.port}/dashboard/layout`;
    expect((await fetch(layoutUrl)).status).toBe(401);
    const cookieHeaders = { cookie: first.cookie, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' };
    expect((await fetch(layoutUrl, { headers: cookieHeaders })).status).toBe(403);
    expect((await fetch(layoutUrl, { headers: { ...cookieHeaders, 'x-shellpuppet-csrf': first.proof } })).status).toBe(200);
    const open = await change(td, { op: 'open' });
    expect(open.status).toBe(202);
    await eventually(() => urls.length === 2);
    const second = await connect(td, urls.at(-1)!, first.cookie); peers.push(second);
    expect(first.ws.readyState).toBe(WebSocket.OPEN);
    expect((await read(td)).windows.map(window => window.sessions)).toEqual([[s1, s2, s3], []]);
    expect((await change(td, { op: 'add', window: second.id, session: s2 })).status).toBe(200);
    expect((await change(td, { op: 'reorder', window: first.id, session: s3, before: s1 })).status).toBe(200);
    expect((await change(td, { op: 'designate', window: second.id })).status).toBe(200);
    expect((await change(td, { op: 'remove', window: first.id, session: s1 })).status).toBe(200);
    expect((await read(td)).windows.map(window => window.sessions)).toEqual([[s3], [s2, s1]]);
    const dedupLayout = await read(td);
    const dedup = { op: 'designate', window: second.id, daemonInstanceId: dedupLayout.daemonInstanceId,
      expectedRevision: dedupLayout.revision, operationId: randomUUID() };
    expect((await api(td.port, td.token, '/dashboard/layout', { body: dedup })).status).toBe(200);
    expect((await api(td.port, td.token, '/dashboard/layout', { body: dedup })).status).toBe(200);
    expect((await api(td.port, td.token, '/dashboard/layout', { body: { ...dedup, window: first.id } })).status).toBe(409);
    const stale = await read(td);
    first.ws.send(JSON.stringify({ type: 'window-designate', gesture: 1 }));
    await eventually(async () => (await read(td)).newSessionsWindow === first.id);
    expect((await change(td, { op: 'designate', window: second.id }, stale)).status).toBe(409);
    const close = await change(td, { op: 'close', window: second.id });
    expect(close.status).toBe(202);
    first.ws.send(JSON.stringify({ type: 'window-designate', gesture: 2 }));
    const operationId = String(close.body['operationId']);
    await eventually(async () => (await api(td.port, td.token, `/dashboard/layout?operation=${operationId}`)).body['outcome'] === 'cancelled');
    second.ws.send(JSON.stringify({ type: 'window-command-result', operationId, outcome: 'closing' }));
    expect((await read(td)).windows.length).toBe(2);
    const cancelled = await change(td, { op: 'open' });
    await eventually(() => urls.length === 3);
    first.ws.send(JSON.stringify({ type: 'window-person', gesture: 3 }));
    await eventually(async () => (await api(td.port, td.token, `/dashboard/layout?operation=${String(cancelled.body['operationId'])}`)).body['outcome'] === 'cancelled');
    expect((await navigate(urls[2]!, first.cookie)).status).toBe(200);
    expect((await read(td)).windows.length).toBe(2);
    expect((await change(td, { op: 'open' })).status).toBe(202);
    await eventually(() => urls.length === 4);
    const third = await connect(td, urls[3]!, first.cookie); peers.push(third);
    const prepareClose = async (peer: Peer) => {
      const closing = await change(td, { op: 'close', window: peer.id });
      const id = String(closing.body['operationId']);
      await eventually(() => peer.frames.some(frame => frame.type === 'window-command' && frame.op === 'prepare-close' && frame.operationId === id));
      peer.ws.send(JSON.stringify({ type: 'window-command-result', operationId: id, outcome: 'ready' }));
      await eventually(() => peer.frames.some(frame => frame.type === 'window-command' && frame.op === 'close' && frame.operationId === id));
      return id;
    };
    const lateCloseId = await prepareClose(third);
    first.ws.send(JSON.stringify({ type: 'window-person', gesture: 4 }));
    await eventually(async () => (await api(td.port, td.token, `/dashboard/layout?operation=${lateCloseId}`)).body['outcome'] === 'cancelled');
    third.ws.send(JSON.stringify({ type: 'window-command-result', operationId: lateCloseId, outcome: 'closing' }));
    third.ws.close();
    await eventually(() => urls.length === 5);
    const recovered = await connect(td, urls[4]!, first.cookie); peers.push(recovered);
    expect(recovered.id).toBe(third.id);
    const closeId = await prepareClose(recovered);
    recovered.ws.send(JSON.stringify({ type: 'window-command-result', operationId: closeId, outcome: 'closing' }));
    recovered.ws.close();
    await eventually(async () => (await api(td.port, td.token, `/dashboard/layout?operation=${closeId}`)).body['outcome'] === 'applied');
    expect((await read(td)).windows.length).toBe(2);
    const placement = { position: { x: -1000, y: 24 }, display: null };
    second.ws.send(JSON.stringify({ type: 'window-placement', placement }));
    await eventually(async () => JSON.stringify((await read(td)).windows[1]?.placement) === JSON.stringify(placement));
    expect((await api(td.port, td.token, '/daemon/shutdown', { method: 'POST', body: { restart: true, reopenDashboards: true } })).status).toBe(409);
    expect((await api(td.port, td.token, '/daemon/shutdown', { method: 'POST', body: { force: true, restart: true, reopenDashboards: true } })).status).toBe(200);
    await td.daemon.stop();
    const saved = parseDashboardLayout(readFileSync(join(home, 'dashboard-layout.json'), 'utf8'));
    if (process.platform !== 'win32') expect(statSync(join(home, 'dashboard-layout.json')).mode & 0o777).toBe(0o600);
    expect(saved.windows.map(window => window.entries.map(entry => entry.previousSessionId))).toEqual([[s3], [s2, s1]]);
    expect(saved.restorePending).toBe(true);
    expect(saved.windows[1]?.placement).toEqual(placement);
    // The owner may create an empty window in the file while the daemon is stopped.
    saved.windows.push({ id: 'w-empty', entries: [], placement: null });
    writeFileSync(join(home, 'dashboard-layout.json'), JSON.stringify(saved));
    urls.length = 0;
    td = await startTestDaemon(options);
    await eventually(() => urls.length === 1);
    const restoredFirst = await connect(td, urls[0]!); peers.push(restoredFirst);
    await eventually(() => urls.length === 2);
    const restoredSecond = await connect(td, urls[1]!, restoredFirst.cookie); peers.push(restoredSecond);
    await eventually(() => urls.length === 3);
    const restoredEmpty = await connect(td, urls[2]!, restoredFirst.cookie); peers.push(restoredEmpty);
    expect([restoredFirst.id, restoredSecond.id]).toEqual([first.id, second.id]);
    expect(restoredEmpty.id).toBe('w-empty');
    expect((await read(td)).windows.map(window => window.sessions)).toEqual([[], [], []]);
    expect((await read(td)).newSessionsWindow).toBe(first.id);
    const r1 = await start(td, 'first');
    const r2 = await start(td, 'second');
    const r3 = await start(td, 'third');
    expect((await read(td)).windows.map(window => window.sessions)).toEqual([[r3], [r2, r1], []]);
    expect(parseDashboardLayout(readFileSync(join(home, 'dashboard-layout.json'), 'utf8')).restorePending).toBe(false);
    const audit = readFileSync(join(home, 'audit.log'), 'utf8');
    expect(audit).toContain('dashboard-layout-match');
    expect(audit).toContain('person-changed-layout');
    expect(audit).not.toContain('sp_dash=');
    await td.daemon.stop();
    urls.length = 0;
    td = await startTestDaemon(options);
    expect((await read(td)).windows).toEqual([]);
    expect(urls).toEqual([]);
    await td.daemon.stop();
    // An invalid offline edit fails as a whole, with no browser replay.
    writeFileSync(join(home, 'dashboard-layout.json'), JSON.stringify({ ...saved, restorePending: true,
      windows: [...saved.windows, saved.windows[0]] }));
    td = await startTestDaemon(options);
    expect((await read(td)).windows).toEqual([]);
    expect((await read(td)).restoreWarnings).toContain('Could not read dashboard-layout.json.');
    expect(urls).toEqual([]);
  } finally {
    for (const peer of peers) peer.ws.terminate();
    await td.stop();
    removeTempHome(home);
  }
}, 240_000);

it('exposes layout through the CLI and MCP and reads the saved record without starting a daemon', async () => {
  const home = makeTempHome('shellpuppet-layout-clients-');
  const urls: string[] = [];
  const peers: Peer[] = [];
  const td = await startTestDaemon({ home, audit: createAuditor(home), launcher: url => {
    urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app' as const });
  } });
  const env = outsideSessionEnv(home);
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [join(repoRoot, 'dist', 'cli', 'index.js'), ...args], { env });
  const client = new Client({ name: 'layout-test', version: '1' });
  try {
    expect(JSON.parse((await cli('dashboard', 'layout', '--json')).stdout)).toMatchObject({ windows: [], revision: 0 });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(repoRoot, 'dist', 'mcp', 'index.js')],
      env }));
    const layoutResponse = await client.callTool({ name: 'dashboard_layout', arguments: {} });
    expect(JSON.stringify(layoutResponse)).toContain('newSessionsWindow');
    expect(JSON.parse((await cli('dashboard', 'open', '--json')).stdout)).toMatchObject({ outcome: 'pending' });
    await eventually(() => urls.length === 1);
    const first = await connect(td, urls[0]!); peers.push(first);
    const session = await start(td, 'client-worker');
    const layout = await read(td);
    const opened = await client.callTool({ name: 'dashboard_change', arguments: { op: 'open',
      daemonInstanceId: layout.daemonInstanceId, expectedRevision: layout.revision } });
    expect(opened.isError).not.toBe(true);
    expect(JSON.stringify(opened)).toContain('pending');
    await eventually(() => urls.length === 2);
    const second = await connect(td, urls[1]!, first.cookie); peers.push(second);
    expect(JSON.parse((await cli('dashboard', 'add', second.id, session, '--json')).stdout)).toMatchObject({ outcome: 'applied' });
    expect((await read(td)).windows.map(window => window.sessions)).toEqual([[], [session]]);
    const audit = readFileSync(join(home, 'audit.log'), 'utf8');
    expect(audit).toContain('"actor":"cli","action":"dashboard-add","credential":"client"');
    expect(audit).toContain('"actor":"mcp:layout-test","action":"dashboard-open","credential":"client"');
    await client.close();
    await td.daemon.stop();
    const saved = JSON.parse((await cli('dashboard', 'layout', '--saved', '--json')).stdout) as { restorePending: boolean; windows: unknown[] };
    expect(saved.restorePending).toBe(false);
    expect(saved.windows).toHaveLength(2);
    const privateRecord = parseDashboardLayout(JSON.stringify(saved));
    expect(privateRecord.windows[1]?.entries[0]).toHaveProperty('folder');
    expect(privateRecord.windows[1]?.entries[0]).toHaveProperty('resumeId');
    expect(JSON.stringify(saved)).not.toContain('labelExplicit');
    const publicRecord = JSON.parse((await cli('dashboard', 'layout', '--saved')).stdout) as { windows: { entries: Record<string, unknown>[] }[] };
    expect(publicRecord.windows[1]?.entries[0]).not.toHaveProperty('folder');
    expect(publicRecord.windows[1]?.entries[0]).not.toHaveProperty('resumeId');
    expect(publicRecord.windows[1]?.entries[0]).not.toHaveProperty('agent');
    expect(JSON.parse((await cli('daemon', 'status', '--json')).stdout)).toMatchObject({ running: false });
  } finally { for (const peer of peers) peer.ws.terminate(); await client.close(); await td.stop(); removeTempHome(home); }
}, 240_000);

type PlacesPeer = Peer & { pair: string };

function placesOpen(td: TestDaemon, cookie: string, proof: string, id: string): Promise<PlacesPeer> {
  const instance = `i-${randomUUID().replaceAll('-', '')}`;
  const ws = new WebSocket(`ws://127.0.0.1:${td.port}/dashboard/events`, [`sp-csrf.${proof}`], { headers: {
    cookie, origin: `http://127.0.0.1:${td.port}`, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'websocket',
  } });
  const frames: Record<string, unknown>[] = [];
  ws.on('message', raw => {
    const bytes = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as Buffer);
    frames.push(JSON.parse(bytes.toString('utf8')) as Record<string, unknown>);
  });
  return new Promise<PlacesPeer>((resolve, reject) => {
    ws.once('open', () => {
      ws.send(JSON.stringify({ type: 'window-register', id, instance, continuity: true }));
      eventually(() => frames.some(frame => frame.type === 'window-state')).then(() => resolve({
        ws, id, instance, cookie, proof, frames, pair: JSON.stringify([id, instance]),
      }), reject);
    });
    ws.once('error', reject);
  });
}

async function placesConnect(td: TestDaemon, url: string, cookie?: string, ordinaryId?: string): Promise<PlacesPeer> {
  const grant = await navigate(url, cookie);
  expect(grant.status).toBe(303);
  const nextCookie = grant.headers['set-cookie']?.[0]?.split(';')[0] ?? '';
  const pageUrl = new URL(grant.headers.location!, url);
  const id = pageUrl.searchParams.get('window') ?? ordinaryId!;
  const document = (await navigate(pageUrl, nextCookie)).body;
  const proof = /<meta name="sp-csrf" content="([^"]+)">/.exec(document)?.[1];
  expect(proof).toBeTruthy();
  return placesOpen(td, nextCookie, proof!, id);
}

async function placesReload(td: TestDaemon, peer: PlacesPeer): Promise<PlacesPeer> {
  peer.ws.close();
  await eventually(async () => (await read(td)).windows.find(window => window.id === peer.id)?.state === 'disconnected');
  const page = await navigate(`http://127.0.0.1:${td.port}/dashboard`, peer.cookie);
  const proof = /<meta name="sp-csrf" content="([^"]+)">/.exec(page.body)?.[1];
  expect(proof).toBeTruthy();
  return placesOpen(td, peer.cookie, proof!, peer.id);
}

async function placesLaunch(td: TestDaemon, peer: Peer, body: Record<string, unknown>): Promise<string> {
  const result = await api(td.port, null, '/dashboard/launch', { headers: {
    cookie: peer.cookie, 'x-shellpuppet-csrf': peer.proof, origin: `http://127.0.0.1:${td.port}`,
    'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty',
  }, body });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return String(result.body['id']);
}

async function placesCloseSessions(td: TestDaemon, ids: string[]): Promise<void> {
  writeFileSync(join(td.home, 'stop-session'), 'stop');
  await eventually(async () => {
    const listed = await api(td.port, td.token, '/sessions');
    const sessions = listed.body['sessions'] as { id: string; exited?: boolean }[] | undefined;
    return ids.every(id => sessions?.find(session => session.id === id)?.exited === true);
  });
  unlinkSync(join(td.home, 'stop-session'));
}

function placesProfile(home: string) {
  const script = join(home, 'session.cjs');
  writeFileSync(script, "const fs = require('node:fs'); const path = require('node:path'); " +
    "const stop = path.join(__dirname, 'stop-session'); " +
    'setInterval(() => { if (fs.existsSync(stop)) process.exit(0); }, 25);');
  const { config, problems } = parseDaemonConfig({ launcher: { profiles: [{
    name: 'worker', command: process.execPath, args: [script], cwd: home, shell: false,
    agent: 'codex', resume: ['--resume', '{id}'],
  }] } });
  expect(problems).toEqual([]);
  return config.launcher;
}

function placesOptions(home: string, launchProfiles: ReturnType<typeof placesProfile>, urls: string[]) {
  return { home, audit: createAuditor(home), launchProfiles, launcher: (url: string) => {
    urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app' as const });
  } };
}

async function placesRestored(td: TestDaemon, urls: string[], count: number, peers: PlacesPeer[]): Promise<void> {
  for (let index = 0; index < count; index++) {
    await eventually(() => urls.length === index + 1);
    const cookie = index === 0 ? undefined : peers[0]!.cookie;
    peers.push(await placesConnect(td, urls[index]!, cookie));
  }
}

async function placesShutdown(td: TestDaemon): Promise<void> {
  const response = await api(td.port, td.token, '/daemon/shutdown', { body: { force: true, restart: true, reopenDashboards: true } });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  await td.daemon.stop();
}

const placesSlot = (home: string, previousSessionId: string, fromInstanceId: string,
  overrides: Partial<DashboardPredecessor> = {}): DashboardPredecessor => ({
  previousSessionId, fromInstanceId, name: null, label: 'alpha', labelExplicit: true,
  profile: 'worker', agent: 'codex', folder: home, resumeId: null, wasLive: false, ...overrides,
});

const placesPublic = (slot: DashboardPredecessor) => ({
  previousSessionId: slot.previousSessionId, fromInstanceId: slot.fromInstanceId,
  name: slot.name, label: slot.label, profile: slot.profile, wasLive: slot.wasLive,
});

function placesSaved(home: string, outgoingInstanceId: string, windows: { id: string; entries: DashboardPredecessor[] }[],
  newSessionsWindow: string | null): void {
  const record: SavedDashboardLayout = {
    version: 1, outgoingInstanceId, savedAt: new Date().toISOString(), restorePending: true, newSessionsWindow,
    windows: windows.map(window => ({ ...window, placement: null })), parked: [],
  };
  writeFileSync(join(home, 'dashboard-layout.json'), JSON.stringify(record));
}

it('returns a closed session by resume id to its saved place after a planned restart', async () => {
  const home = makeTempHome('shellpuppet-places-resume-');
  const urls: string[] = [];
  const options = placesOptions(home, placesProfile(home), urls);
  const peers: Peer[] = [];
  let td = await startTestDaemon(options);
  try {
    expect((await api(td.port, td.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
    const first = await placesConnect(td, urls.at(-1)!, undefined, 'w-one'); peers.push(first);
    expect((await change(td, { op: 'open' })).status).toBe(202);
    await eventually(() => urls.length === 2);
    const second = await placesConnect(td, urls.at(-1)!, first.cookie); peers.push(second);
    expect((await change(td, { op: 'designate', window: second.id })).status).toBe(200);
    const s1 = await placesLaunch(td, first, { profile: 'worker', name: 'alpha', resumeId: 'thread-1', window: first.pair });
    expect((await read(td)).windows.map(window => window.sessions)).toEqual([[s1], []]);
    await placesCloseSessions(td, [s1]);
    const stoppedInstance = (await read(td)).daemonInstanceId;
    await placesShutdown(td);
    const saved = parseDashboardLayout(readFileSync(join(home, 'dashboard-layout.json'), 'utf8'));
    expect(saved.windows[0]?.entries).toEqual([expect.objectContaining({ previousSessionId: s1, fromInstanceId: stoppedInstance, wasLive: false })]);
    urls.length = 0;
    td = await startTestDaemon(options);
    const restored: PlacesPeer[] = [];
    await placesRestored(td, urls, 2, restored); peers.push(...restored);
    expect(restored.map(peer => peer.id)).toEqual(['w-one', second.id]);
    const reopened = await read(td);
    expect(reopened.newSessionsWindow).toBe(second.id);
    expect(reopened.windows[0]?.awaitingRelaunch).toEqual(['alpha']);
    const s2 = await placesLaunch(td, restored[0]!, { profile: 'worker', name: 'renamed', resumeId: 'thread-1' });
    const after = await read(td);
    expect(after.windows.map(window => window.sessions)).toEqual([[s2], []]);
    expect(after.windows[0]?.entries).toEqual([{ sessionId: s2 }]);
    expect(after.windows[0]?.awaitingRelaunch).toEqual([]);
  } finally {
    for (const peer of peers) peer.ws.terminate();
    await td.daemon.stop();
    removeTempHome(home);
  }
}, 240_000);

it('restores closed sessions by label and exact address in different orders across three restarts', async () => {
  const home = makeTempHome('shellpuppet-places-label-');
  const urls: string[] = [];
  const options = placesOptions(home, placesProfile(home), urls);
  const peers: Peer[] = [];
  let td = await startTestDaemon(options);
  try {
    expect((await api(td.port, td.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
    const first = await placesConnect(td, urls.at(-1)!, undefined, 'w-one'); peers.push(first);
    expect((await change(td, { op: 'open' })).status).toBe(202);
    await eventually(() => urls.length === 2);
    const second = await placesConnect(td, urls.at(-1)!, first.cookie); peers.push(second);
    expect((await change(td, { op: 'open' })).status).toBe(202);
    await eventually(() => urls.length === 3);
    const third = await placesConnect(td, urls.at(-1)!, first.cookie); peers.push(third);
    expect((await change(td, { op: 'designate', window: third.id })).status).toBe(200);
    let gamma = await placesLaunch(td, first, { profile: 'worker', name: 'gamma', window: first.pair });
    let delta = await placesLaunch(td, second, { profile: 'worker', name: 'delta', window: second.pair });
    let alpha = await placesLaunch(td, first, { profile: 'worker', name: 'alpha', window: first.pair });
    const orders = [['alpha', 'delta', 'gamma'], ['delta', 'gamma', 'alpha'], ['gamma', 'alpha', 'delta']];
    for (const [round, order] of orders.entries()) {
      await placesCloseSessions(td, [gamma, delta, alpha]);
      await placesShutdown(td);
      const saved = parseDashboardLayout(readFileSync(join(home, 'dashboard-layout.json'), 'utf8'));
      expect(saved.windows.map(w => w.entries.map(e => e.previousSessionId))).toEqual([[gamma, alpha], [delta], []]);
      expect(saved.windows.flatMap(w => w.entries).every(e => !e.wasLive)).toBe(true);
      urls.length = 0;
      td = await startTestDaemon(options);
      const restored: PlacesPeer[] = [];
      await placesRestored(td, urls, 3, restored);
      peers.push(...restored);
      expect(restored.map(peer => peer.id)).toEqual(['w-one', second.id, third.id]);
      expect((await read(td)).windows.map(w => w.awaitingRelaunch)).toEqual([['gamma', 'alpha'], ['delta'], []]);
      for (const name of order) {
        const exact = name === 'delta' && round === orders.length - 1;
        const id = await placesLaunch(td, restored[2]!, { profile: 'worker', name: exact ? 'renamed' : name,
          ...(exact ? { previousSessionId: delta, previousInstanceId: saved.outgoingInstanceId } : {}) });
        if (name === 'gamma') gamma = id;
        else if (name === 'delta') delta = id;
        else alpha = id;
      }
      const after = await read(td);
      expect(after.windows.map(w => w.sessions)).toEqual([[gamma, alpha], [delta], []]);
      expect(after.windows.map(w => w.awaitingRelaunch)).toEqual([[], [], []]);
    }
  } finally {
    for (const peer of peers) peer.ws.terminate();
    await td.daemon.stop();
    removeTempHome(home);
  }
}, 450_000);

it('restores chosen names after clean closes across three restarts, with resume ids', async () => {
  const home = makeTempHome('shellpuppet-places-resume-order-');
  const urls: string[] = [];
  const options = placesOptions(home, placesProfile(home), urls);
  const peers: Peer[] = [];
  let td = await startTestDaemon(options);
  try {
    expect((await api(td.port, td.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
    const first = await placesConnect(td, urls.at(-1)!, undefined, 'w-one'); peers.push(first);
    expect((await change(td, { op: 'open' })).status).toBe(202);
    await eventually(() => urls.length === 2);
    const second = await placesConnect(td, urls.at(-1)!, first.cookie); peers.push(second);
    expect((await change(td, { op: 'open' })).status).toBe(202);
    await eventually(() => urls.length === 3);
    const third = await placesConnect(td, urls.at(-1)!, first.cookie); peers.push(third);
    expect((await change(td, { op: 'designate', window: third.id })).status).toBe(200);
    let gamma = await placesLaunch(td, first, { profile: 'worker', name: 'gamma', resumeId: 'thread-shared', window: first.pair });
    let delta = await placesLaunch(td, second, { profile: 'worker', name: 'delta', resumeId: 'thread-shared', window: second.pair });
    let alpha = await placesLaunch(td, first, { profile: 'worker', name: 'alpha', resumeId: 'thread-alpha', window: first.pair });
    const orders = [['alpha', 'delta', 'gamma'], ['delta', 'gamma', 'alpha'], ['gamma', 'alpha', 'delta']];
    for (const order of orders) {
      await placesCloseSessions(td, [gamma, delta, alpha]);
      await placesShutdown(td);
      const saved = parseDashboardLayout(readFileSync(join(home, 'dashboard-layout.json'), 'utf8'));
      expect(saved.windows.map(w => w.entries.map(e => e.previousSessionId))).toEqual([[gamma, alpha], [delta], []]);
      expect(saved.windows.flatMap(w => w.entries).every(e => !e.wasLive && e.name === null)).toBe(true);
      urls.length = 0;
      td = await startTestDaemon(options);
      const restored: PlacesPeer[] = [];
      await placesRestored(td, urls, 3, restored);
      peers.push(...restored);
      expect((await read(td)).windows.map(w => w.awaitingRelaunch)).toEqual([['gamma', 'alpha'], ['delta'], []]);
      for (const name of order) {
        const resumeId = name === 'alpha' ? 'thread-alpha' : 'thread-shared';
        const id = await placesLaunch(td, restored[2]!, { profile: 'worker', name, resumeId });
        if (name === 'gamma') gamma = id;
        else if (name === 'delta') delta = id;
        else alpha = id;
      }
      const after = await read(td);
      expect(after.windows.map(w => w.sessions)).toEqual([[gamma, alpha], [delta], []]);
      expect(after.windows.map(w => w.awaitingRelaunch)).toEqual([[], [], []]);
    }
  } finally {
    for (const peer of peers) peer.ws.terminate();
    await td.daemon.stop();
    removeTempHome(home);
  }
}, 450_000);

it('cleans duplicate places in a 0.5.25 layout on read and relaunches by name', async () => {
  const home = makeTempHome('shellpuppet-places-clean-');
  const urls: string[] = [];
  const older = randomUUID();
  const newer = randomUUID();
  const oldPlace = placesSlot(home, 's1', older, { name: 'beta', label: 'worker', labelExplicit: false });
  const newPlace = placesSlot(home, 's2', newer, { name: 'beta', label: 'worker', labelExplicit: false });
  delete oldPlace.labelExplicit;
  delete newPlace.labelExplicit;
  placesSaved(home, newer, [{ id: 'w-one', entries: [oldPlace, newPlace] }, { id: 'w-two', entries: [] }], 'w-two');
  const saved = parseDashboardLayout(readFileSync(join(home, 'dashboard-layout.json'), 'utf8'));
  expect(saved.windows[0]?.entries).toEqual([newPlace]);
  const options = placesOptions(home, placesProfile(home), urls);
  const peers: Peer[] = [];
  const td = await startTestDaemon(options);
  try {
    const restored: PlacesPeer[] = [];
    await placesRestored(td, urls, 2, restored); peers.push(...restored);
    expect(restored.map(peer => peer.id)).toEqual(['w-one', 'w-two']);
    const opened = await read(td);
    expect(opened.windows[0]?.entries).toEqual([placesPublic(newPlace)]);
    expect(opened.windows[0]?.awaitingRelaunch).toEqual(['beta']);
    const started = await placesLaunch(td, restored[0]!, { profile: 'worker', name: 'beta' });
    const after = await read(td);
    expect(after.windows.map(window => window.sessions)).toEqual([[started], []]);
    expect(after.windows[0]?.entries).toEqual([{ sessionId: started }]);
    expect(after.windows[0]?.awaitingRelaunch).toEqual([]);
  } finally {
    for (const peer of peers) peer.ws.terminate();
    await td.daemon.stop();
    removeTempHome(home);
  }
}, 240_000);

it('keeps both indistinguishable places visible when a label alone cannot settle a tie', async () => {
  const home = makeTempHome('shellpuppet-places-tie-');
  const urls: string[] = [];
  const newer = randomUUID();
  const first = placesSlot(home, 's1', newer, { label: 'beta' });
  const second = placesSlot(home, 's2', newer, { label: 'beta' });
  placesSaved(home, newer, [{ id: 'w-one', entries: [first, second] }, { id: 'w-two', entries: [] }], 'w-two');
  const options = placesOptions(home, placesProfile(home), urls);
  const peers: Peer[] = [];
  const td = await startTestDaemon(options);
  try {
    const restored: PlacesPeer[] = [];
    await placesRestored(td, urls, 2, restored); peers.push(...restored);
    const opened = await read(td);
    expect(opened.windows[0]?.entries).toEqual([placesPublic(first), placesPublic(second)]);
    expect(opened.windows[0]?.awaitingRelaunch).toEqual(['beta', 'beta']);
    const started = await placesLaunch(td, restored[0]!, { profile: 'worker', name: 'beta' });
    const after = await read(td);
    expect(after.windows.map(window => window.sessions)).toEqual([[], [started]]);
    expect(after.windows[0]?.entries).toEqual([placesPublic(first), placesPublic(second)]);
    expect(after.windows[0]?.awaitingRelaunch).toEqual(['beta', 'beta']);
  } finally {
    for (const peer of peers) peer.ws.terminate();
    await td.daemon.stop();
    removeTempHome(home);
  }
}, 240_000);

it('dismisses awaiting relaunch names in one window and keeps that through reload and restart', async () => {
  const home = makeTempHome('shellpuppet-places-dismiss-');
  const urls: string[] = [];
  const newer = randomUUID();
  const alpha = placesSlot(home, 's1', newer, { label: 'alpha' });
  const beta = placesSlot(home, 's2', newer, { label: 'beta' });
  placesSaved(home, newer, [{ id: 'w-one', entries: [alpha] }, { id: 'w-two', entries: [beta] }], 'w-two');
  // Keep the reconnect deadline beyond the whole test, even on a busy machine.
  const options = { ...placesOptions(home, placesProfile(home), urls), dashboardReconnectMs: 310_000 };
  const peers: Peer[] = [];
  let td = await startTestDaemon(options);
  try {
    const restored: PlacesPeer[] = [];
    await placesRestored(td, urls, 2, restored); peers.push(...restored);
    expect((await read(td)).windows.map(window => window.awaitingRelaunch)).toEqual([['alpha'], ['beta']]);
    const peer = restored[0]!;
    const frame = peer.frames.filter(f => f.type === 'window-state').at(-1)?.['layout'] as Layout;
    const slots = frame.windows.find(w => w.id === peer.id)?.awaitingRelaunchKeys;
    expect(slots).toEqual([newer + '/s1']);
    expect((await read(td)).windows[0]).not.toHaveProperty('awaitingRelaunchKeys');
    peer.ws.send(JSON.stringify({ type: 'window-dismiss-recovery', slots }));
    await eventually(async () => {
      const current = await read(td);
      return current.windows[0]?.awaitingRelaunch?.length === 0 && current.windows[1]?.awaitingRelaunch?.[0] === 'beta';
    });
    const dismissed = await read(td);
    expect(dismissed.windows[0]?.entries).toEqual([placesPublic(alpha)]);
    expect(dismissed.windows[1]?.awaitingRelaunch).toEqual(['beta']);
    const auditText = readFileSync(join(home, 'audit.log'), 'utf8');
    const auditLine = auditText.split('\n').find(line => line.includes('dashboard-dismiss-recovery'));
    expect(auditLine).toBeTruthy();
    expect(auditLine).not.toContain('alpha');
    expect(auditLine).not.toContain('label');
    peers.splice(peers.indexOf(restored[0]!), 1);
    const reloadedPeer = await placesReload(td, restored[0]!);
    restored[0] = reloadedPeer;
    peers.push(reloadedPeer);
    const reloaded = await read(td);
    expect(reloaded.windows.find(w => w.id === 'w-one')?.awaitingRelaunch).toEqual([]);
    expect(reloaded.windows.find(w => w.id === 'w-two')?.awaitingRelaunch).toEqual(['beta']);
    expect(reloaded.windows.find(w => w.id === 'w-two')?.entries).toEqual([placesPublic(beta), placesPublic(alpha)]);
    await placesShutdown(td);
    urls.length = 0;
    td = await startTestDaemon(options);
    const again: PlacesPeer[] = [];
    await placesRestored(td, urls, 2, again); peers.push(...again);
    const after = await read(td);
    expect(after.windows.find(w => w.id === 'w-one')?.awaitingRelaunch).toEqual([]);
    expect(after.windows.find(w => w.id === 'w-two')?.awaitingRelaunch).toEqual(['beta']);
    expect(after.windows.find(w => w.id === 'w-two')?.entries).toEqual([placesPublic(beta), placesPublic(alpha)]);
  } finally {
    for (const peer of peers) peer.ws.terminate();
    await td.daemon.stop();
    removeTempHome(home);
  }
}, 300_000);

it('does not save a place for a dismissed ended pane', async () => {
  const home = makeTempHome('shellpuppet-places-pane-');
  const urls: string[] = [];
  const options = placesOptions(home, placesProfile(home), urls);
  const peers: Peer[] = [];
  let td = await startTestDaemon(options);
  try {
    expect((await api(td.port, td.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
    const first = await placesConnect(td, urls.at(-1)!, undefined, 'w-one'); peers.push(first);
    expect((await change(td, { op: 'open' })).status).toBe(202);
    await eventually(() => urls.length === 2);
    const second = await placesConnect(td, urls.at(-1)!, first.cookie); peers.push(second);
    expect((await change(td, { op: 'designate', window: second.id })).status).toBe(200);
    const s1 = await placesLaunch(td, first, { profile: 'worker', name: 'delta', window: first.pair });
    await placesCloseSessions(td, [s1]);
    first.ws.send(JSON.stringify({ type: 'window-dismiss', session: s1, gesture: 1 }));
    await eventually(async () => (await read(td)).windows[0]?.entries.length === 0);
    expect((await read(td)).windows[0]?.awaitingRelaunch).toEqual([]);
    await placesShutdown(td);
    const saved = parseDashboardLayout(readFileSync(join(home, 'dashboard-layout.json'), 'utf8'));
    expect(saved.windows[0]?.entries).toEqual([]);
    urls.length = 0;
    td = await startTestDaemon(options);
    const restored: PlacesPeer[] = [];
    await placesRestored(td, urls, 2, restored); peers.push(...restored);
    const opened = await read(td);
    expect(opened.windows[0]?.entries).toEqual([]);
    expect(opened.windows[0]?.awaitingRelaunch).toEqual([]);
    const s2 = await placesLaunch(td, restored[0]!, { profile: 'worker', name: 'delta' });
    const after = await read(td);
    expect(after.windows.map(window => window.sessions)).toEqual([[], [s2]]);
  } finally {
    for (const peer of peers) peer.ws.terminate();
    await td.daemon.stop();
    removeTempHome(home);
  }
}, 300_000);

const dismissNames = (peer: Peer, slots: DashboardPredecessor[]) => {
  peer.ws.send(JSON.stringify({ type: 'window-dismiss-recovery',
    slots: slots.map(slot => `${slot.fromInstanceId}/${slot.previousSessionId}`) }));
};

it('dismisses only the displayed places while other windows are reopening', async () => {
  const home = makeTempHome('shellpuppet-reopening-');
  const urls: string[] = [];
  const source = randomUUID();
  const [alpha, beta, gamma] = ['alpha', 'beta', 'gamma'].map((name, index) =>
    placesSlot(home, 's' + String(index + 1), source, { label: name, name, wasLive: true }));
  placesSaved(home, source, [{ id: 'w-one', entries: [alpha!] }, { id: 'w-two', entries: [beta!] },
    { id: 'w-three', entries: [gamma!] }], 'w-one');
  const td = await startTestDaemon(placesOptions(home, placesProfile(home), urls));
  const peers: PlacesPeer[] = [];
  try {
    await placesRestored(td, urls, 1, peers);
    await eventually(() => urls.length === 2);
    dismissNames(peers[0]!, [alpha!, beta!]);
    await eventually(async () => (await read(td)).windows[0]?.awaitingRelaunch?.length === 0);
    expect((await read(td)).windows.map(w => w.awaitingRelaunch)).toEqual([[], ['beta'], ['gamma']]);
    peers.push(await placesConnect(td, urls[1]!, peers[0]!.cookie));
    await eventually(() => urls.length === 3);
    peers.push(await placesConnect(td, urls[2]!, peers[0]!.cookie));
    await eventually(async () => (await read(td)).windows.every(w => w.state === 'open'));
    expect((await read(td)).restoreWarnings).toEqual([]);
    const open = await change(td, { op: 'open' });
    expect(open.status).toBe(202);
    await eventually(() => urls.length === 4);
    dismissNames(peers[1]!, [beta!]);
    await eventually(async () => (await read(td)).windows[1]?.awaitingRelaunch?.length === 0);
    peers.push(await placesConnect(td, urls[3]!, peers[0]!.cookie));
    expect((await read(td)).windows.map(w => w.awaitingRelaunch)).toEqual([[], [], ['gamma'], []]);
  } finally {
    for (const peer of peers) peer.ws.terminate();
    await td.stop();
  }
}, 180_000);

it('keeps an exact match when a person dismisses another window\'s line during startup', async () => {
  const home = makeTempHome('shellpuppet-starting-');
  const urls: string[] = [];
  const source = randomUUID();
  const alpha = placesSlot(home, 's1', source, { name: 'alpha', wasLive: true });
  const beta = placesSlot(home, 's2', source, { name: 'beta', label: 'beta', wasLive: true });
  placesSaved(home, source, [{ id: 'w-one', entries: [alpha] }, { id: 'w-two', entries: [beta] }], 'w-two');
  const td = await startTestDaemon(placesOptions(home, placesProfile(home), urls));
  const peers: PlacesPeer[] = [];
  const manager = td.daemon['manager'];
  const finish = manager.finishStart.bind(manager);
  let ready = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await placesRestored(td, urls, 2, peers);
    manager.finishStart = async (...args) => {
      const session = await finish(...args);
      ready = true;
      await gate;
      return session;
    };
    const pending = placesLaunch(td, peers[1]!, { profile: 'worker', name: 'alpha', window: peers[1]!.pair,
      previousInstanceId: source, previousSessionId: 's1' });
    try {
      await eventually(() => ready, 60_000);
      dismissNames(peers[1]!, [beta]);
      await eventually(async () => (await read(td)).windows[1]?.awaitingRelaunch?.length === 0);
    } finally {
      release();
    }
    const id = await pending;
    expect((await read(td)).windows.map(w => w.sessions)).toEqual([[id], []]);
  } finally {
    manager.finishStart = finish;
    for (const peer of peers) peer.ws.terminate();
    await td.stop();
  }
}, 180_000);

it('publishes a changed line on rename and rejects a stale dismissal of different places', async () => {
  const home = makeTempHome('shellpuppet-rename-');
  const urls: string[] = [];
  const source = randomUUID();
  const alpha = placesSlot(home, 's1', source, { name: 'alpha', wasLive: true });
  const beta = placesSlot(home, 's2', source, { name: 'beta', label: 'beta', wasLive: true });
  placesSaved(home, source, [{ id: 'w-one', entries: [alpha, beta] }], 'w-one');
  const td = await startTestDaemon(placesOptions(home, placesProfile(home), urls));
  const peers: PlacesPeer[] = [];
  try {
    await placesRestored(td, urls, 1, peers);
    const peer = peers[0]!;
    const id = await placesLaunch(td, peer, { profile: 'worker' });
    const rename = async (name: string) => {
      const result = await api(td.port, null, `/dashboard/sessions/${id}/rename`, { headers: {
        cookie: peer.cookie, 'x-shellpuppet-csrf': peer.proof, origin: `http://127.0.0.1:${td.port}`,
        'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty',
      }, body: { name } });
      expect(result.status).toBe(200);
      await eventually(() => {
        const layout = peer.frames.filter(frame => frame.type === 'window-state').at(-1)?.['layout'] as Layout | undefined;
        return layout?.windows[0]?.awaitingRelaunch?.join(',') === (name === 'alpha' ? 'beta' : 'alpha');
      });
    };
    await rename('alpha');
    await rename('beta');
    peer.ws.send(JSON.stringify({ type: 'window-dismiss-recovery' }));
    peer.ws.send(JSON.stringify({ type: 'window-dismiss-recovery', slots: [source + '/s1', 1] }));
    dismissNames(peer, [beta]);
    peer.ws.send(JSON.stringify({ type: 'window-focus' }));
    await eventually(() => readFileSync(join(home, 'audit.log'), 'utf8').split('invalid-recovery-dismiss').length === 4);
    expect((await read(td)).windows[0]?.awaitingRelaunch).toEqual(['alpha']);
  } finally {
    for (const peer of peers) peer.ws.terminate();
    await td.stop();
  }
}, 180_000);

it('prepares a clean PC restart, reaps panes, then restores on a new port with no live snapshot', async () => {
  const home = makeTempHome('shellpuppet-prepared-');
  const urls: string[] = [];
  const options = placesOptions(home, placesProfile(home), urls);
  const env = outsideSessionEnv(home);
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
    [join(repoRoot, 'dist', 'cli', 'index.js'), 'daemon', ...args, '--json'], { env })).stdout) as Record<string, unknown>;
  const peers: PlacesPeer[] = [];
  let td = await startTestDaemon(options);
  try {
    const oldPort = td.port;
    await api(td.port, td.token, '/dashboard/open', { body: {} });
    const peer = await placesConnect(td, urls[0]!, undefined, 'w-restart');
    peers.push(peer);
    const body = { instanceId: randomUUID(), cancel: false };
    expect((await api(td.port, null, '/daemon/prepare-restart', { body, headers: { cookie: peer.cookie } })).status).toBe(401);
    expect((await api(td.port, td.token, '/daemon/prepare-restart', { body })).status).toBe(409);
    expect(await cli('prepare-restart')).toMatchObject({ preparation: { count: 0 } });
    expect(await cli('prepare-restart', '--cancel')).toEqual({ preparation: null });
    await cli('prepare-restart');
    const first = await placesLaunch(td, peer, { profile: 'worker', name: 'alpha' });
    const second = await placesLaunch(td, peer, { profile: 'worker', name: 'beta' });
    expect((await api(td.port, td.token, '/daemon/shutdown', { body: { reopenDashboards: true } })).status).toBe(409);
    await placesCloseSessions(td, [first, second]);
    await td.daemon['manager'].reapExited(0);
    expect((await read(td)).windows[0]?.entries).toEqual([]);
    expect(await cli('prepare-restart')).toMatchObject({ preparation: { count: 2 } });
    expect(await cli('status')).toMatchObject({ preparation: { count: 2 } });
    expect(peer.frames.some(f => (f['preparation'] as { count?: number } | null)?.count === 2)).toBe(true);
    expect((await api(td.port, td.token, '/daemon/shutdown', { body: { reopenDashboards: true } })).status).toBe(200);
    await td.daemon.stop();
    expect(JSON.parse(readFileSync(join(home, 'previous-sessions.json'), 'utf8'))).toMatchObject({ sessions: [] });
    expect(readFileSync(join(home, 'audit.log'), 'utf8')).toContain('"action":"renew"');
    urls.length = 0;
    td = await startTestDaemon(options);
    expect(td.port).not.toBe(oldPort);
    const restored: PlacesPeer[] = [];
    await placesRestored(td, urls, 1, restored);
    peers.push(...restored);
    expect((await read(td)).windows[0]?.awaitingRelaunch).toEqual(['alpha', 'beta']);
    const b = await placesLaunch(td, restored[0]!, { profile: 'worker', name: 'beta' });
    const a = await placesLaunch(td, restored[0]!, { profile: 'worker', name: 'alpha' });
    expect((await read(td)).windows[0]?.sessions).toEqual([a, b]);
  } finally {
    for (const peer of peers) peer.ws.terminate();
    await td.stop();
  }
}, 120_000);
