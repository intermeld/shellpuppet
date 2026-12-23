import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerTools } from '../../src/mcp/tools.js';
import { request } from '../../src/client/http.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAuditor } from '../../src/daemon/audit.js';
import { parseDaemonConfig } from '../../src/daemon/config.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { api, connectWs, repoRoot, eventually, makeTempHome, startTestDaemon, type TestDaemon } from './helpers.js';

let td: TestDaemon;
let chairId: string;
// Skip reminder intervals while letting real renderer retries reach their deadlines.
let clockOffsetMs = 0;
const now = () => Date.now() + clockOffsetMs;
const home = makeTempHome();
const finished = join(home, 'finished');
const chair = 'chair-' + randomUUID().slice(0, 8);
const adapter = 'adapter-' + randomUUID().slice(0, 8);
const delegate = 'delegate-' + randomUUID().slice(0, 8);
const program = "setInterval(()=>{if(require('node:fs').existsSync(process.argv[1]))process.exit(0)},50)";
const profiles = [chair, delegate].map(name => ({ name, ...(name === chair ? { role: 'chair' } : {}),
  command: process.execPath, args: ['-e', program, finished], shell: false, cwd: home }));
beforeAll(async () => {
  const { config, problems } = parseDaemonConfig({ launcher: { profiles, sessionLaunch: [chair, adapter], launchesPerMinute: 40 } });
  expect(problems).toEqual([]);
  td = await startTestDaemon({ home, audit: createAuditor(home), now, monotonicNow: () => performance.now() + clockOffsetMs, launchProfiles: config.launcher,
    promptScanIntervalMs: 300000, messaging: { enabled: true, allow: ['parent-child'] } });
}, 120000);
afterAll(async () => {
  writeFileSync(finished, '');
  await td?.stop();
}, 180000);

function dashboard(profile: string, parent?: string, instance?: string, path = '/v1/supervised/dashboard/launch') {
  const tokens = td.daemon['tokens'];
  const cookie = tokens.redeemDashboardGrant(tokens.mintDashboardGrant())!.token;
  const headers = { cookie: 'sp_dash=' + cookie, origin: 'http://127.0.0.1:' + String(td.port),
    'sec-fetch-site': 'same-origin', 'x-shellpuppet-csrf': tokens.issueDashboardProof()!,
    ...(instance ? { 'x-shellpuppet-expected-instance': instance } : {}) };
  return api(td.port, null, path, { headers, body: { profile, parent } });
}

async function parentSession() {
  if (!chairId) {
    const root = await dashboard(chair, undefined, undefined, '/dashboard/launch');
    expect(root.status).toBe(200);
    chairId = String(root.body.id);
  }
  return chairId;
}

function start(parent?: string, headers?: Record<string, string>) {
  return api(td.port, td.token, '/sessions', { headers: { ...(parent ? { 'x-shellpuppet-expected-instance': td.daemon['instanceId'] } : {}), ...headers },
    body: { command: process.execPath, args: ['-e', program, finished], cwd: home, shell: false, openViewer: false, parent } });
}

const refusal = 'A start from an agent needs a live parent session. Supply --parent SESSION or start from inside that session.';

it('records a plain outside start as unattributed and refuses a claimed dashboard actor', async () => {
  const audit = vi.spyOn(td.daemon['audit'], 'record');
  try {
    const result = await start();
    expect(result.status).toBe(200);
    const id = String(result.body.id);
    const row = td.daemon['manager'].get(id)!.summary();
    expect(row).toMatchObject({ launchOrigin: 'unattributed', parentStatus: 'unparented' });
    expect(row.parent).toBeUndefined();
    expect(row.starter).toBeUndefined();
    expect(audit.mock.calls.some(([, action, session, fields]) => action === 'parent-recorded' && session === id &&
      fields?.origin === 'unattributed' && fields.parent === null && fields.starter === null)).toBe(true);

    const before = td.daemon.liveSessions;
    const audited = audit.mock.calls.length;
    expect(await start(undefined, { 'x-shellpuppet-actor': 'dashboard' })).toMatchObject({
      status: 400, body: { error: 'This audit actor name is reserved for an authenticated credential.' },
    });
    expect(td.daemon.liveSessions).toBe(before);
    expect(audit.mock.calls.slice(audited).some(([actor]) => actor === 'dashboard')).toBe(false);
  } finally { audit.mockRestore(); }
}, 90000);

