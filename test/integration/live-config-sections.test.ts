import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { parseDaemonConfig } from '../../src/daemon/config.js';
import { api, connectWs, eventually, makeTempHome, repoRoot, startTestDaemon } from './helpers.js';
import type { TestDaemon } from './helpers.js';

let td: TestDaemon;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (td) await td.stop();
});

async function save(config: object) {
  writeFileSync(join(td.home, 'config.json'), JSON.stringify(config));
  await td.daemon['configWatcher']!.request();
  expect(td.daemon['reload']!.status.reason).toBeUndefined();
}

const spin = 'setInterval(() => {}, 1000)';
function start(program = spin) {
  return api(td.port, td.token, '/sessions', { body: { command: process.execPath, args: ['-e', program],
    shell: false, openViewer: false } });
}

function dashboard() {
  const tokens = td.daemon['tokens'];
  const cookie = 'sp_dash=' + tokens.redeemDashboardGrant(tokens.mintDashboardGrant())!.token;
  const proof = tokens.issueDashboardProof()!;
  return { cookie, proof, headers: { cookie, 'x-shellpuppet-csrf': proof,
    'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'same-origin' } };
}

it('refreshes an open catalogue and uses the new template for relaunch while preserving the original child', async () => {
  const home = makeTempHome();
  const profile = { name: 'worker', command: process.execPath, args: ['-e', spin, '--'],
    role: 'chair', agent: 'codex', shell: false, resume: ['old', '{id}'] };
  const initial = { messaging: { enabled: true, allow: [] }, launcher: { profiles: [profile], sessionLaunch: ['desk'] } };
  writeFileSync(join(home, 'config.json'), JSON.stringify(initial));
  const boot = parseDaemonConfig(initial).config;
  td = await startTestDaemon({ home, launchProfiles: boot.launcher, messaging: boot.messaging });
  const { cookie, proof, headers } = dashboard();
  const socket = new WebSocket('ws://127.0.0.1:' + String(td.port) + '/dashboard/events', ['sp-csrf.' + proof],
    { headers: { cookie, origin: 'http://127.0.0.1:' + String(td.port) } });
  const frames: string[] = [];
  socket.on('message', (data: Buffer) => frames.push(data.toString('utf8')));
  try {
    await once(socket, 'open');
    const claim = (await api(td.port, td.token, '/messages/claims', { body: { name: 'desk' } })).body;
    const caller = { 'x-shellpuppet-claim': String(claim['claimId']), 'x-shellpuppet-claim-secret': String(claim['secret']) };
    const launch = () => api(td.port, td.token, '/launcher/launch', { headers: caller, body: { profile: 'worker', resumeId: 'abc' } });
    const original = await launch();
    expect(original.status).toBe(200);
    const changed = { ...profile, agent: 'muse', role: undefined, label: 'Updated worker', resume: ['new', '{id}'] };
    await save({ ...initial, launcher: { ...initial.launcher, profiles: [changed] } });
    const catalogue = await api(td.port, null, '/dashboard/profiles', { headers });
    expect(catalogue.body['profiles']).toMatchObject([{ label: 'Updated worker' }]);
    await eventually(() => frames.some(frame => frame.includes('profiles-changed')), 3000);
    const next = await launch();
    expect(next.status).toBe(200);
    const list = (await api(td.port, td.token, '/sessions')).body['sessions'];
    expect(list).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: original.body['id'], role: 'chair', agent: 'codex', parent: claim['claimId'],
        args: [...profile.args, 'old', 'abc'], exited: false }),
      expect.objectContaining({ id: next.body['id'], role: 'delegate', agent: 'muse', args: [...profile.args, 'new', 'abc'] }),
    ]));
  } finally { socket.close(); }
});

it('checks the same outside claim on each launch and previous-session request', async () => {
  const home = makeTempHome();
  const initial = { messaging: { enabled: true, allow: [] }, launcher: { profiles: [], sessionLaunch: ['desk'] } };
  writeFileSync(join(home, 'config.json'), JSON.stringify(initial));
  const boot = parseDaemonConfig(initial).config;
  td = await startTestDaemon({ home, launchProfiles: boot.launcher, messaging: boot.messaging });
  const claim = (await api(td.port, td.token, '/messages/claims', { body: { name: 'desk' } })).body;
  const headers = { 'x-shellpuppet-claim': String(claim['claimId']), 'x-shellpuppet-claim-secret': String(claim['secret']) };
  const previous = () => api(td.port, td.token, '/launcher/previous', { headers });
  const launch = () => api(td.port, td.token, '/launcher/launch', { headers, body: { profile: 'absent' } });
  expect((await previous()).status).toBe(409);
  await save({ ...initial, launcher: { profiles: [] } });
  expect((await previous()).status).toBe(403);
  expect((await launch()).status).toBe(403);
  expect(JSON.parse(readFileSync(join(home, 'launcher-claims.json'), 'utf8'))).toEqual([]);
  await save(initial);
  expect((await previous()).status).toBe(409);
  expect((await launch()).status).toBe(400);
  await td.daemon.stop();
  td = await startTestDaemon({ home });
  expect((await previous()).status).toBe(409);
  expect((await launch()).status).toBe(400);
});

