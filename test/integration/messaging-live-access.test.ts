import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';
import WebSocket from 'ws';
import { api, eventually, makeTempHome, readyMailbox, repoRoot, startTestDaemon } from './helpers.js';
import { peers, station } from './acceptance-nudges.js';
import { mailFixture } from './nudge-fixture.js';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { captureDashboard } from './dashboardCapture.js';
import { parseDaemonConfig } from '../../src/daemon/config.js';

async function mcp(home: string, inherited: Record<string, string> = {}) {
  const env: Record<string, string> = { SHELLPUPPET_HOME: home, ...inherited };
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.toUpperCase().startsWith('SHELLPUPPET_')) env[k] = v;
  const client = new Client({ name: 'peers', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(repoRoot, 'dist/mcp/index.js')], env, stderr: 'pipe' }));
  return client;
}

it('exposes live messaging tools to an adapter that connected during switch-off', async () => {
  const s = await station();
  await s.accepted('accepted before switch-off');
  await s.revise({ ...peers, enabled: false });
  const client = await mcp(s.home, { SHELLPUPPET_CLAIM: s.sender['x-shellpuppet-claim'] + ':' + s.sender['x-shellpuppet-claim-secret'] });
  try {
    const outbox = await client.callTool({ name: 'session_outbox', arguments: {} });
    expect(JSON.stringify(outbox.content)).toContain('accepted before switch-off');
    const send = () => client.callTool({ name: 'session_send', arguments: { to: 'recipient', text: 'live send' } });
    expect(JSON.stringify((await send()).content)).toContain('Messaging is off.');
    await s.revise(peers);
    const names = (await client.listTools()).tools.map(t => t.name);
    expect(names).toEqual(expect.arrayContaining(['session_inbox', 'session_send']));
    expect((await send()).isError).toBeFalsy();
  } finally { await client.close(); }
});

it('can recover an inherited stale proof through the same MCP client', async () => {
  const s = await station();
  const name = 'desk';
  const old = await s.claim(name);
  const replaced = await s.request('/messages/claims', { body: { name, replace: true } });
  expect(replaced.status).toBe(201);
  const inherited = old['x-shellpuppet-claim'] + ':' + old['x-shellpuppet-claim-secret'];
  const client = await mcp(s.home, { SHELLPUPPET_CLAIM: inherited });
  try {
    const directory = await client.callTool({ name: 'session_directory', arguments: {} });
    expect(directory.isError).toBe(true);
    expect(JSON.stringify(directory.content)).toContain('Claim the name again');
    const recover = await client.callTool({ name: 'session_claim', arguments: { name, replace: true } });
    expect(recover.isError === true).toBe(false);
  } finally { await client.close(); }
});

it('retains launcher admission and event reconnects for an existing granted claim', async () => {
  const s = await station();
  async function access() {
    const previous = await s.request('/launcher/previous', { headers: s.sender });
    const launch = await s.request('/launcher/launch', { headers: s.sender, body: { profile: 'absent' } });
    const ws = new WebSocket('ws://127.0.0.1:' + s.port + '/events?token=' + s.token, { headers: s.sender });
    const events = await new Promise<number>((resolve, reject) => {
      ws.once('open', () => { ws.close(); resolve(101); });
      ws.once('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode!); ws.terminate(); });
      ws.on('error', reject);
    });
    return [previous.status, launch.status, events];
  }
  const before = await access();
  await s.revise({ ...peers, enabled: false });
  const after = await access();
  expect(before).toEqual([409, 400, 101]);
  expect(after).toEqual(before);
});

it('keeps accepted content visible in owner History after switch-off', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  const home = makeTempHome('mail-history-');
  const urls: string[] = [];
  const config = { viewer: { launchMode: 'no-window' }, messaging: { enabled: true, allow: [{ group: 'peers', members: ['alpha','beta'] }] } };
  const file = join(home, 'config.json');
  writeFileSync(file, JSON.stringify(config));
  const td = await startTestDaemon({ home, messaging: config.messaging,
    launcher: url => {
      urls.push(url);
      return Promise.resolve({ launched: true, mode: 'isolated-app', browser: 'fixture' });
    } });
  try {
    const box = await readyMailbox(td);
    const alpha = box.claim('alpha'); box.claim('beta');
    box.send(alpha.claimId, 'beta', 'history entry');
    const accepted = td.daemon['reload']!.status.lastAccepted;
    const disabled = { ...config, messaging: { ...config.messaging, enabled: false } };
    writeFileSync(file, JSON.stringify(disabled));
    await eventually(() => td.daemon['reload']!.status.lastAccepted !== accepted, 8000);
    const opened = await api(td.port, td.token, '/dashboard/open', { method: 'POST', body: {} });
    expect(opened.status).toBe(200);
    const capture = await captureDashboard({ browser, viewerUrl: urls.at(-1)!, width: 1000, height: 760, drive: true,
      timeoutMs: 30_000, probe: `(() => {
        const area = document.getElementById('messages-view');
        const toggle = document.getElementById('messages-toggle');
        const off = document.getElementById('messages-off');
        const detail = document.getElementById('messages-detail');
        if (!area || !toggle || !off || !detail) return null;
        if (area.hidden) toggle.click();
        const row = document.querySelector('.message-row');
        if (!row) return null;
        const visible = row.getClientRects().length > 0;
        row.click();
        return { visible, off: !off.hidden, text: detail.textContent };
      })()` });
    expect(capture.probe).toMatchObject({ visible: true, off: true, text: 'history entry' });
  } finally { await td.stop(); }
});

it('drops saved launcher claims on a disabled boot', async () => {
  const home = makeTempHome('mail-claims-');
  const settings = { messaging: { enabled: true, allow: ['parent-child' as const] }, launcher: { profiles: [], sessionLaunch: ['desk'] } };
  expect(parseDaemonConfig(settings).problems).toEqual([]);
  const file = join(home, 'config.json');
  writeFileSync(file, JSON.stringify(settings));
  const options = () => ({ home, messaging: settings.messaging, launchProfiles: parseDaemonConfig(settings).config.launcher });
  let td = await startTestDaemon(options());
  const count = () => (JSON.parse(readFileSync(join(home, 'launcher-claims.json'), 'utf8')) as unknown[]).length;
  try {
    expect((await api(td.port, td.token, '/messages/claims', { body: { name: 'desk' } })).status).toBe(201);
    expect(count()).toBe(1);
    await td.daemon.stop();
    settings.messaging.enabled = false;
    writeFileSync(file, JSON.stringify(settings));
    td = await startTestDaemon(options());
    expect(count()).toBe(0);
  } finally { await td.stop(); }
});

it('classifies a rejected surplus claim consistently on two read-only routes', async () => {
  const f = await mailFixture();
  const headers = { ...f.recipient, 'x-shellpuppet-claim': 'unused', 'x-shellpuppet-claim-secret': 'unused' };
  const inbox = await api(f.td.port, f.td.token, '/messages/inbox', { headers });
  const previous = await api(f.td.port, f.td.token, '/launcher/previous', { headers });
  expect(inbox.status).toBe(403);
  expect(previous).toMatchObject({ status: 403, body: { code: 'invalid-claim', hint: inbox.body['hint'] } });
});