it('rejects a stale instance and absent explicit session at admission', async () => {
  for (const result of [await start('s54321', { 'x-shellpuppet-expected-instance': randomUUID() }), await start('s54321')]) {
    expect(result).toMatchObject({ status: 409, body: { error: refusal } });
  }
  expect(await start('invalid')).toMatchObject({ status: 400, body: { error: refusal } });
});

it('refuses invalid outside proof even when given an explicit parent', async () => {
  const before = td.daemon.liveSessions;
  for (const headers of [{ 'x-shellpuppet-claim-secret': randomUUID() }, { 'x-shellpuppet-inside-session': '1' },
    { 'x-shellpuppet-session-token': randomUUID() }] as Record<string, string>[]) {
    expect(await start('s54321', headers)).toMatchObject({ status: 403, body: { error: refusal } });
    expect(await start(undefined, headers)).toMatchObject({ status: 403, body: { error: refusal } });
  }
  expect(td.daemon.liveSessions).toBe(before);
});

it('refuses an incomplete outside claim in an adapter start without spawning', async () => {
  const before = td.daemon.liveSessions;
  const connection = { instanceId: td.daemon['instanceId'], port: td.port, token: td.token, pid: process.pid,
    version: '0.5.5', warnings: [] };
  const malformed = await request(connection, 'POST', '/sessions', { command: process.execPath, args: ['-e', program, finished],
    shell: false, openViewer: false, cwd: home }, { claim: 'generated-incomplete-claim', autoStart: false });
  expect(malformed).toMatchObject({ status: 403, body: { error: refusal, code: 'invalid-claim' } });
  expect(td.daemon.liveSessions).toBe(before);
});

it('admits people and chairs, resolves inside script starts and enforces the configured profile grant', async () => {
  expect((await dashboard(delegate)).status).toBe(200);
  const id = await parentSession();
  const inside = { 'x-shellpuppet-session': id, 'x-shellpuppet-session-token': td.daemon['manager']['identities'].get(id)!.token };
  expect((await api(td.port, td.token, '/launcher/launch', { body: { profile: chair } })).status).toBe(403);
  const authorised = await api(td.port, td.token, '/v1/supervised/launcher/launch', { headers: inside, body: { profile: chair } });
  expect(authorised.status).toBe(200);
  expect(td.daemon['manager'].get(String(authorised.body.id))?.parent).toBeUndefined();
  const script = await start(undefined, inside);
  expect(script.status).toBe(200);
  const grant = await api(td.port, td.token, '/launcher/launch', { headers: inside, body: { profile: delegate } });
  expect(grant.status).toBe(200);
  expect((await api(td.port, td.token, '/launcher/launch', { body: { profile: delegate } })).status).toBe(403);
  const rows = (await api(td.port, td.token, '/sessions')).body.sessions;
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ id, role: 'chair', parentStatus: 'unparented' }),
    expect.objectContaining({ id: script.body.id, starter: id, parent: id }),
    expect.objectContaining({ id: grant.body.id, starter: id, parent: id }),
    expect.objectContaining({ launchOrigin: 'dashboard', role: 'delegate', parentStatus: 'unparented' }),
  ]));
});

