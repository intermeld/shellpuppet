import { randomUUID } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as http from 'node:http';
import WebSocket from 'ws';
import { expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createAuditor } from '../../src/daemon/audit.js';
import { parseDashboardLayout } from '../../src/daemon/dashboardLayout.js';
import { api, eventually, makeTempHome, removeTempHome, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';

type WindowRow = { id: string; state: string; sessions: string[]; entries: unknown[]; placement: unknown };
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
  const env = { ...process.env, SHELLPUPPET_HOME: home };
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [join(repoRoot, 'dist', 'cli', 'index.js'), ...args], { env });
  const client = new Client({ name: 'layout-test', version: '1' });
  try {
    expect(JSON.parse((await cli('dashboard', 'layout', '--json')).stdout)).toMatchObject({ windows: [], revision: 0 });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(repoRoot, 'dist', 'mcp', 'index.js')],
      env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)) }));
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
    const publicRecord = JSON.parse((await cli('dashboard', 'layout', '--saved')).stdout) as { windows: { entries: Record<string, unknown>[] }[] };
    expect(publicRecord.windows[1]?.entries[0]).not.toHaveProperty('folder');
    expect(publicRecord.windows[1]?.entries[0]).not.toHaveProperty('resumeId');
    expect(publicRecord.windows[1]?.entries[0]).not.toHaveProperty('agent');
    expect(JSON.parse((await cli('daemon', 'status', '--json')).stdout)).toMatchObject({ running: false });
  } finally { for (const peer of peers) peer.ws.terminate(); await client.close(); await td.stop(); removeTempHome(home); }
}, 240_000);