it('enforces policy and capacity at the next free-form and profile starts', async () => {
  td = await startTestDaemon();
  const original = await start();
  expect(original.status).toBe(200);
  const { headers } = dashboard();
  const launcher = { profiles: [{ name: 'job', command: process.execPath, args: ['-v'], shell: false }] };
  const launch = () => api(td.port, null, '/dashboard/launch', { headers: { ...headers, origin: 'http://127.0.0.1:' + String(td.port) }, body: { profile: 'job' } });
  await save({ launcher, policy: { mode: 'denylist', deny: ['node'] } });
  expect((await start()).status).toBe(403);
  expect((await launch()).status).toBe(403);
  await save({ launcher, policy: { maxSessions: 1 } });
  expect((await start()).body['error']).toMatch(/limit/i);
  expect((await launch()).body['error']).toMatch(/limit/i);
  await save({ launcher, policy: { maxSessions: 2 } });
  expect((await launch()).status).toBe(200);
  expect(td.daemon['manager'].get(String(original.body['id']))?.exited).toBe(false);
});

it('uses the new daemon environment for the next child and retains the old process environment', async () => {
  vi.stubEnv('SP_LIVE_MARKER', 'selected');
  td = await startTestDaemon();
  const reporter = "console.log('marker=' + (process.env.SP_LIVE_MARKER ?? 'absent')); " + spin;
  const original = await start(reporter);
  await save({ sessionEnv: ['SP_LIVE_MARKER'] });
  const later = await start(reporter);
  const screen = async (id: unknown) => String((await api(td.port, td.token, '/sessions/' + String(id) + '/snapshot')).body['screen']);
  await eventually(async () => (await screen(later.body['id'])).includes('marker=selected'), 5000);
  expect(await screen(original.body['id'])).toContain('marker=absent');
});

it.each(['envNames', 'agents.passEnv'])('selects caller values from accepted %s on the next start', async section => {
  td = await startTestDaemon();
  const marker = 'SP_LIVE_CALLER';
  const file = join(td.home, 'marker.json');
  const args = section === 'envNames' ? ['--env-name', marker] : ['--agent', 'codex'];
  const run = () => promisify(execFile)(process.execPath, [join(repoRoot, 'dist/cli/index.js'), 'start', ...args,
    '--no-viewer', '--no-shell', process.execPath, '-e',
    "require('fs').writeFileSync(" + JSON.stringify(file) + ",JSON.stringify(!!process.env.SP_LIVE_CALLER))"],
    { env: { ...process.env, SHELLPUPPET_HOME: td.home, [marker]: 'present' }, windowsHide: true });
  await save(section === 'envNames' ? { envNames: [marker] } : { agents: { passEnv: { codex: [marker] } } });
  // The following disk contents are refused. The admitted revision still supplies the name.
  writeFileSync(join(td.home, 'config.json'), JSON.stringify({ launcher: { launchesPerMinute: 0 } }));
  await td.daemon['configWatcher']!.request();
  await run();
  await eventually(() => existsSync(file), 5000);
  expect(readFileSync(file, 'utf8')).toBe('true');
});

it('reads the fixed launch identity with current signatures and safely handles removal', async () => {
  td = await startTestDaemon();
  const signature = { name: 'example', programs: ['node'], composer: { text: '^INPUT' }, answer: { start: { text: '^ANSWER' } } };
  await save({ agents: { signatures: [signature] } });
  const child = await start("console.log('ANSWER one\\nINPUT'); " + spin);
  const id = String(child.body['id']);
  const result = () => api(td.port, td.token, '/sessions/' + id + '/result');
  await eventually(async () => (await result()).body['found'] === true, 5000);
  await save({ agents: { signatures: [{ ...signature, programs: [], answer: { start: { text: '^MISSING' } } }] } });
  expect((await result()).body['found']).toBe(false);
  expect(td.daemon['manager'].get(id)?.agent).toBe('example');
  await save({});
  expect((await result()).status).toBe(400);
  expect(td.daemon['manager'].get(id)?.agent).toBe('example');
});

it('recognises a new dialog on the existing screen at the next prompt read', async () => {
  td = await startTestDaemon();
  const child = await start("console.log('Local decision\\nApprove   Decline'); " + spin);
  const wait = () => api(td.port, td.token, '/sessions/' + String(child.body['id']) + '/wait?prompt=true&timeout=1000');
  await save({ prompts: { dialogs: [{ name: 'local', title: '^Local decision', choices: '^Approve +Decline' }] } });
  expect((await wait()).body).toMatchObject({ matched: true, prompt: { options: ['Approve', 'Decline'] } });
  await save({});
  expect((await wait()).body['matched']).toBe(false);
});