it('keeps a failed claim recovery intact and withdraws its unread reminder on replacement', async () => {
  const name = 'poll-' + randomUUID().slice(0, 8);
  const claim = await api(td.port, td.token, '/messages/claims', { body: { name } });
  const headers = { 'x-shellpuppet-claim': String(claim.body.claimId), 'x-shellpuppet-claim-secret': String(claim.body.secret) };
  const body = { command: process.execPath, cwd: home, shell: false, openViewer: false,
    args: ['-e', "process.stdout.write('Generated decision? [y/n]');" + program, finished] };
  const start = await api(td.port, td.token, '/sessions', { body, headers });
  expect(start.status).toBe(200);
  const child = String(start.body.id);
  const waitForMail = () => api(td.port, td.token, '/messages/wait?from=' + child + '&timeoutMs=30000', { headers });
  await eventually(async () => {
    await td.daemon['scanForPromptStalls']();
    const listed = await api(td.port, td.token, '/sessions?waitingOnly=1');
    return (listed.body.sessions as { id: string }[]).some(s => s.id === child);
  }, 30000);
  expect((await waitForMail()).body.message).toMatchObject({ from: { id: child }, notice: { phase: 'first' } });
  const first = await api(td.port, td.token, '/messages/inbox', { headers });
  expect(first.body.messages).toEqual([]);
  const live = td.daemon['manager'].get(child)!;
  const serial = td.daemon['waitingReports'].get(child)!.serial;
  await live.resize(101, 25);
  await td.daemon['scanForPromptStalls']();
  expect(td.daemon['waitingReports'].get(child)?.serial).toBe(serial);
  clockOffsetMs += 900000; td.daemon['notices']?.tick();
  const reminder = await api(td.port, td.token, '/messages/inbox?markRead=false', { headers });
  expect(reminder.body.messages).toMatchObject([{ notice: { phase: 'reminder', episode: serial } }]);
  // The clock jump passed the resize deadline. Settle its scan in this test.
  await td.daemon['scanPromptSession'](live);
  expect(td.daemon['waitingReports'].get(child)?.serial).toBe(serial);
  const reminderId = (reminder.body.messages as { id: string }[])[0]!.id;
  const recovery = () => api(td.port, td.token, '/messages/claims', { body: { name, replace: true } });
  const fault = vi.spyOn(td.daemon['audit'], 'recordRequired').mockImplementation(() => { throw Error('generated audit fault'); });
  try {
    expect((await recovery()).status).toBe(503);
    expect(td.daemon['manager'].get(child)?.parent).toBe(claim.body.claimId);
  } finally { fault.mockRestore(); }
  clockOffsetMs += 900000;
  const replacement = await recovery();
  expect(replacement.status).toBe(201);
  const next = { 'x-shellpuppet-claim': String(replacement.body.claimId), 'x-shellpuppet-claim-secret': String(replacement.body.secret) };
  td.daemon['notices']?.tick();
  expect((await api(td.port, td.token, '/messages/inbox', { headers: next })).body.messages).toEqual([]);
  expect(td.daemon['mailbox'].outbox(child)).toContainEqual(expect.objectContaining({
    id: reminderId, state: 'withdrawn', withdrawalReason: 'parent-ended',
  }));
  clockOffsetMs += 900000; td.daemon['notices']?.tick();
  expect((await api(td.port, td.token, '/messages/inbox', { headers: next })).body.messages).toEqual([]);
  expect(td.daemon['manager'].get(child)?.parent).toBeUndefined();
}, 90000);

