import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { registerTools } from '../../src/mcp/tools.js';
import { captureDashboard } from './dashboardCapture.js';
import { api, eventually, makeTempHome, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';

const home = makeTempHome(), finished = join(home, 'finished');
let td: TestDaemon, first: string, next: string, child: string;
let dashboardUrl = '';
beforeAll(async () => {
  td = await startTestDaemon({ home, launcher: url => {
    dashboardUrl = url;
    return Promise.resolve({ launched: true, mode: 'isolated-app', browser: 'private' });
  } });
  const start = async () => {
    const result = await api(td.port, td.token, '/sessions', { body: { command: process.execPath, shell: false, openViewer: false,
      cwd: home, args: ['-e', "setInterval(()=>{if(require('fs').existsSync(process.argv[1]))process.exit(0)},100)", finished] } });
    expect(result.status).toBe(200);
    return String(result.body.id);
  };
  first = await start(); next = await start(); child = await start();
}, 90000);
afterAll(async () => {
  writeFileSync(finished, '');
  if (td) {
    try { await eventually(() => td.daemon.liveSessions === 0, 30000); } finally { await td.stop(); }
  }
}, 90000);

it('uses both adapters as the verified parent and replays their original observation', async () => {
  const instanceId = td.daemon['instanceId'];
  const identity = (id: string) => ({ SHELLPUPPET_SESSION: id, SHELLPUPPET_DAEMON_INSTANCE: instanceId,
    SHELLPUPPET_SESSION_TOKEN: td.daemon['manager']['identities'].get(id)!.token });
  const cli = (id: string, ...args: string[]) => promisify(execFile)(process.execPath, [join(repoRoot, 'dist/cli/index.js'), ...args],
    { env: { ...process.env, ...identity(id), SHELLPUPPET_HOME: home }, windowsHide: true, timeout: 60000 });
  vi.stubEnv('SHELLPUPPET_CLAIM', undefined);
  for (const [key, value] of Object.entries(identity(first))) vi.stubEnv(key, value);
  const shim = new McpServer({ name: 'test', version: '1' });
  const close = registerTools(shim, { home, autoStart: false });
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await shim.connect(b);
  await client.connect(a);
  try {
    const adopt = () => cli(first, 'adopt', child, '--request-id', 'cli-adopt', '--json');
    const accepted = (await adopt()).stdout;
    expect(JSON.parse(accepted)).toMatchObject({ session: child, parent: first, parentRevision: 2 });
    expect((await adopt()).stdout).toBe(accepted);
    const move = () => client.callTool({ name: 'terminal_reassign', arguments: { session: child, parent: next, requestId: 'mcp-move' } });
    const moved = await move();
    expect(moved.isError).not.toBe(true);
    expect(await move()).toEqual(moved);
    expect((await cli(first, 'list')).stdout.split('\n').find(line => line.startsWith(child + ' '))).toContain('parent:' + next);
    const listed = JSON.stringify((await client.callTool({ name: 'terminal_list', arguments: {} })).content);
    expect(listed).toMatch(new RegExp(child + '  [^\\n]*?parent:' + next));
    const args = ['reassign', child, '--parent', first, '--instance', instanceId, '--expected-parent-revision', '3', '--json'];
    await expect(cli(first, ...args)).rejects.toThrow(/current parent/);
    expect(JSON.parse((await cli(next, ...args)).stdout)).toMatchObject({ parent: first, parentRevision: 4 });
    const adopted = await client.callTool({ name: 'terminal_adopt', arguments: { session: next, instanceId, expectedParentRevision: 1 } });
    expect(adopted.isError).not.toBe(true);
    expect(td.daemon['manager'].get(next)?.parent).toBe(first);
  } finally { await client.close(); await shim.close(); await close(); vi.unstubAllEnvs(); }
}, 120000);

it('requires the dashboard cookie and document proof for the owner action', async () => {
  const route = '/dashboard/sessions/' + child + '/reassign';
  const body = { parent: next, instanceId: td.daemon['instanceId'], expectedParentRevision: td.daemon['manager'].get(child)!.parentRevision };
  expect((await api(td.port, td.token, route, { body })).status).toBe(401);
  const tokens = td.daemon['tokens'];
  const cookie = 'sp_dash=' + tokens.redeemDashboardGrant(tokens.mintDashboardGrant())!.token;
  const headers = { cookie, origin: 'http://127.0.0.1:' + String(td.port), 'sec-fetch-site': 'same-origin' };
  expect((await api(td.port, null, route, { body, headers })).status).toBe(403);
  const proof = { ...headers, 'x-shellpuppet-csrf': tokens.issueDashboardProof()! };
  expect((await api(td.port, null, route, { body, headers: { ...proof, origin: 'http://unrelated.invalid' } })).status).toBe(403);
  expect((await api(td.port, null, route, { body: { ...body, expectedParentRevision: 0 }, headers: proof })).status).toBe(409);
});

it('moves the child through the live parent picker in its dashboard pane', async context => {
  const browser = await findBrowser();
  if (!browser) return context.skip();
  expect((await api(td.port, td.token, '/dashboard/open', { body: {} })).status).toBe(200);
  const pane = 'document.querySelector(' + JSON.stringify('.pane[data-session="' + child + '"]') + ')';
  const capture = await captureDashboard({ browser, viewerUrl: dashboardUrl, width: 1200, height: 800,
    drive: true, timeoutMs: 60000, probeOnly: true,
    probe: '!!' + pane + ' && !!document.querySelector("#parent-session option[value=' + next + ']")',
    interact: async ({ evaluate }) => {
      await evaluate('(() => { const pane = ' + pane + '; pane.querySelector(\'[aria-label="Menu"]\').click();' +
        'pane.querySelector(\'[aria-label="Reassign parent"]\').click(); const picker = pane.querySelector(\'[aria-label="New parent session"]\');' +
        'picker.value = ' + JSON.stringify(next) + '; picker.dispatchEvent(new Event("change")); picker.form.requestSubmit(); })()');
      await eventually(() => td.daemon['manager'].get(child)?.parent === next, 15000);
      return { parent: td.daemon['manager'].get(child)?.parent };
    },
  });
  expect(capture.probe).toMatchObject({ parent: next });
}, 90000);