it('shortens the idle threshold for the next idle check', async () => {
  const stopped = vi.fn();
  td = await startTestDaemon({ idleCheckIntervalMs: 100, onSelfStop: stopped });
  await save({ idleMinutes: 0.01 });
  td.daemon['lastActivity'] = Date.now() - 60_000;
  await eventually(() => stopped.mock.calls.some(([reason]) => reason === 'idle'), 5000);
});

it('changes capture at each report on the same open socket', async () => {
  const reports: unknown[] = [];
  td = await startTestDaemon({ audit: { captureContent: false, record: (_actor, action, _id, meta) => {
    if (action === 'report') reports.push(meta);
  } } });
  const child = await start();
  const ws = await connectWs(td.port, String(child.body['id']), td.token);
  try {
    for (const captureContent of [false, true, false]) {
      await save({ audit: { captureContent } });
      const count = reports.length;
      ws.ws.send('\x1b[O');
      await eventually(() => reports.length === count + 1, 5000);
    }
    expect(reports).toEqual([ { chars: 3, kind: 'focus-out' }, { chars: 3, kind: 'focus-out', data: '\x1b[O' },
      { chars: 3, kind: 'focus-out' } ]);
  } finally { ws.close(); }
});

it('uses new viewer options at the next open', async () => {
  const launcher = vi.fn(() => Promise.resolve({ launched: true, mode: 'isolated-app' as const }));
  td = await startTestDaemon({ launcher });
  const viewer = { launchMode: 'isolated-app', browserPath: 'local-browser', profileDir: 'local-profile' };
  await save({ viewer });
  expect(launcher).not.toHaveBeenCalled();
  expect((await api(td.port, td.token, '/dashboard/open', { body: {} })).status).toBe(200);
  expect(launcher.mock.calls[0]).toEqual(expect.arrayContaining([expect.objectContaining(viewer)]));
});

it('serves the current default font to the next authenticated dashboard document', async () => {
  td = await startTestDaemon();
  const { cookie } = dashboard();
  await save({ dashboard: { fontSize: 22 } });
  const page = await new Promise<string>((resolve, reject) => {
    get({ host: '127.0.0.1', port: td.port, path: '/dashboard', headers: { cookie, 'sec-fetch-site': 'none',
      'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } }, response => {
      let body = '';
      response.on('data', data => { body += String(data); });
      response.on('end', () => resolve(body));
    }).on('error', reject);
  });
  expect(page).toContain('name="sp-dashboard-font-size" content="22"');
});

it('rechecks the accepted environment revision between client selection and spawn', async () => {
  td = await startTestDaemon();
  await save({ envNames: ['SP_SAMPLE'] });
  const handle = td.daemon['handleStart'].bind(td.daemon);
  let admissions = 0;
  td.daemon['handleStart'] = async (...args) => {
    if (++admissions === 1) await save({});
    return handle(...args);
  };
  const command = promisify(execFile)(process.execPath, [join(repoRoot, 'dist/cli/index.js'), 'start',
    '--env-name', 'SP_SAMPLE', '--no-viewer', '--no-shell', process.execPath, '-v'],
    { env: { ...process.env, SHELLPUPPET_HOME: td.home, SP_SAMPLE: 'fixture' }, windowsHide: true });
  await expect(command).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining('not listed') as string });
  expect(admissions).toBe(1);
  expect(td.daemon['manager'].size()).toBe(0);
});

it('completes an admitted launch when its grant and template change before startup finishes', async () => {
  const home = makeTempHome();
  const profile = { name: 'job', command: process.execPath, args: ['-e', spin], shell: false, role: 'chair' };
  const initial = { messaging: { enabled: true, allow: [] }, launcher: { profiles: [profile], sessionLaunch: ['desk'] } };
  writeFileSync(join(home, 'config.json'), JSON.stringify(initial));
  const boot = parseDaemonConfig(initial).config;
  td = await startTestDaemon({ home, messaging: boot.messaging, launchProfiles: boot.launcher });
  const claim = (await api(td.port, td.token, '/messages/claims', { body: { name: 'desk' } })).body;
  const headers = { 'x-shellpuppet-claim': String(claim['claimId']), 'x-shellpuppet-claim-secret': String(claim['secret']) };
  const manager = td.daemon['manager'];
  const finish = manager.finishStart.bind(manager);
  let admitted!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { admitted = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  manager.finishStart = async (...args) => {
    admitted();
    await gate;
    return finish(...args);
  };
  const launch = () => api(td.port, td.token, '/launcher/launch', { headers, body: { profile: 'job' } });
  const pending = launch();
  try {
    await entered;
    await save({ ...initial, launcher: { profiles: [] } });
  } finally { release(); }
  const started = await pending;
  expect(started.status).toBe(200);
  expect(manager.get(String(started.body['id']))?.summary()).toMatchObject({ role: 'chair', parent: claim['claimId'], exited: false });
  expect((await launch()).status).toBe(403);
});