it('records an outside claim and an explicitly designated session separately from the starter', async () => {
  const claim = await api(td.port, td.token, '/messages/claims', { body: { name: 'outside-' + randomUUID().slice(0, 8) } });
  expect(claim.status).toBe(201);
  const headers = { 'x-shellpuppet-claim': String(claim.body.claimId), 'x-shellpuppet-claim-secret': String(claim.body.secret) };
  const first = await start(undefined, headers);
  expect(first.status).toBe(200);
  const count = td.daemon.liveSessions;
  const explicit = { command: process.execPath, args: ['-e', program, finished], cwd: home, shell: false,
    openViewer: false, parent: first.body.id };
  expect((await api(td.port, td.token, '/sessions', { headers, body: explicit })).status).toBe(400);
  expect((await start(String(first.body.id), { ...headers, 'x-shellpuppet-inside-session': '1' })).status).toBe(403);
  expect((await start(String(first.body.id), { ...headers, 'x-shellpuppet-session': String(first.body.id),
    'x-shellpuppet-session-token': randomUUID() })).status).toBe(403);
  expect((await start(String(first.body.id), { ...headers, 'x-shellpuppet-expected-instance': randomUUID() })).status).toBe(409);
  expect(td.daemon.liveSessions).toBe(count);
  const second = await start(String(first.body.id), headers);
  expect(second.status).toBe(200);
  const rows = (await api(td.port, td.token, '/sessions')).body.sessions;
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: first.body.id, parent: claim.body.claimId, parentKind: 'claim', parentRevision: 1 }),
    expect.objectContaining({ id: second.body.id, parent: first.body.id, parentKind: 'session', starter: claim.body.claimId }),
  ]));
});

it('refuses a selected parent at an older endpoint without trying its legacy start', async () => {
  const connection = { instanceId: randomUUID(), port: td.port, token: td.token, pid: process.pid, version: '0.5.5', warnings: [] };
  const seen: string[] = [];
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(input => {
    const path = new URL(typeof input === 'string' || input instanceof URL ? input : input.url).pathname;
    seen.push(path);
    return Promise.resolve(Response.json({}, { status: path === '/sessions' || path === '/launcher/launch' ? 200 : 404 }));
  });
  try {
    for (const path of ['/sessions', '/launcher/launch']) {
      const result = await request(connection, 'POST', path, { parent: 's4' }, { expectedInstanceId: connection.instanceId, autoStart: false });
      expect(result.status).toBe(404);
    }
    expect(seen).toEqual(['/v1/supervised/sessions', '/v1/supervised/launcher/launch']);
  } finally { send.mockRestore(); }
});

it('checks the observed instance from the CLI and MCP on both start forms', async () => {
  const id = await parentSession();
  const instance = String((await api(td.port, td.token, '/sessions')).body.instanceId);
  const claim = await api(td.port, td.token, '/messages/claims', { body: { name: adapter } });
  expect(claim.status).toBe(201);
  const proof = String(claim.body.claimId) + ':' + String(claim.body.secret);
  const env: NodeJS.ProcessEnv = { ...process.env, SHELLPUPPET_HOME: home };
  for (const key of ['SHELLPUPPET_SESSION', 'SHELLPUPPET_SESSION_TOKEN', 'SHELLPUPPET_DAEMON_INSTANCE', 'SHELLPUPPET_CLAIM']) delete env[key];
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [join(repoRoot, 'dist', 'cli', 'index.js'), ...args],
    { env, timeout: 60000, windowsHide: true });
  for (const key of ['SHELLPUPPET_SESSION', 'SHELLPUPPET_SESSION_TOKEN', 'SHELLPUPPET_DAEMON_INSTANCE', 'SHELLPUPPET_CLAIM']) {
    vi.stubEnv(key, undefined);
  }
  const shim = new McpServer({ name: 'generated', version: '1' });
  const close = registerTools(shim, { home, autoStart: false });
  const client = new Client({ name: 'generated-test', version: '1' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await shim.connect(serverSide); await client.connect(clientSide);
  try {
    const free = ['--no-shell', '--no-viewer', '--json', process.execPath, '-e', program, finished];
    const root = JSON.parse((await cli('start', ...free)).stdout) as { id: string };
    expect(td.daemon['manager'].get(root.id)?.summary()).toMatchObject({ launchOrigin: 'unattributed', parentStatus: 'unparented' });
    const outside = await client.callTool({ name: 'terminal_start', arguments: { command: process.execPath,
      args: ['-e', program, finished], cwd: home, shell: false, label: 'outside-mcp' } });
    expect(outside.isError).not.toBe(true);
    expect(td.daemon['manager'].list().find(row => row.label === 'outside-mcp'))
      .toMatchObject({ launchOrigin: 'unattributed', parentStatus: 'unparented' });
    const count = td.daemon.liveSessions;
    await expect(cli('start', '--parent', id, ...free)).rejects.toThrow(/daemon instance/);
    await expect(cli('launch', delegate, '--parent', id, '--parent-instance', instance)).rejects.toThrow();
    expect(td.daemon.liveSessions).toBe(count);
    env.SHELLPUPPET_CLAIM = proof;
    vi.stubEnv('SHELLPUPPET_CLAIM', proof);
    const freeChild = JSON.parse((await cli('start', '--parent', id, '--parent-instance', instance, ...free)).stdout) as { id: string };
    const named = JSON.parse((await cli('launch', delegate, '--json', '--parent', id, '--parent-instance', instance)).stdout) as { id: string };
    for (const child of [named, freeChild]) expect(td.daemon['manager'].get(child.id)?.parent).toBe(id);
    for (const body of [{ command: process.execPath, args: ['-e', program, finished], cwd: home, shell: false },
      { profile: delegate }]) {
      for (const parentInstance of [randomUUID(), instance]) {
        const result = await client.callTool({ name: 'terminal_start', arguments: { ...body, parent: id, parentInstance } });
        expect(result.isError === true).toBe(parentInstance !== instance);
      }
    }
    expect(td.daemon.liveSessions - count).toBe(4);
    expect((await dashboard(delegate, id, randomUUID())).status).toBe(409);
    const picked = await dashboard(delegate, id, instance);
    expect(picked.status).toBe(200);
    expect(td.daemon['manager'].get(String(picked.body.id))?.parent).toBe(id);
  } finally { vi.unstubAllEnvs(); await client.close(); await shim.close(); await close(); }
}, 180000);

it('inserts or records the held pause before the first feed entry on either start handler', async () => {
  clockOffsetMs += 60000;
  const parent = await parentSession(), instance = td.daemon['instanceId'];
  const manager = td.daemon['manager'];
  const finish = manager.finishStart.bind(manager);
  let expected: 'prompt' | 'stalled' = 'prompt';
  const observed: string[] = [];
  const dispositions = vi.spyOn(td.daemon['notices']['hooks'], 'audit');
  const subscribe = td.daemon.subscribeDashboardFeed(frame => {
    if (frame.type !== 'session-added') return;
    const mail = td.daemon['mailbox'].inbox(parent, { markRead: false }).find(m => m.from.id === frame.session.id);
    observed.push([frame.session.waitingOnPrompt ? 'prompt' : frame.session.stalled ? 'stalled' : 'absent',
      mail?.notice?.kind ?? (dispositions.mock.calls.some(([id, fields]) =>
        id === frame.session.id && fields.reason === 'not-allowed') ? 'denied' : 'absent')].join('/'));
  });
  const injection = vi.spyOn(manager, 'finishStart').mockImplementation(async (...args) => {
    const child = await finish(...args);
    if (expected === 'stalled') {
      vi.spyOn(child, 'stallAgeMs').mockReturnValue(1000);
      child['publishStall']({ reason: 'server-lost', since: new Date(now() - 1000).toISOString(), description: 'Generated stall' });
    } else {
      vi.spyOn(child, 'answerablePrompt').mockReturnValue(detectPrompt('Generated choice? [y/n]'));
    }
    return child;
  });
  try {
    for (const kind of ['prompt', 'stalled'] as const) {
      expected = kind;
      for (const launch of [() => start(parent), () => dashboard(delegate, parent, instance)]) {
        const result = await launch();
        expect(result.status).toBe(200);
        expect(observed.at(-1)).toBe(kind + '/' + kind);
      }
    }
    td.daemon['mailbox'].configure(true, () => false, new Set());
    expected = 'prompt';
    for (const launch of [() => start(parent), () => dashboard(delegate, parent, instance)]) {
      expect((await launch()).status).toBe(200);
      expect(observed.at(-1)).toBe('prompt/denied');
    }
  } finally { td.daemon['applyMessaging'](); subscribe(); dispositions.mockRestore(); injection.mockRestore(); }
}, 120000);

it('counts accepted mouse input on HTTP and the viewer independently of detector suppression', async () => {
  const parent = await parentSession();
  const result = await start(parent);
  expect(result.status).toBe(200);
  const id = String(result.body.id), child = td.daemon['manager'].get(id)!;
  const screen = detectPrompt('Generated choice? [y/n]');
  td.daemon['updatePromptState'](child, screen);
  const first = td.daemon['waitingReports'].get(id)!.serial;
  const detector = child.promptInputVersion(), before = child.reportInputRevision;
  const key = '\x1b[<0;3;4M';
  const input = (data: string) => api(td.port, td.token, '/sessions/' + id + '/input', { body: { data } });
  expect((await input('\x1b[I')).status).toBe(200);
  expect(child.reportInputRevision).toBe(before);
  expect((await input(key)).status).toBe(200);
  expect((await input('\x1b[I' + key)).status).toBe(200);
  const ws = await connectWs(td.port, id, td.token);
  try {
    ws.ws.send(Buffer.from([27, 91, 77, 32, 36, 36]));
    ws.ws.send(key + '\x1b[O');
    await eventually(() => child.reportInputRevision === before + 4, 15000);
    expect(child.promptInputVersion()).toBe(detector);
    td.daemon['updatePromptState'](child, screen);
    expect(td.daemon['waitingReports'].get(id)?.serial).not.toBe(first);
    expect(child.promptInputVersion()).toBe(detector);
    td.daemon['updatePromptState'](child, null);
    td.daemon['updatePromptState'](child, screen);
    expect(td.daemon['waitingReports'].get(id)?.serial).not.toBe(first);
  } finally { ws.close(); }
}, 90000);

it('reconciles live permission and interval edits and reports the effective interval', async () => {
  const parent = await parentSession(), child = await start(parent);
  expect(child.status).toBe(200);
  const reload = td.daemon['reload']!;
  const id = String(child.body.id), session = td.daemon['manager'].get(id)!;
  const apply = async (allow: string[], minutes: number, dialogs: { name: string; title: string; choices: string }[] = []) => {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ viewer: { launchMode: 'no-window' },
      launcher: { profiles, sessionLaunch: [chair, adapter], launchesPerMinute: 40 },
      messaging: { enabled: true, allow }, prompts: { dialogs }, supervision: { reminderMinutes: minutes } }));
    await td.daemon['configWatcher']!.request();
    expect(reload.status.outcome).toBe('applied');
  };
  const inbox = () => td.daemon['mailbox'].inbox(parent, { markRead: true }).filter(m => m.from.id === id);
  const readNotice = async () => {
    const next = await td.daemon['mailbox'].waitForMessage(parent, { from: id, timeoutMs: 30_000 });
    return next?.notice;
  };
  const renderer = session['renderer'];
  const pending = vi.spyOn(session, 'noticeObservationPending', 'get');
  const editWhilePending = (minutes: number) => pending.withImplementation(() => true, async () => {
    await apply(['parent-child'], minutes);
    // Another session's resize grace timer can scan every child before delivery.
    await td.daemon['scanForPromptStalls']();
    expect(inbox()).toEqual([]);
  });
  try {
    await apply([], 15);
    // The scanner takes a snapshot, while notice admission reads getScreen().
    await renderer.write('Generated choice? [y/n]');
    await td.daemon['scanPromptSession'](session);
    const episode = td.daemon['waitingReports'].get(id)?.serial;
    expect(episode).toBeDefined();
    expect(inbox()).toEqual([]);
    await editWhilePending(15);
    expect(await readNotice()).toMatchObject({ phase: 'first', episode });
    clockOffsetMs += 60000;
    await editWhilePending(1);
    expect(await readNotice()).toMatchObject({ phase: 'reminder', episode });
    const report = await api(td.port, td.token, '/environment?include=config');
    expect(report.body.supervision).toEqual({ reminderMinutes: 1 });

    await renderer.write('\x1b[2J\x1b[HGenerated approval\r\nAllow    Decline');
    await apply([], 1, [{ name: 'generated', title: '^Generated approval$', choices: '^Allow +Decline$' }]);
    expect(td.daemon['waitingReports'].get(id)).toBeDefined();
    expect(inbox()).toEqual([]);
    await apply(['parent-child'], 1);
    expect(inbox()).toEqual([]);
    expect(td.daemon['waitingReports'].has(id)).toBe(false);
  } finally { pending.mockRestore(); await apply(['parent-child'], 15); }
}, 90000);

it('refuses an earlier parent after restart with either the old or the current instance', async () => {
  const selected = await parentSession();
  const previous = await api(td.port, td.token, '/sessions');
  expect(previous.body.sessions).toEqual(expect.arrayContaining([expect.objectContaining({ id: selected, exited: false })]));
  const expected = String(previous.body.instanceId);
  writeFileSync(finished, '');
  await eventually(() => td.daemon['manager'].list().every(s => s.exited), 30000);
  await td.daemon.stop();
  const stopNext = join(home, 'finished-next');
  td = await startTestDaemon({ home, audit: createAuditor(home), messaging: { enabled: true, allow: ['parent-child'] } });
  try {
    const claim = await api(td.port, td.token, '/messages/claims', { body: { name: 'next-' + randomUUID().slice(0, 8) } });
    expect(claim.status).toBe(201);
    const headers = { 'x-shellpuppet-claim': String(claim.body.claimId), 'x-shellpuppet-claim-secret': String(claim.body.secret) };
    const body = { command: process.execPath, args: ['-e', program, stopNext], shell: false, openViewer: false, cwd: home };
    const live = await api(td.port, td.token, '/sessions', { headers, body });
    expect(live.status).toBe(200);
    expect(live.body.id).not.toBe(selected);
    const next = await api(td.port, td.token, '/sessions');
    expect(next.body.instanceId).not.toBe(expected);
    for (const instance of [expected, String(next.body.instanceId)]) {
      const reply = await api(td.port, td.token, '/v1/supervised/sessions', { body: { ...body, parent: selected },
        headers: { ...headers, 'x-shellpuppet-expected-instance': instance } });
      expect(reply).toEqual({ status: 409, body: { error: `Session ${selected} belonged to an earlier daemon run and has ended.` } });
    }
    expect(td.daemon.liveSessions).toBe(1);
  } finally { writeFileSync(stopNext, ''); }
}, 120000);

it('uses the legacy free-form start once for an unattributed client and protects constrained starts', async () => {
  const connection = { instanceId: randomUUID(), port: td.port, token: td.token, pid: process.pid, version: '0.5.5', warnings: [] };
  const routes: string[] = [];
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(input => {
    const path = new URL(typeof input === 'string' || input instanceof URL ? input : input.url).pathname;
    routes.push(path);
    return Promise.resolve(path === '/sessions' ? Response.json({ id: 's1' }) :
      Response.json({ error: 'Not found.', path }, { status: 404 }));
  });
  try {
    for (const key of ['SHELLPUPPET_SESSION', 'SHELLPUPPET_SESSION_TOKEN', 'SHELLPUPPET_DAEMON_INSTANCE', 'SHELLPUPPET_CLAIM']) {
      vi.stubEnv(key, undefined);
    }
    const body = { command: process.execPath, parent: undefined };
    expect((await request(connection, 'POST', '/sessions', body)).status).toBe(200);
    const instance = await request(connection, 'POST', '/sessions', body, { expectedInstanceId: connection.instanceId });
    expect(instance.status).toBe(404);
    expect((instance.body as { error: string }).error).toContain('supervised starts');
    const claim = 'claim_' + randomUUID().replaceAll('-', '') + ':generated';
    expect((await request(connection, 'POST', '/sessions', body, { claim })).status).toBe(404);
    vi.stubEnv('SHELLPUPPET_SESSION_TOKEN', 'generated');
    expect((await request(connection, 'POST', '/sessions', body)).status).toBe(404);
    expect(routes).toEqual(['/sessions', '/v1/supervised/sessions', '/v1/supervised/sessions', '/v1/supervised/sessions']);
  } finally { send.mockRestore(); vi.unstubAllEnvs(); }
});

describe('claim expiry with a retained child', () => {
  let privateDaemon: TestDaemon;
  let now = Date.now();
  let completedExit: string;
  let runningExit: string;

  beforeAll(async () => {
    privateDaemon = await startTestDaemon({ now: () => now, monotonicNow: () => now,
      messaging: { enabled: true, allow: ['parent-child'], claimIdleMinutes: 1 } });
    completedExit = join(privateDaemon.home, 'completed-finished');
    runningExit = join(privateDaemon.home, 'running-finished');
  }, 60_000);

  afterAll(async () => {
    if (!privateDaemon) return;
    try {
      writeFileSync(completedExit, '');
      writeFileSync(runningExit, '');
      await eventually(() => privateDaemon.daemon.liveSessions === 0, 10_000);
    } finally { await privateDaemon.stop(); }
  }, 60_000);

  it('unlinks both the retained completed child and the running child when their claim expires', async () => {
    const { port, token, daemon, home: cwd } = privateDaemon;
    const claim = await api(port, token, '/messages/claims', { body: { name: 'retained-' + randomUUID().slice(0, 8) } });
    expect(claim.status).toBe(201);
    const id = String(claim.body.claimId);
    const headers = { 'x-shellpuppet-claim': id, 'x-shellpuppet-claim-secret': String(claim.body.secret) };
    const launch = (exitFile: string) => api(port, token, '/sessions', { headers, body: { command: process.execPath,
      args: ['-e', program, exitFile], cwd, shell: false, openViewer: false } });
    const completed = await launch(completedExit);
    expect(completed.status).toBe(200);
    const running = await launch(runningExit);
    expect(running.status).toBe(200);
    writeFileSync(completedExit, '');
    await eventually(() => daemon['manager'].get(String(completed.body.id))?.exited === true, 30000);
    const ids = [String(completed.body.id), String(running.body.id)];
    const updates: string[] = [];
    const off = daemon.subscribeDashboardFeed(frame => {
      if (frame.type === 'session-updated' && ids.includes(frame.session.id) && frame.changed.includes('parent')) updates.push(frame.session.id);
    });
    try {
      const rows = async () => (await api(port, token, '/sessions')).body.sessions as Record<string, unknown>[];
      const before = await rows();
      for (const child of ids) expect(before.find(row => row.id === child)).toMatchObject({ parent: id, parentRevision: 1, starter: id });
      now += 60_001;
      daemon['lapseIdleClaims']();
      expect(daemon['mailbox'].participant(id)).toBeUndefined();
      const after = await rows();
      for (const [index, child] of ids.entries()) {
        const row = after.find(item => item.id === child);
        expect(row).toMatchObject({ parentStatus: 'unparented', parentRevision: 2, starter: id, exited: index === 0 });
        expect(row).not.toHaveProperty('parent');
      }
      expect(updates.sort()).toEqual([...ids].sort());
    } finally { off(); }
  }, 60000);
});
