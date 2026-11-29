/**
 * Dashboard launch profiles: the route, its caps, the environment it copies
 * and the folder it chooses (design §4.3, §5.1; ADR-009).
 *
 * The page names a profile and nothing else. Every test here starts from a
 * real dashboard cookie and proof, so the route is exercised exactly as the
 * page will call it.
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createAuditor } from '../../src/daemon/audit.js';
import { parseDaemonConfig } from '../../src/daemon/config.js';
import type { MessagingConfig } from '../../src/daemon/config.js';
import { createFileLogger } from '../../src/daemon/logger.js';
import { chooseFolder } from '../../src/daemon/folderPicker.js';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { captureDashboard } from './dashboardCapture.js';
import { readDaemonState } from '../../src/daemon/paths.js';
import type { LauncherConfig } from '../../src/daemon/launchProfiles.js';
import type { PolicyConfig, SessionEnvMode } from '../../src/core/types.js';
import type { SessionOptions } from '../../src/core/types.js';
import type { Session } from '../../src/core/session.js';
import {
  api,
  connectWsWithCookie,
  eventually,
  interactiveShell,
  makeTempHome,
  redeemViewerUrl,
  repoRoot,
  startTestDaemon,
} from './helpers.js';
import type { TestDaemon } from './helpers.js';

const execFileAsync = promisify(execFile);

it('starts the replacement relative program without the previous conversation ID after a cwd edit', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  let viewerUrl = '';
  const td = await startTestDaemon({ launcher: url => {
    viewerUrl = url;
    return Promise.resolve({ launched: true, mode: 'isolated-app' });
  } });
  try {
    const configure = async (dir: string) => {
      const cwd = path.join(td.home, dir);
      fs.mkdirSync(cwd);
      fs.writeFileSync(path.join(cwd, 'resume.mjs'),
        "import { writeFileSync } from 'node:fs'; writeFileSync('received.json', JSON.stringify(process.argv.slice(2)));");
      const profile = { name: 'work', cwd, command: process.execPath, shell: false, args: ['resume.mjs'], resume: ['{id}'] };
      fs.writeFileSync(path.join(td.home, 'config.json'), JSON.stringify({ launcher: { profiles: [profile] } }));
      await td.daemon['configWatcher']!.request();
      expect(td.daemon['reload']!.status.outcome).toBe('applied');
    };
    await configure('first');
    expect((await api(td.port, td.token, '/dashboard/open', { body: {} })).status).toBe(200);
    const result = await captureDashboard({ browser, viewerUrl, width: 1000, height: 700, drive: true, probeOnly: true,
      timeoutMs: 35_000, probe: "document.getElementById('profile')?.value === 'work'", interact: async ({ evaluate }) => {
        await evaluate("document.getElementById('resume-id').value = 'first-conversation'");
        await evaluate("window.oldProfileOption = document.getElementById('profile').selectedOptions[0]");
        await configure('second');
        await eventually(async () => await evaluate('window.oldProfileOption.isConnected') === false);
        const id = await evaluate("document.getElementById('resume-id').value");
        await evaluate("document.getElementById('start').click()");
        return id;
      } });
    const receipt = path.join(td.home, 'second', 'received.json');
    await eventually(() => fs.existsSync(receipt), 12_000);
    expect(JSON.parse(fs.readFileSync(receipt, 'utf8'))).toEqual([]);
    expect(result.probe).toBe('');
  } finally { await td.stop(); }
});
const ensureDaemonFixture = path.join(repoRoot, 'test', 'integration', 'fixtures', 'ensure-daemon.mjs');
const argvEchoFixture = path.join(repoRoot, 'test', 'integration', 'fixtures', 'argv-echo.mjs');
const argvValues = [
  'with space', 'x=with space', 'say "hello"', '"quoted space"', 'trailing\\', 'with space\\',
  '%PATH%', '^', '&', '|', '<', '>', "single'quote", '', 'café 漢字',
];

interface RawResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface LaunchDaemon extends TestDaemon {
  cookie: string;
  proof: string;
  logPath: string;
  urls: string[];
}

const running: LaunchDaemon[] = [];
const tempDirs: string[] = [];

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
});

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Parse profile entries the way the daemon does, insisting they all load. */
function profilesOf(entries: unknown[]): LauncherConfig {
  const { config, problems } = parseDaemonConfig({ launcher: { profiles: entries } });
  expect(problems).toEqual([]);
  if (config.launcher === undefined) throw new Error('launcher did not parse');
  return config.launcher;
}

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
        // Each request owns its connection: a reused idle one can be closed by the server as the request is sent.
        agent: false,
        headers: { host: `127.0.0.1:${String(port)}`, connection: 'close', ...headers },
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

function csrfMeta(html: string): string | null {
  const match = /<meta name="sp-csrf" content="([^"]*)">/.exec(html);
  return match === null ? null : (match[1] ?? '');
}

function navigationHeaders(): Record<string, string> {
  return {
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
    'sec-fetch-site': 'none',
  };
}

async function startLaunchDaemon(options: {
  launcher?: LauncherConfig;
  policy?: PolicyConfig;
  daemonEnv?: NodeJS.ProcessEnv;
  sessionEnv?: SessionEnvMode;
  folderPicker?: (signal: AbortSignal) => Promise<string | null>;
  folderPickerTimeoutMs?: number;
  dashboardSessionFactory?: (options: SessionOptions) => Session;
  now?: () => number;
  messaging?: MessagingConfig;
} = {}): Promise<LaunchDaemon> {
  const home = makeTempHome('dash-launch-');
  const logPath = path.join(home, 'daemon.log');
  const urls: string[] = [];
  const daemon = await startTestDaemon({
    home,
    logger: createFileLogger(logPath),
    audit: createAuditor(home),
    ...(options.policy !== undefined ? { policy: options.policy } : {}),
    ...(options.messaging !== undefined ? { messaging: options.messaging } : {}),
    ...(options.daemonEnv !== undefined ? { daemonEnv: options.daemonEnv } : {}),
    ...(options.sessionEnv !== undefined ? { sessionEnv: options.sessionEnv } : {}),
    launchProfiles: options.launcher ?? { profiles: [], problems: [] },
    ...(options.folderPicker === undefined ? {} : { folderPicker: options.folderPicker }),
    ...(options.folderPickerTimeoutMs === undefined ? {} : { folderPickerTimeoutMs: options.folderPickerTimeoutMs }),
    ...(options.dashboardSessionFactory === undefined ? {} : { dashboardSessionFactory: options.dashboardSessionFactory }),
    ...(options.now === undefined ? {} : { now: options.now }),
    viewer: { launchMode: 'no-window' },
    promptScanIntervalMs: 600_000,
    idleCheckIntervalMs: 600_000,
    launcher: (url) => {
      urls.push(url);
      return Promise.resolve({ launched: true, mode: 'isolated-app' as const, browser: 'mock' });
    },
  });

  const opened = await api(daemon.port, daemon.token, '/dashboard/open', {
    method: 'POST',
    body: {},
  });
  expect(opened.status).toBe(200);
  const url = urls.at(-1) ?? '';
  const grant = new URL(url).searchParams.get('dt') ?? '';
  const redeemed = await raw(daemon.port, 'GET', `/dashboard?dt=${grant}`, navigationHeaders());
  expect(redeemed.status).toBe(303);
  const cookie = cookiePair(redeemed.headers);
  const page = await raw(daemon.port, 'GET', '/dashboard', { ...navigationHeaders(), cookie });
  expect(page.status).toBe(200);
  const proof = csrfMeta(page.body) ?? '';
  expect(cookie).toMatch(/^sp_dash=/);
  expect(proof).toMatch(/^[0-9a-f]{64}$/);

  const wrapped = Object.assign(daemon, { cookie, proof, logPath, urls });
  running.push(wrapped);
  return wrapped;
}

function launchHeaders(
  daemon: LaunchDaemon,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    'content-type': 'application/json',
    cookie: daemon.cookie,
    'x-shellpuppet-csrf': daemon.proof,
    origin: `http://127.0.0.1:${String(daemon.port)}`,
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
    ...extra,
  };
}

function launchRaw(
  daemon: LaunchDaemon,
  body: string,
  extra: Record<string, string> = {},
): Promise<RawResult> {
  return raw(daemon.port, 'POST', '/dashboard/launch', launchHeaders(daemon, extra), body);
}

function launch(
  daemon: LaunchDaemon,
  body: Record<string, unknown>,
  extra: Record<string, string> = {},
): Promise<RawResult> {
  return launchRaw(daemon, JSON.stringify(body), extra);
}

function pickFolder(daemon: LaunchDaemon, profile = 'open', extra: Record<string, string> = {}): Promise<RawResult> {
  return raw(daemon.port, 'POST', '/dashboard/folder-picker', launchHeaders(daemon, extra), JSON.stringify({ profile }));
}

function readProfiles(
  daemon: LaunchDaemon,
  extra: Record<string, string> = {},
): Promise<RawResult> {
  return raw(daemon.port, 'GET', '/dashboard/profiles', {
    cookie: daemon.cookie,
    'x-shellpuppet-csrf': daemon.proof,
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
    ...extra,
  });
}

async function sessionIds(daemon: TestDaemon): Promise<string[]> {
  const list = await api(daemon.port, daemon.token, '/sessions');
  expect(list.status).toBe(200);
  return ((list.body['sessions'] as { id: string }[] | undefined) ?? []).map((session) => session.id);
}

async function screenOf(daemon: TestDaemon, id: string): Promise<string> {
  const snapshot = await api(daemon.port, daemon.token, `/sessions/${id}/snapshot`);
  expect(snapshot.status).toBe(200);
  const screen = snapshot.body['screen'];
  return typeof screen === 'string' ? screen : '';
}

async function waitForScreen(daemon: TestDaemon, id: string, needle: string): Promise<void> {
  await eventually(async () => (await screenOf(daemon, id)).includes(needle), 15_000);
}

function auditEntries(home: string): Record<string, unknown>[] {
  const file = path.join(home, 'audit.log');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function refusalReasons(home: string): string[] {
  return auditEntries(home)
    .filter((line) => line['action'] === 'refuse')
    .map((line) => String((line['meta'] as Record<string, unknown> | undefined)?.['reason']));
}

/**
 * Stand-in live sessions for the default thirty-two cap. They spawn no
 * process; the cap reads only `liveCount`, and these are shaped so the
 * daemon's teardown skips a tree kill and releases them cleanly.
 */
function padLiveSessions(daemon: TestDaemon, count: number): void {
  const manager = (daemon.daemon as unknown as {
    manager: { sessions: Map<string, unknown> };
  }).manager;
  for (let index = 0; index < count; index++) {
    manager.sessions.set(`pad${String(index)}`, {
      id: `pad${String(index)}`,
      exited: false,
      programEnded: true,
      pid: 0,
      kill: () => Promise.resolve(),
      startedProgramPid: () => Promise.resolve(null),
    });
  }
}

/** A start accepted by the HTTP route, without a ConPTY worker. Rate caps
 * concern accepted requests, while the maxSessions case below uses real PTYs.
 */
function standInStart(options: SessionOptions, id: string): Session {
  return {
    id, label: options.label ?? options.command,
    startedProgramPid: () => Promise.resolve(process.pid),
    summary: () => ({ id, label: options.label ?? options.command, purpose: '', startedBy: 'dashboard',
      agent: null, command: options.command, args: options.args ?? [], cols: 80, rows: 24,
      ready: true, readyReason: 'not-tracked', geometryHeld: false, exited: false,
      exitCode: null, watchers: 0, createdAt: new Date().toISOString() }),
    onExit: () => () => undefined, onReady: () => () => undefined,
    onStall: () => () => undefined,
  } as unknown as Session;
}

describe('the body names a profile and cannot widen it', () => {
  it('passes literal arguments in a direct profile and shell text in a wrapped profile', async () => {
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([
        { name: 'direct', command: process.execPath, args: [argvEchoFixture, '"quoted space"'], shell: false },
        { name: 'wrapped', command: process.execPath, args: [argvEchoFixture, 'x=with space'], shell: true },
      ]),
    });
    for (const [profile, expected] of [
      ['direct', ['"quoted space"']],
      ['wrapped', ['x=with', 'space']],
    ] as const) {
      const started = await launch(daemon, { profile });
      expect(started.status).toBe(200);
      const id = String((JSON.parse(started.body) as { id: string }).id);
      const waited = await api(daemon.port, daemon.token, `/sessions/${id}/wait?text=ARGV%3D&timeout=20000`);
      expect(waited.body['matched']).toBe(true);
      const row = (await screenOf(daemon, id)).split('\n').find((line) => line.startsWith('ARGV='));
      expect(row).toBeDefined();
      expect(JSON.parse(row!.slice(5).trimEnd())).toEqual(expected);
    }
  }, 60_000);

  it('passes the complete argument set through a direct launch profile', async () => {
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([
        { name: 'all-args', command: process.execPath, args: [argvEchoFixture, ...argvValues], shell: false },
      ]),
    });
    const started = await launch(daemon, { profile: 'all-args' });
    expect(started.status).toBe(200);
    const id = String((JSON.parse(started.body) as { id: string }).id);
    const waited = await api(daemon.port, daemon.token, `/sessions/${id}/wait?text=ARGV%3D&timeout=20000`);
    expect(waited.body['matched']).toBe(true);
    const rows = (await screenOf(daemon, id)).split('\n');
    const first = rows.findIndex((line) => line.startsWith('ARGV='));
    expect(first).toBeGreaterThanOrEqual(0);
    const json = rows.slice(first).map((line) => line.trimEnd()).join('').slice(5).trimEnd();
    expect(JSON.parse(json)).toEqual(argvValues);
  }, 60_000);

  it('refuses a command, a missing profile and extra arguments, then starts the profile', async () => {
    const dir = makeDir('dash-launch-cwd-');
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([
        {
          name: 'shell',
          command: process.execPath,
          args: ['-e', 'setInterval(() => {}, 200)'],
          shell: false,
          cwd: dir,
          label: 'A quiet shell',
        },
      ]),
    });

    const before = await sessionIds(daemon);
    for (const body of [
      { profile: 'shell', command: 'calc' },
      { command: 'calc' },
      { profile: 'shell', args: ['/c', 'calc'] },
    ]) {
      const refused = await launch(daemon, body);
      expect(refused.status).toBe(400);
      expect(await sessionIds(daemon)).toEqual(before);
    }

    const started = await launch(daemon, { profile: 'shell' });
    expect(started.status).toBe(200);
    const body = JSON.parse(started.body) as Record<string, unknown>;
    expect(String(body['id'])).toMatch(/^s\d+$/);
    expect(body['open']).toBe('grid');
    expect(body['profile']).toBe('shell');
    expect(await sessionIds(daemon)).toHaveLength(before.length + 1);

    const entry = auditEntries(daemon.home).find(
      (line) => line['actor'] === 'dashboard' && line['action'] === 'start',
    );
    expect(entry).toBeDefined();
    expect(entry?.['meta']).toMatchObject({ profile: 'shell', command: process.execPath });
    expect(JSON.stringify(entry)).not.toContain('calc');
  });

  it('refuses the profile list and the launch without the document proof or from a foreign origin', async () => {
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([{ name: 'shell', command: process.execPath, args: ['-e', '0'], shell: false }]),
    });
    const before = await sessionIds(daemon);

    const noProof = await readProfiles(daemon, { 'x-shellpuppet-csrf': '' });
    expect(noProof.status).toBe(403);
    const noProofLaunch = await launch(daemon, { profile: 'shell' }, { 'x-shellpuppet-csrf': '' });
    expect(noProofLaunch.status).toBe(403);
    expect(await sessionIds(daemon)).toEqual(before);

    const foreign = await launch(
      daemon,
      { profile: 'shell' },
      { origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' },
    );
    expect(foreign.status).toBe(403);
    expect(await sessionIds(daemon)).toEqual(before);

    const form = await launch(
      daemon,
      { profile: 'shell' },
      { 'content-type': 'application/x-www-form-urlencoded' },
    );
    expect(form.status).toBe(415);
    expect(await sessionIds(daemon)).toEqual(before);
  });
});

describe('dashboard session names', () => {
  it('numbers repeated profile names and renames with dashboard authority', async () => {
    const identityFile = path.join(makeDir('chair-role-'), 'identity.json');
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([{ name: 'lead', command: process.execPath,
        args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(identityFile)}, JSON.stringify({id:process.env.SHELLPUPPET_SESSION,token:process.env.SHELLPUPPET_SESSION_TOKEN}));setInterval(() => {}, 1000)`],
        shell: false, role: 'chair' }]),
      messaging: { enabled: true, allow: [{ group: 'chairs', members: ['outside'], roles: ['chair'] }] },
    });
    const first = await launch(daemon, { profile: 'lead' });
    await eventually(() => fs.existsSync(identityFile));
    const identity = JSON.parse(fs.readFileSync(identityFile, 'utf8')) as { id: string; token: string };
    const second = await launch(daemon, { profile: 'lead' });
    const third = await launch(daemon, { profile: 'lead', name: 'lead' });
    expect([first.status, second.status, third.status]).toEqual([200, 200, 200]);
    const ids = [first, second, third].map((response) => String((JSON.parse(response.body) as Record<string, unknown>)['id']));
    const listed = await api(daemon.port, daemon.token, '/sessions');
    const summaries = listed.body['sessions'] as { id: string; name: string; label: string; role: string }[];
    expect(ids.map((id) => summaries.find((summary) => summary.id === id)?.name)).toEqual(['lead', 'lead-2', 'lead-3']);
    expect(summaries.find((summary) => summary.id === ids[0])?.role).toBe('chair');
    const child = await launch(daemon, { profile: 'lead', name: 'child' }, {
      'x-shellpuppet-session': identity.id, 'x-shellpuppet-session-token': identity.token,
    });
    expect(child.status).toBe(200);
    const childId = String((JSON.parse(child.body) as Record<string, unknown>)['id']);
    const withChild = await api(daemon.port, daemon.token, '/sessions');
    expect((withChild.body['sessions'] as { id: string; role: string; parent?: string }[])
      .find((summary) => summary.id === childId)).toMatchObject({ role: 'delegate', parent: ids[0] });

    const route = `/dashboard/sessions/${ids[0]}/rename`;
    expect((await raw(daemon.port, 'POST', route, { origin: `http://127.0.0.1:${String(daemon.port)}` }, '{"name":"new-lead"}')).status).toBe(401);
    expect((await raw(daemon.port, 'POST', route, launchHeaders(daemon, { 'x-shellpuppet-csrf': '' }), '{"name":"new-lead"}')).status).toBe(403);
    expect((await raw(daemon.port, 'POST', route, launchHeaders(daemon), '{"name":"outside"}')).status).toBe(400);
    expect((await raw(daemon.port, 'POST', route, launchHeaders(daemon), '{"name":"lead-2"}')).status).toBe(409);
    expect((await raw(daemon.port, 'POST', route, launchHeaders(daemon), '{"name":"new-lead"}')).status).toBe(200);
    const after = await api(daemon.port, daemon.token, '/sessions');
    const changed = (after.body['sessions'] as { id: string; name: string; label: string }[]).find((summary) => summary.id === ids[0]);
    expect(changed).toMatchObject({ name: 'new-lead', label: 'new-lead' });
    expect(auditEntries(daemon.home).some((entry) => entry['action'] === 'rename' &&
      (entry['meta'] as Record<string, unknown>)['oldName'] === 'lead')).toBe(true);
    const fourth = await launch(daemon, { profile: 'lead', name: 'lead' });
    expect(fourth.status).toBe(200);
    const latest = await api(daemon.port, daemon.token, '/sessions');
    const fourthId = String((JSON.parse(fourth.body) as Record<string, unknown>)['id']);
    expect((latest.body['sessions'] as { id: string; name: string }[]).find((summary) => summary.id === fourthId)?.name).toBe('lead');
    expect((await api(daemon.port, daemon.token, `/sessions/${childId}`, { method: 'DELETE' })).status).toBe(200);
    expect((await raw(daemon.port, 'POST', `/dashboard/sessions/${childId}/rename`,
      launchHeaders(daemon), '{"name":"ended-child"}')).status).toBe(404);
  }, 90_000);
});

describe('a bad profile is left out and its siblings load', () => {
  const badProfile = { name: 'bad-entry', command: 'cmd.exe', surprise: true };

  it('names every bad entry and still starts the valid one', async () => {
    const dir = makeDir('dash-launch-good-');
    const { config, problems } = parseDaemonConfig({
      launcher: {
        profiles: [
          badProfile,
          { name: 'Bad Name', command: 'cmd.exe' },
          { name: 'both-ready', command: 'cmd.exe', readyText: 'x', readyQuiet: 10 },
          { name: 'ask-no-folders', command: 'cmd.exe', cwd: 'ask' },
          {
            name: 'good',
            command: process.execPath,
            args: ['-e', 'setInterval(() => {}, 200)'],
            shell: false,
            cwd: dir,
          },
        ],
      },
    });
    const text = problems.join('\n');
    for (const name of [badProfile.name, 'Bad Name', 'both-ready', 'ask-no-folders']) {
      expect(text).toContain(name);
    }
    expect(text).not.toContain('unknown key "launcher"');
    expect(config.launcher?.profiles.map((profile) => profile.name)).toEqual(['good']);

    const daemon = await startLaunchDaemon({ launcher: config.launcher });
    const list = await readProfiles(daemon);
    expect(list.status).toBe(200);
    const body = JSON.parse(list.body) as {
      profiles: { name: string }[];
      problems: string[];
    };
    expect(body.profiles.map((profile) => profile.name)).toEqual(['good']);
    expect(body.problems).toContain('launcher.profiles[0] ("bad-entry") was left out: it has an unknown key "surprise"');

    const bad = await launch(daemon, { profile: badProfile.name });
    expect(bad.status).toBe(400);
    const good = await launch(daemon, { profile: 'good' });
    expect(good.status).toBe(200);
  });

  it('the real daemon logs the index and reason for a bad profile at start', async () => {
    const home = makeTempHome('dash-launch-log-');
    const tmp = path.join(home, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        viewer: { launchMode: 'no-window' },
        launcher: {
          profiles: [
            badProfile,
            { name: 'good-entry', command: process.execPath, shell: false },
          ],
        },
      }),
    );
    try {
      await execFileAsync(process.execPath, [ensureDaemonFixture], {
        env: { ...process.env, SHELLPUPPET_HOME: home, TEMP: tmp, TMP: tmp },
        timeout: 30_000,
      });
      const logPath = path.join(home, 'daemon.log');
      const problem = 'launcher.profiles[0] contains an unsupported key.';
      const log = fs.readFileSync(logPath, 'utf8');
      const entries = log.trim().split('\n').map(line => JSON.parse(line) as { message: string; meta?: { problem?: string } });
      expect(entries.filter(entry => entry.message === 'CONFIG PROBLEM').map(entry => entry.meta?.problem)).toEqual([problem]);
      expect(log).not.toContain(badProfile.name);
      expect(log).not.toContain('surprise');
      expect(log).not.toContain('unknown key "launcher"');
    } finally {
      const state = readDaemonState(home);
      if (state !== null) {
        try {
          await api(state.port, state.token, '/daemon/shutdown', { body: { force: true } });
        } catch {
          // The daemon has already gone.
        }
      }
      try {
        fs.rmSync(home, { recursive: true, force: true });
      } catch {
        // Windows can hold the log open for a moment.
      }
    }
  });
});

describe('policy sees the real command, and both caps bite', () => {
  it('refuses a denied profile and one outside the allowlist, and audits the real command', async () => {
    const daemon = await startLaunchDaemon({
      policy: { mode: 'allowlist', allow: ['node'] },
      launcher: profilesOf([
        { name: 'blocked', command: 'forbidden-program', shell: false },
        {
          name: 'denied',
          command: process.execPath,
          args: ['--dangerously-skip-permissions'],
          shell: false,
          policy: { deny: ['--dangerously'] },
        },
        {
          name: 'allowed',
          command: process.execPath,
          args: ['-e', 'setInterval(() => {}, 200)'],
          shell: false,
        },
      ]),
    });

    const blocked = await launch(daemon, { profile: 'blocked' });
    expect(blocked.status).toBe(403);
    expect(blocked.body).toContain('not on the allowlist');
    expect(blocked.body).toContain('forbidden-program');

    const denied = await launch(daemon, { profile: 'denied' });
    expect(denied.status).toBe(403);
    expect(JSON.parse(denied.body)).toEqual({
      error: 'Command refused by deny rule launcher.profiles[1].policy.deny[0].',
    });

    const allowed = await launch(daemon, { profile: 'allowed' });
    expect(allowed.status).toBe(200);
    const entry = auditEntries(daemon.home).find(
      (line) => line['actor'] === 'dashboard' && line['action'] === 'start',
    );
    expect(entry?.['meta']).toMatchObject({ command: process.execPath });
    expect(JSON.stringify(entry)).not.toContain('cmd.exe /c');
  });

  it('applies policy.maxSessions as the live cap', async () => {
    const daemon = await startLaunchDaemon({
      policy: { mode: 'allow-all', maxSessions: 1 },
      launcher: profilesOf([
        {
          name: 'quiet',
          command: process.execPath,
          args: ['-e', 'setInterval(() => {}, 200)'],
          shell: false,
        },
      ]),
    });
    const first = await api(daemon.port, daemon.token, '/sessions', {
      body: {
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 200)'],
        shell: false,
        openViewer: false,
      },
    });
    expect(first.status).toBe(200);

    const before = await sessionIds(daemon);
    const refused = await launch(daemon, { profile: 'quiet' });
    expect(refused.status).toBe(403);
    expect(refused.body).toContain('Session limit reached (1 live sessions)');
    expect(await sessionIds(daemon)).toEqual(before);
  });

  it('refuses at thirty-two live sessions when no maxSessions is set', async () => {
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([
        {
          name: 'quiet',
          command: process.execPath,
          args: ['-e', 'setInterval(() => {}, 200)'],
          shell: false,
        },
      ]),
    });
    padLiveSessions(daemon, 32);
    const refused = await launch(daemon, { profile: 'quiet' });
    expect(refused.status).toBe(403);
    expect(refused.body).toContain('Session limit reached (32 live sessions)');
    expect(refused.body).toContain('policy.maxSessions');
  });

  it('accepts eight launches in a minute, refuses the ninth, and leaves the client token uncapped', async () => {
    const now = Date.now();
    let created = 0;
    const daemon = await startLaunchDaemon({
      now: () => now,
      dashboardSessionFactory: (options) => standInStart(options, `quick-${String(++created)}`),
      launcher: profilesOf([
        {
          name: 'quick',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          shell: false,
        },
      ]),
    });
    for (let index = 0; index < 8; index++) {
      const started = await launch(daemon, { profile: 'quick' });
      expect(started.status).toBe(200);
    }
    const beforeNinth = await sessionIds(daemon);
    const ninth = await launch(daemon, { profile: 'quick' });
    expect(ninth.status).toBe(429);
    expect(created).toBe(8);
    expect(ninth.body).toContain(
      'Dashboard launch rate reached (8 in 60 seconds). Wait before starting another profile.',
    );
    expect(await sessionIds(daemon)).toEqual(beforeNinth);

    const clientStart = await api(daemon.port, daemon.token, '/sessions', {
      body: {
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 200)'],
        shell: false,
        openViewer: false,
      },
    });
    expect(clientStart.status).toBe(200);
  });

  it('accepts twelve configured launches and refuses the thirteenth', async () => {
    const { config, problems } = parseDaemonConfig({ launcher: {
      launchesPerMinute: 12,
      profiles: [{ name: 'quick', command: process.execPath, shell: false }],
    } });
    expect(problems).toEqual([]);
    let created = 0;
    const daemon = await startLaunchDaemon({
      now: () => 1000,
      launcher: config.launcher,
      dashboardSessionFactory: options => standInStart(options, `configured-${String(++created)}`),
    });
    const results = await Promise.all(Array.from({ length: 13 }, () => launch(daemon, { profile: 'quick' })));
    expect(results.map(result => result.status).filter(status => status === 200)).toHaveLength(12);
    expect(results.map(result => result.status).filter(status => status === 429)).toHaveLength(1);
    expect(results.find(result => result.status === 429)?.body).toContain('(12 in 60 seconds)');
    expect(created).toBe(12);
  });

  it.each([0, 61, 1.5, '12'])('reports an invalid launch allowance %s and uses eight', (value) => {
    const { config, problems } = parseDaemonConfig({ launcher: { profiles: [], launchesPerMinute: value } });
    expect(config.launcher?.launchesPerMinute).toBe(8);
    expect(problems).toContain('launcher.launchesPerMinute must be an integer from 1 to 60: using 8');
    expect(config.launcher?.problems).toContain(problems[0]);
  });

  it('applies a changed launch allowance without restarting', async () => {
    let created = 0;
    const profiles = [{ name: 'quick', command: process.execPath, shell: false }];
    const daemon = await startLaunchDaemon({
      now: () => 1000,
      launcher: profilesOf(profiles),
      dashboardSessionFactory: options => standInStart(options, `reloaded-${String(++created)}`),
    });
    for (let index = 0; index < 8; index++) expect((await launch(daemon, { profile: 'quick' })).status).toBe(200);
    expect((await launch(daemon, { profile: 'quick' })).status).toBe(429);

    const configPath = path.join(daemon.home, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ launcher: { profiles, launchesPerMinute: 12 } }));
    await eventually(() => daemon.daemon['launchesPerMinute'] === 12);
    for (let index = 0; index < 4; index++) expect((await launch(daemon, { profile: 'quick' })).status).toBe(200);
    expect((await launch(daemon, { profile: 'quick' })).status).toBe(429);

    fs.writeFileSync(configPath, JSON.stringify({ launcher: { profiles, launchesPerMinute: 3 } }));
    await eventually(() => daemon.daemon['launchesPerMinute'] === 3);
    expect((await launch(daemon, { profile: 'quick' })).status).toBe(429);
    expect(created).toBe(12);
  });
});

describe('envFromDaemon copies names from the daemon, never from the body', () => {
  it('keeps inherited NO_COLOR out of all and free-form starts from an agent tool shell', async () => {
    const daemonEnv: NodeJS.ProcessEnv = {
      CLAUDECODE: 'synthetic-parent', NO_COLOR: 'synthetic-output-choice', OTHER_SETTING: 'kept',
    };
    const args = ['-e', 'console.log("COLOUR=" + (process.env.NO_COLOR ?? "missing") + ";OTHER=" + (process.env.OTHER_SETTING ?? "missing"))'];
    const daemon = await startLaunchDaemon({ daemonEnv, launcher: profilesOf([
      { name: 'all-env', command: process.execPath, args, shell: false, envFromDaemon: 'all' },
      { name: 'named-env', command: process.execPath, args, shell: false, envFromDaemon: ['NO_COLOR'] },
    ]) });
    delete daemonEnv.CLAUDECODE; // The start-time decision must survive later source changes.

    const all = await launch(daemon, { profile: 'all-env' });
    expect(all.status).toBe(200);
    const allId = String((JSON.parse(all.body) as Record<string, unknown>)['id']);
    await waitForScreen(daemon, allId, 'COLOUR=missing;OTHER=kept');

    const free = await api(daemon.port, daemon.token, '/sessions', {
      method: 'POST', body: { command: process.execPath, args, shell: false, openViewer: false },
    });
    expect(free.status).toBe(200);
    await waitForScreen(daemon, String(free.body['id']), 'COLOUR=missing;OTHER=missing');

    const named = await launch(daemon, { profile: 'named-env' });
    expect(named.status).toBe(200);
    await waitForScreen(daemon, String((JSON.parse(named.body) as Record<string, unknown>)['id']),
      'COLOUR=synthetic-output-choice;OTHER=missing');

    const log = fs.readFileSync(daemon.logPath, 'utf8');
    const notices = log.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(line => line['message'] === 'omitting inherited output setting from agent tool shell');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.['meta']).toEqual({ names: ['NO_COLOR'] });
    expect(log).not.toContain('synthetic-output-choice');
  });

  it('keeps Claude parent-session markers out of a codex all profile', async () => {
    const daemon = await startLaunchDaemon({
      daemonEnv: {
        CLAUDECODE: 'made-up-parent-marker',
        CLAUDE_CODE_MESSAGING_TOKEN: 'made-up-parent-token',
        CODEX_THREAD_ID: 'made-up-parent-thread',
        ORDINARY_NAME: 'made-up-ordinary',
      },
      launcher: profilesOf([{
        name: 'codex', agent: 'codex', command: process.execPath, shell: false,
        envFromDaemon: 'all',
        // Node reports the environment of a session with an explicit agent identity.
        args: ['-e', 'for (const name of ["CLAUDECODE", "CLAUDE_CODE_MESSAGING_TOKEN", "CODEX_THREAD_ID", "ORDINARY_NAME"]) console.log(name + "=" + (process.env[name] ?? "missing")); console.log("END=1")'],
      }]),
    });
    const started = await launch(daemon, { profile: 'codex' });
    expect(started.status, started.body).toBe(200);
    const id = String((JSON.parse(started.body) as Record<string, unknown>)['id']);
    const listed = await api(daemon.port, daemon.token, '/sessions');
    expect(listed.body['sessions']).toEqual(expect.arrayContaining([
      expect.objectContaining({ id, agent: 'codex' }),
    ]));
    await waitForScreen(daemon, id, 'END=1');
    const screen = await screenOf(daemon, id);
    expect(screen).toContain('CLAUDECODE=missing');
    expect(screen).toContain('CLAUDE_CODE_MESSAGING_TOKEN=missing');
    expect(screen).toContain('CODEX_THREAD_ID=missing');
    expect(screen).toContain('ORDINARY_NAME=made-up-ordinary');
  });

  it('filters verified parent markers and passes agent settings in a dashboard session', async () => {
    const excluded = [
      'CODEX_TOOL_CALL_ID', 'CODEX_VERSION', 'CODEX_PERMISSION_PROFILE',
      'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED',
      'OPENCODE_TERMINAL', 'GROK_AGENT',
    ];
    const passing = [
      'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_GIT_BASH_PATH', 'QODER_SESSION_ID', 'QODER_SESSION_NAME',
      'ANTIGRAVITY_SESSION_ID', 'GOOSE_SESSION_ID',
    ];
    const daemonEnv: NodeJS.ProcessEnv = {};
    for (const name of excluded) daemonEnv[name] = 'made-up-parent';
    for (const name of passing) daemonEnv[name] = 'made-up-setting';
    const args = ['-e', `for (const name of ${JSON.stringify([...excluded, ...passing])}) console.log(name + '=' + (process.env[name] ?? 'missing')); console.log('END=1')`];
    const daemon = await startLaunchDaemon({ daemonEnv, launcher: profilesOf([
      { name: 'checked', command: process.execPath, args, shell: false, envFromDaemon: 'all' },
    ]) });
    const started = await launch(daemon, { profile: 'checked' });
    expect(started.status).toBe(200);
    const id = String((JSON.parse(started.body) as Record<string, unknown>)['id']);
    await waitForScreen(daemon, id, 'END=1');
    const screen = await screenOf(daemon, id);
    for (const name of excluded) expect(screen).toContain(`${name}=missing`);
    for (const name of passing) expect(screen).toContain(`${name}=made-up-setting`);
  });

  it('keeps the starting agent session out of all while honouring an explicit array', async () => {
    const source = {
      CLAUDECODE: 'made-up-parent-marker',
      CLAUDE_CODE_SESSION_ID: 'made-up-parent-session',
      CLAUDE_CODE_MESSAGING_TOKEN: 'made-up-parent-token',
      CLAUDE_PID: 'made-up-parent-pid',
      SHELLPUPPET_SESSION: 'made-up-shellpuppet-session',
      SHELLPUPPET_HOME: 'made-up-shellpuppet-home',
      ANTHROPIC_API_KEY: 'made-up-user-key',
      ORDINARY_NAME: 'made-up-ordinary',
    };
    const args = ['-e', 'for (const name of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_PID", "SHELLPUPPET_SESSION", "SHELLPUPPET_HOME", "ANTHROPIC_API_KEY", "ORDINARY_NAME"]) console.log(name + "=" + (process.env[name] ?? "missing"))'];
    const daemon = await startLaunchDaemon({ daemonEnv: source, launcher: profilesOf([
      { name: 'filtered', command: process.execPath, args, shell: false, envFromDaemon: 'all' },
      { name: 'explicit', command: process.execPath, args, shell: false, envFromDaemon: ['CLAUDE_CODE_SESSION_ID'] },
    ]) });
    const filtered = await launch(daemon, { profile: 'filtered' });
    expect(filtered.status).toBe(200);
    const filteredScreen = await screenOf(daemon, String((JSON.parse(filtered.body) as Record<string, unknown>)['id']));
    await eventually(async () => (await screenOf(daemon, String((JSON.parse(filtered.body) as Record<string, unknown>)['id']))).includes('ORDINARY_NAME=made-up-ordinary'), 15_000);
    const screen = filteredScreen + await screenOf(daemon, String((JSON.parse(filtered.body) as Record<string, unknown>)['id']));
    for (const name of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_PID']) {
      expect(screen).toContain(`${name}=missing`);
    }
    expect(screen).toContain(`SHELLPUPPET_SESSION=${String((JSON.parse(filtered.body) as Record<string, unknown>)['id'])}`);
    for (const [name, value] of [['SHELLPUPPET_HOME', daemon.home], ['ANTHROPIC_API_KEY', source.ANTHROPIC_API_KEY], ['ORDINARY_NAME', source.ORDINARY_NAME]]) {
      expect(screen).toContain(`${name}=${value}`);
    }
    const explicit = await launch(daemon, { profile: 'explicit' });
    expect(explicit.status).toBe(200);
    await waitForScreen(daemon, String((JSON.parse(explicit.body) as Record<string, unknown>)['id']), 'CLAUDE_CODE_SESSION_ID=made-up-parent-session');
  });

  it('removes the start marker before an all profile starts a session', async () => {
    const name = 'SHELLPUPPET_DAEMON_STARTED_WRAPPED';
    const previous = process.env[name];
    process.env[name] = '1';
    try {
      const daemon = await startLaunchDaemon({
        sessionEnv: [name],
        launcher: profilesOf([{ name: 'all-marker', command: process.execPath,
          args: ['-e', `console.log("MARKER=" + (process.env.${name} ?? "missing"))`],
          shell: false, envFromDaemon: 'all' }]),
      });
      const started = await launch(daemon, { profile: 'all-marker' });
      expect(started.status).toBe(200);
      const id = String((JSON.parse(started.body) as Record<string, unknown>)['id']);
      await waitForScreen(daemon, id, 'MARKER=missing');
      expect(process.env[name]).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });

  it('passes unlisted daemon variables only to an all dashboard profile without exposing values', async () => {
    const variable = 'SP_LAUNCH_UNLISTED';
    const value = 'made-up-dashboard-value';
    const own = 'SHELLPUPPET_TEST_ONLY';
    const daemonEnv = { [variable]: value, [own]: 'made-up-internal-value', NODE_OPTIONS: '--no-warnings' };
    const args = ['-e', `console.log("GOT=" + (process.env.${variable} ?? "missing") + ";OWN=" + (process.env.${own} ?? "missing") + ";NODE=" + (process.env.NODE_OPTIONS ?? "missing"))`];
    const daemon = await startLaunchDaemon({ daemonEnv, launcher: profilesOf([
        { name: 'all-env', command: process.execPath, args, shell: false, envFromDaemon: 'all' },
    ]) });
    const started = await launch(daemon, { profile: 'all-env' });
    expect(started.status).toBe(200);
    expect((JSON.parse(started.body) as Record<string, unknown>)['envFromDaemon'] === 'all').toBe(true);
    const id = String((JSON.parse(started.body) as Record<string, unknown>)['id']);
    await waitForScreen(daemon, id, `GOT=${value};OWN=missing;NODE=missing`);
    const client = await api(daemon.port, daemon.token, '/sessions', {
      method: 'POST', body: { command: process.execPath, args, shell: false },
    });
    expect(client.status).toBe(200);
    await waitForScreen(daemon, String(client.body['id']), 'GOT=missing;OWN=missing;NODE=missing');
    const audit = fs.readFileSync(path.join(daemon.home, 'audit.log'), 'utf8');
    const log = fs.readFileSync(daemon.logPath, 'utf8');
    for (const output of [started.body, audit, log]) {
      expect(output.includes(value)).toBe(false);
      expect(output.includes('made-up-internal-value')).toBe(false);
    }
    const entry = auditEntries(daemon.home).find((line) => line['actor'] === 'dashboard' && line['action'] === 'start');
    expect((entry?.['meta'] as Record<string, unknown> | undefined)?.['envFromDaemon'] === 'all').toBe(true);
  });

  it('copies a configured name and keeps its value out of the response and audit line', async () => {
    const variable = 'SP_LAUNCH_TEST_TOKEN';
    const value = 'made-up-listed-value';
      const daemon = await startLaunchDaemon({
        daemonEnv: { [variable]: value },
        launcher: profilesOf([
          {
            name: 'envtest',
            command: process.execPath,
            args: [
              '-e',
              `console.log("GOT=" + (process.env.${variable} ?? "missing"))`,
            ],
            shell: false,
            envFromDaemon: [variable],
          },
          {
            name: 'noenv',
            command: process.execPath,
            args: [
              '-e',
              `console.log("GOT=" + (process.env.${variable} ?? "missing"))`,
            ],
            shell: false,
            agent: 'claude',
          },
        ]),
      });

      const started = await launch(daemon, { profile: 'envtest' });
      expect(started.status).toBe(200);
      expect(started.body.includes(variable)).toBe(true);
      expect(started.body.includes(value)).toBe(false);
      const id = String((JSON.parse(started.body) as Record<string, unknown>)['id']);
      await waitForScreen(daemon, id, `GOT=${value}`);

      const entry = auditEntries(daemon.home).find(
        (line) => line['actor'] === 'dashboard' && line['action'] === 'start',
      );
      expect(JSON.stringify(entry).includes(variable)).toBe(true);
      expect(JSON.stringify(entry).includes(value)).toBe(false);

      const before = await sessionIds(daemon);
      const bodyEnv = await launch(daemon, {
        profile: 'envtest',
        env: { [variable]: 'body-value' },
        envFromDaemon: [variable],
      });
      expect(bodyEnv.status).toBe(400);
      expect(await sessionIds(daemon)).toEqual(before);

      const noEnv = await launch(daemon, { profile: 'noenv' });
      expect(noEnv.status).toBe(200);
      const noEnvId = String((JSON.parse(noEnv.body) as Record<string, unknown>)['id']);
      await waitForScreen(daemon, noEnvId, 'GOT=missing');
  });
});

describe('the page chooses a folder by name', () => {
  it('offers root children and refuses unsafe, escaped or removed choices with an audit', async () => {
    const root = makeDir('dash-root-');
    const outside = makeDir('dash-outside-');
    fs.mkdirSync(path.join(root, 'alpha'));
    fs.mkdirSync(path.join(root, 'gone'));
    fs.mkdirSync(path.join(root, '.hidden'));
    fs.symlinkSync(outside, path.join(root, 'escape'), 'junction');
    const daemon = await startLaunchDaemon({ launcher: profilesOf([{ name: 'rooted', command: process.execPath, args: ['-e', 'console.log("CWD=" + process.cwd())'], shell: false, cwd: 'ask', folderRoots: [root], label: 'Root {folder}' }]) });
    const offered = JSON.parse((await readProfiles(daemon)).body) as { profiles: { rootFolders: { rootIndex: number; name: string }[] }[] };
    expect(offered.profiles[0]?.rootFolders).toEqual([{ rootIndex: 0, name: 'alpha' }, { rootIndex: 0, name: 'gone' }]);
    for (const name of ['a/b', '..', path.resolve(root, 'alpha'), 'CON', 'escape']) {
      expect((await launch(daemon, { profile: 'rooted', rootIndex: 0, folder: name })).status).toBe(400);
    }
    expect(await sessionIds(daemon)).toEqual([]);
    const accepted = await launch(daemon, { profile: 'rooted', rootIndex: 0, folder: 'alpha' });
    expect(accepted.status).toBe(200);
    const audit = fs.readFileSync(path.join(daemon.home, 'audit.log'), 'utf8');
    expect(audit).toContain('"folder":"alpha"');
    expect(audit).toContain('"rootIndex":0');
    expect(audit).toContain('Root alpha');
    const id = String((JSON.parse(accepted.body) as Record<string, unknown>)['id']);
    // The daemon resolves a root folder with the native realpath, which expands
    // Windows short names (a temp folder under RUNNER~1 on CI), so compare with it.
    await waitForScreen(daemon, id, `CWD=${fs.realpathSync.native(path.join(root, 'alpha'))}`);
    fs.rmdirSync(path.join(root, 'gone'));
    expect((await launch(daemon, { profile: 'rooted', rootIndex: 0, folder: 'gone' })).status).toBe(400);
    expect(auditEntries(daemon.home).filter((line) => line['actor'] === 'dashboard' && line['action'] === 'refuse').length).toBeGreaterThanOrEqual(6);
  });

  it('uses the fixed directory, and a listed folder name on an ask profile', async () => {
    const fixedDir = makeDir('dash-launch-fixed-');
    const folderDir = makeDir('dash-launch-folder-');
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([
        {
          name: 'fixed',
          command: process.execPath,
          args: ['-e', 'console.log("CWD=" + process.cwd())'],
          shell: false,
          cwd: fixedDir,
        },
        {
          name: 'ask',
          command: process.execPath,
          args: ['-e', 'console.log("CWD=" + process.cwd())'],
          shell: false,
          cwd: 'ask',
          folders: [{ name: 'alpha', path: folderDir }],
        },
      ]),
    });

    const before = await sessionIds(daemon);
    const extra = await launch(daemon, { profile: 'fixed', folder: 'alpha' });
    expect(extra.status).toBe(400);
    expect(await sessionIds(daemon)).toEqual(before);

    const fixed = await launch(daemon, { profile: 'fixed' });
    expect(fixed.status).toBe(200);
    const fixedId = String((JSON.parse(fixed.body) as Record<string, unknown>)['id']);
    await waitForScreen(daemon, fixedId, `CWD=${fs.realpathSync(fixedDir)}`);
    // The whole line, so a fixed folder inside the repository does not read as the repository itself.
    const cwdLines = (await screenOf(daemon, fixedId)).split(/\r?\n/).map((line) => line.trimEnd());
    expect(cwdLines).not.toContain(`CWD=${fs.realpathSync(repoRoot)}`);

    const asked = await launch(daemon, { profile: 'ask', folder: 'alpha' });
    expect(asked.status).toBe(200);
    const askedId = String((JSON.parse(asked.body) as Record<string, unknown>)['id']);
    await waitForScreen(daemon, askedId, `CWD=${fs.realpathSync(folderDir)}`);
    const entry = auditEntries(daemon.home)
      .filter((line) => line['actor'] === 'dashboard' && line['action'] === 'start')
      .find((line) => (line['meta'] as Record<string, unknown> | undefined)?.['profile'] === 'ask');
    expect(entry?.['meta']).toMatchObject({ folder: 'alpha' });

    const unknown = await launch(daemon, { profile: 'ask', folder: 'nope' });
    expect(unknown.status).toBe(400);
    const rawPath = await launch(daemon, { profile: 'ask', folder: folderDir });
    expect(rawPath.status).toBe(400);
    const withCwd = await launch(daemon, {
      profile: 'ask',
      folder: 'alpha',
      cwd: folderDir,
    });
    expect(withCwd.status).toBe(400);
  });
});

describe('a profile that allows any local folder', () => {
  it('starts in a free path, records it and keeps other profiles bounded', async () => {
    const dir = makeDir('dash-any-');
    fs.mkdirSync(path.join(dir, 'root-child'));
    const daemon = await startLaunchDaemon({ launcher: profilesOf([
      { name: 'open', command: process.execPath, args: ['-e', 'console.log("CWD=" + process.cwd())'], shell: false, cwd: 'ask', folders: 'any', folderRoots: [dir], label: 'In {folder}' },
      { name: 'bounded', command: process.execPath, args: ['-e', '0'], shell: false, cwd: 'ask', folders: [{ name: 'allowed', path: dir }] },
    ]) });
    const offered = JSON.parse((await readProfiles(daemon)).body) as { profiles: { name: string; rootFolders: { path: string }[] }[] };
    expect(offered.profiles.find((profile) => profile.name === 'open')?.rootFolders[0]?.path).toBe(path.join(dir, 'root-child'));
    expect((await launch(daemon, { profile: 'bounded', folderPath: dir })).status).toBe(400);
    const started = await launch(daemon, { profile: 'open', folderPath: dir });
    expect(started.status).toBe(200);
    const audit = fs.readFileSync(path.join(daemon.home, 'audit.log'), 'utf8');
    expect(audit).toContain(JSON.stringify(fs.realpathSync(dir)));
    expect(audit).toContain('In ');
  });

  it('refuses UNC, device, relative, file and missing paths', async () => {
    const dir = makeDir('dash-any-bad-');
    const file = path.join(dir, 'file.txt');
    fs.writeFileSync(file, 'x');
    const daemon = await startLaunchDaemon({ launcher: profilesOf([
      { name: 'open', command: process.execPath, args: ['-e', '0'], shell: false, cwd: 'ask', folders: 'any' },
    ]) });
    expect((await launch(daemon, { profile: 'open', folderPath: dir })).status).toBe(200);
    for (const folderPath of ['\\\\server\\share', '\\\\?\\C:\\work', '\\\\.\\C:\\work', 'relative', file, path.join(dir, 'missing')]) {
      expect((await launch(daemon, { profile: 'open', folderPath })).status).toBe(400);
    }
  });

  it('returns an injected chosen folder and nothing on cancellation', async () => {
    const dir = makeDir('dash-picker-');
    let chosen: string | null = dir;
    const daemon = await startLaunchDaemon({ launcher: profilesOf([
      { name: 'open', command: process.execPath, cwd: 'ask', folders: 'any' },
    ]), folderPicker: () => Promise.resolve(chosen) });
    expect(JSON.parse((await pickFolder(daemon)).body)).toEqual({ path: dir });
    chosen = null;
    expect((await pickFolder(daemon)).status).toBe(204);
    expect((await pickFolder(daemon, 'bounded')).status).toBe(400);
    expect((await pickFolder(daemon, 'open', { cookie: '' })).status).toBe(401);
    expect((await pickFolder(daemon, 'open', { 'x-shellpuppet-csrf': '' })).status).toBe(403);
  });

  it('times out an injected picker and permits only one at a time', async () => {
    let aborted = false;
    let release: (() => void) | undefined;
    const daemon = await startLaunchDaemon({ launcher: profilesOf([
      { name: 'open', command: process.execPath, cwd: 'ask', folders: 'any' },
    ]), folderPicker: (signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { aborted = true; release = () => resolve(null); }, { once: true });
    }), folderPickerTimeoutMs: 100 });
    const first = pickFolder(daemon);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await pickFolder(daemon)).status).toBe(409);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(aborted).toBe(true);
    expect((await pickFolder(daemon)).status).toBe(409);
    release?.();
    expect((await first).status).toBe(504);
  });

  it('answers at timeout while an injected picker never settles and keeps its slot', async () => {
    let aborts = 0;
    let enteredPicker: () => void = () => undefined;
    const pickerEntered = new Promise<void>((resolve) => { enteredPicker = resolve; });
    const daemon = await startLaunchDaemon({ launcher: profilesOf([
      { name: 'open', command: process.execPath, cwd: 'ask', folders: 'any' },
    ]), folderPicker: (signal) => {
      enteredPicker();
      signal.addEventListener('abort', () => { aborts++; }, { once: true });
      return new Promise<string | null>(() => undefined);
    }, folderPickerTimeoutMs: 50 });
    const pending = pickFolder(daemon);
    await pickerEntered;
    // Start the response bound at handler entry, excluding request scheduling
    // delay. A slow configured picker timeout must make this test fail.
    let responseTimer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        responseTimer = setTimeout(() => reject(new Error('picker response exceeded one second')), 1_000);
      }),
    ]).finally(() => { if (responseTimer !== undefined) clearTimeout(responseTimer); });
    expect(result.status).toBe(504);
    expect(aborts).toBe(1);
    expect((await pickFolder(daemon)).status).toBe(409);
    await daemon.daemon.stop();
  }, 30_000);

  it('does not start a picker when a paused request body arrives after stop begins', async () => {
    let starts = 0;
    const daemon = await startLaunchDaemon({ launcher: profilesOf([
      { name: 'open', command: process.execPath, cwd: 'ask', folders: 'any' },
    ]), folderPicker: () => { starts++; return Promise.resolve(null); } });
    const body = JSON.stringify({ profile: 'open' });
    const request = http.request({ host: '127.0.0.1', port: daemon.port, method: 'POST',
      path: '/dashboard/folder-picker', headers: { ...launchHeaders(daemon), 'content-length': String(Buffer.byteLength(body)) } });
    const response = new Promise<RawResult>((resolve, reject) => {
      request.on('response', (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      request.on('error', reject);
    });
    request.write(body.slice(0, 1));
    request.flushHeaders();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stopped = daemon.daemon.stop();
    request.end(body.slice(1));
    expect((await response).status).toBe(503);
    await stopped;
    expect(starts).toBe(0);
  });

  it('aborts an unsettled picker when the daemon stops', async () => {
    let aborted = false;
    const daemon = await startLaunchDaemon({ launcher: profilesOf([
      { name: 'open', command: process.execPath, cwd: 'ask', folders: 'any' },
    ]), folderPicker: (signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { aborted = true; resolve(null); }, { once: true });
    }) });
    const request = pickFolder(daemon);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await daemon.stop();
    expect(aborted).toBe(true);
    await request.catch(() => undefined);
  });

  it('returns 502 when a native picker helper fails', async () => {
    const daemon = await startLaunchDaemon({ launcher: profilesOf([
      { name: 'open', command: process.execPath, cwd: 'ask', folders: 'any' },
    ]), folderPicker: (signal) => chooseFolder(signal, {
      platform: 'win32', executableExists: () => true,
      runner: () => Promise.reject(Object.assign(new Error('helper failed'), { code: 2 })),
    }) });
    const result = await pickFolder(daemon);
    expect(result.status, result.body).toBe(502);
    expect(result.body).toContain('could not open');
  });
});

describe('no profiles means a watch-only dashboard', () => {
  it('lists nothing, refuses a launch, and leaves an existing session typable', async () => {
    const daemon = await startLaunchDaemon();
    const list = await readProfiles(daemon);
    expect(list.status).toBe(200);
    expect(JSON.parse(list.body)).toEqual({ profiles: [], problems: [] });
    const refused = await launch(daemon, { profile: 'anything' });
    expect(refused.status).toBe(400);

    const shell = interactiveShell();
    const started = await api(daemon.port, daemon.token, '/sessions', {
      body: { command: shell.command, shell: false, openViewer: false, label: 'typing' },
    });
    expect(started.status).toBe(200);
    const id = String(started.body['id']);
    const viewer = await api(daemon.port, daemon.token, `/sessions/${id}/viewer`, {
      method: 'POST',
      body: {},
    });
    expect(viewer.status).toBe(200);
    const cookie = await redeemViewerUrl(String(viewer.body['viewerUrl']));
    const socket = await connectWsWithCookie(daemon.port, id, cookie);
    try {
      socket.ws.send('echo COOKIE_TYPING\r');
      await socket.waitForData('COOKIE_TYPING');
    } finally {
      socket.close();
    }
  });
});

describe('the program is resolved before it is spawned', () => {
  it('runs the program on PATH, not a same-named executable in the chosen folder', async () => {
    if (process.platform !== 'win32') return;
    const binDir = makeDir('dash-launch-bin-');
    const workDir = makeDir('dash-launch-decoy-');
    // Two harmless script runners we write ourselves: one on PATH, one in the
    // folder the session starts in. Nothing is taken from outside these dirs.
    fs.writeFileSync(path.join(binDir, 'sptool.cmd'), '@echo off\r\necho REAL_RAN\r\n');
    fs.writeFileSync(path.join(workDir, 'sptool.cmd'), '@echo off\r\necho DECOY_RAN\r\n');

    const savedPath = process.env['PATH'];
    const savedNoDefault = process.env['NoDefaultCurrentDirectoryInExePath'];
    process.env['PATH'] = `${binDir}${path.delimiter}${savedPath ?? ''}`;
    // The stock Windows behaviour: cmd.exe searches the current directory.
    delete process.env['NoDefaultCurrentDirectoryInExePath'];
    try {
      const daemon = await startLaunchDaemon({
        launcher: profilesOf([{ name: 'tool', command: 'sptool', cwd: workDir }]),
      });
      const started = await launch(daemon, { profile: 'tool' });
      expect(started.status).toBe(200);
      const id = String((JSON.parse(started.body) as Record<string, unknown>)['id']);
      await eventually(async () => {
        const screen = await screenOf(daemon, id);
        return screen.includes('REAL_RAN') || screen.includes('DECOY_RAN');
      }, 15_000);
      const screen = await screenOf(daemon, id);
      expect(screen).toContain('REAL_RAN');
      expect(screen).not.toContain('DECOY_RAN');

      const entry = auditEntries(daemon.home).find(
        (line) => line['actor'] === 'dashboard' && line['action'] === 'start',
      );
      // The written command stays for policy and the page; the audit also
      // records the file that was actually started. Windows names files
      // without case, and the suffix comes from PATHEXT.
      const meta = entry?.['meta'] as Record<string, unknown> | undefined;
      expect(meta?.['command']).toBe('sptool');
      expect(String(meta?.['resolvedCommand']).toLowerCase()).toBe(
        path.join(binDir, 'sptool.cmd').toLowerCase(),
      );
    } finally {
      if (savedPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = savedPath;
      if (savedNoDefault === undefined) delete process.env['NoDefaultCurrentDirectoryInExePath'];
      else process.env['NoDefaultCurrentDirectoryInExePath'] = savedNoDefault;
    }
  });

  it('refuses a profile whose command cannot be resolved, before anything starts', async () => {
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([{ name: 'missing', command: 'sp-no-such-program-xyz' }]),
    });
    const before = await sessionIds(daemon);
    const refused = await launch(daemon, { profile: 'missing' });
    expect(refused.status).toBe(400);
    expect(refused.body).toContain('sp-no-such-program-xyz');
    expect(refused.body).toContain('PATH');
    expect(await sessionIds(daemon)).toEqual(before);
    expect(refusalReasons(daemon.home)).toContain('command');
  });
});

describe('a launch whose program never exists fails and leaves nothing', () => {
  it('answers 500 with the start failure and keeps the session out of the list', async () => {
    if (process.platform !== 'win32') return;
    // An `.exe` Windows cannot run: it holds text, not an executable image.
    // Every check before the spawn passes; node-pty never creates a program.
    const dir = makeDir('dash-launch-unrunnable-');
    const file = path.join(dir, 'sink.exe');
    fs.writeFileSync(file, 'not an executable image');
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([{ name: 'sink', command: file, shell: false }]),
    });
    const before = await sessionIds(daemon);

    const refused = await launch(daemon, { profile: 'sink' });

    expect(refused.status).toBe(500);
    expect(refused.body).toMatch(/Failed to start session: Error: Cannot create process, error code: \d+/);
    expect(await sessionIds(daemon)).toEqual(before);
  });
});

describe('the launch body cannot confuse the request', () => {
  it('refuses __proto__, constructor, duplicate keys and arrays, and starts nothing', async () => {
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([
        { name: 'quick', command: process.execPath, args: ['-e', 'setInterval(() => {}, 200)'], shell: false },
      ]),
    });
    const before = await sessionIds(daemon);
    const bodies = [
      '{"profile":"quick","__proto__":{"polluted":true}}',
      '{"profile":"quick","constructor":{"prototype":{"polluted":true}}}',
      '{"profile":"quick","profile":"nope"}',
      '{"profile":["quick"]}',
      '{"profile":7}',
    ];
    const statuses: number[] = [];
    for (const body of bodies) statuses.push((await launchRaw(daemon, body)).status);
    expect(statuses).toEqual([400, 400, 400, 400, 400]);
    // The last duplicate wins, and the refusal names it.
    const duplicate = await launchRaw(daemon, '{"profile":"quick","profile":"nope"}');
    expect(duplicate.status).toBe(400);
    expect(duplicate.body).toContain('nope');
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(await sessionIds(daemon)).toEqual(before);
  });

  it('refuses a folder name that is a path, and still takes the configured name', async () => {
    const folderDir = makeDir('dash-launch-paths-');
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([
        {
          name: 'ask',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          shell: false,
          cwd: 'ask',
          folders: [{ name: 'alpha', path: folderDir }],
        },
      ]),
    });
    const before = await sessionIds(daemon);
    const pathShaped = [
      '..\\',
      '..\\..\\Windows',
      'C:/Windows',
      '\\\\server\\share',
      'D:',
      '/etc',
      folderDir,
      'alpha/../alpha',
    ];
    const statuses: number[] = [];
    for (const folder of pathShaped) {
      statuses.push((await launch(daemon, { profile: 'ask', folder })).status);
    }
    expect(statuses).toEqual(pathShaped.map(() => 400));
    const arrayFolder = await launch(daemon, { profile: 'ask', folder: ['alpha'] });
    expect(arrayFolder.status).toBe(400);
    expect(await sessionIds(daemon)).toEqual(before);

    const accepted = await launch(daemon, { profile: 'ask', folder: 'alpha' });
    expect(accepted.status).toBe(200);
  });

  it('answers malformed JSON with 400 and starts nothing', async () => {
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([
        { name: 'quick', command: process.execPath, args: ['-e', 'setInterval(() => {}, 200)'], shell: false },
      ]),
    });
    const before = await sessionIds(daemon);
    const refused = await launchRaw(daemon, '{"profile":');
    expect(refused.status).toBe(400);
    expect(refused.body).toContain('not valid JSON');
    expect(await sessionIds(daemon)).toEqual(before);
  });

  it('answers a body over the limit with 413 and starts nothing', async () => {
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([
        { name: 'quick', command: process.execPath, args: ['-e', 'process.exit(0)'], shell: false },
      ]),
    });
    const before = await sessionIds(daemon);
    const pad = 'x'.repeat(1_100_000);
    const refused = await launchRaw(daemon, `{"profile":"quick","pad":"${pad}"}`);
    expect(refused.status).toBe(413);
    expect(refused.body).toContain('too large');
    expect(await sessionIds(daemon)).toEqual(before);
  });
});

describe('the launch takes JSON, and audits why it refuses', () => {
  it('accepts application/json with a charset, and refuses jsonp or no type', async () => {
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([
        { name: 'quick', command: process.execPath, args: ['-e', 'process.exit(0)'], shell: false },
      ]),
    });
    const before = await sessionIds(daemon);

    const withCharset = await launch(daemon, { profile: 'quick' }, {
      'content-type': 'application/json; charset=utf-8',
    });
    expect(withCharset.status).toBe(200);

    const jsonp = await launch(daemon, { profile: 'quick' }, {
      'content-type': 'application/jsonp',
    });
    expect(jsonp.status).toBe(415);

    const headers = launchHeaders(daemon);
    delete headers['content-type'];
    const missing = await raw(
      daemon.port,
      'POST',
      '/dashboard/launch',
      headers,
      JSON.stringify({ profile: 'quick' }),
    );
    expect(missing.status).toBe(415);

    expect(await sessionIds(daemon)).toHaveLength(before.length + 1);
  });

  it('records a missing or foreign Origin apart from a bad fetch site', async () => {
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([
        { name: 'quick', command: process.execPath, args: ['-e', 'process.exit(0)'], shell: false },
      ]),
    });
    const before = await sessionIds(daemon);

    const noOrigin = launchHeaders(daemon);
    delete noOrigin['origin'];
    const absent = await raw(
      daemon.port,
      'POST',
      '/dashboard/launch',
      noOrigin,
      JSON.stringify({ profile: 'quick' }),
    );
    expect(absent.status).toBe(403);

    const foreign = await launch(
      daemon,
      { profile: 'quick' },
      { origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' },
    );
    expect(foreign.status).toBe(403);

    const sameSite = await launch(daemon, { profile: 'quick' }, { 'sec-fetch-site': 'same-site' });
    expect(sameSite.status).toBe(403);

    expect(await sessionIds(daemon)).toEqual(before);
    expect(refusalReasons(daemon.home)).toEqual(['origin', 'origin', 'fetch-site']);
  });
});

describe('concurrent launches respect both caps', () => {
  it('starts exactly eight of twelve simultaneous launches', async () => {
    let created = 0;
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([
        { name: 'quick', command: process.execPath, args: ['-e', 'process.exit(0)'], shell: false },
      ]),
      dashboardSessionFactory: (options) => standInStart(options, `rate-${String(++created)}`),
    });
    const results = await Promise.all(
      Array.from({ length: 12 }, () => launch(daemon, { profile: 'quick' })),
    );
    const statuses = results.map((result) => result.status);
    expect(statuses.filter((status) => status === 200), JSON.stringify(results.filter((result) => result.status !== 200))).toHaveLength(8);
    expect(statuses.filter((status) => status === 429), JSON.stringify(results.filter((result) => result.status !== 200))).toHaveLength(4);
    expect(created).toBe(8);
  });

  it('does not spend rate slots on refused launches', async () => {
    let created = 0;
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([
        { name: 'quick', command: process.execPath, args: ['-e', 'process.exit(0)'], shell: false },
      ]),
      dashboardSessionFactory: (options) => standInStart(options, `refused-${String(++created)}`),
    });
    const refused: RawResult[] = [];
    for (let index = 0; index < 12; index++) refused.push(await launch(daemon, { profile: 'nope' }));
    expect(refused.every((result) => result.status === 400)).toBe(true);

    const started: RawResult[] = [];
    for (let index = 0; index < 8; index++) started.push(await launch(daemon, { profile: 'quick' }));
    expect(started.map((result) => result.status), JSON.stringify(started.filter((result) => result.status !== 200))).toEqual(Array.from({ length: 8 }, () => 200));
    expect(created).toBe(8);
  });

  it('leaves eight parallel rate slots after a burst of refused launches with a stand-in start', async () => {
    let created = 0;
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([{ name: 'quick', command: process.execPath, args: ['-e', '0'], shell: false }]),
      dashboardSessionFactory: (options) => standInStart(options, `stand-in-${String(++created)}`),
    });
    const refused = await Promise.all(Array.from({ length: 12 }, () => launch(daemon, { profile: 'nope' })));
    expect(refused.every((result) => result.status === 400)).toBe(true);
    const started = await Promise.all(Array.from({ length: 8 }, () => launch(daemon, { profile: 'quick' })));
    expect(started.map((result) => result.status), JSON.stringify(started.filter((result) => result.status !== 200))).toEqual(Array.from({ length: 8 }, () => 200));
    expect(created).toBe(8);
    expect((await launch(daemon, { profile: 'quick' })).status).toBe(429);
  });

  it('releases failed program starts and gives the same refusal for pending and successful launches', async () => {
    let now = Date.now();
    let created = 0;
    let failStarts!: (value: null) => void;
    const failed = new Promise<null>(resolve => { failStarts = resolve; });
    const daemon = await startLaunchDaemon({
      now: () => now,
      launcher: profilesOf([{ name: 'quick', command: process.execPath, shell: false }]),
      dashboardSessionFactory: options => {
        const session = standInStart(options, `start-${String(++created)}`);
        if (created <= 8) {
          session.startedProgramPid = () => failed;
          session.startFailure = () => 'Program did not start.';
        }
        return session;
      },
    });
    const start = () => launch(daemon, { profile: 'quick' });
    const pending = Promise.all(Array.from({ length: 8 }, start));
    let busy: RawResult;
    try {
      await eventually(() => created === 8);
      now += 60_000;
      busy = await start();
    } finally { failStarts(null); }
    expect((await pending).map(reply => reply.status)).toEqual(Array(8).fill(500));
    expect(busy.status).toBe(429);
    expect((await Promise.all(Array.from({ length: 8 }, start))).map(reply => reply.status)).toEqual(Array(8).fill(200));
    now += 59_999;
    const full = await start();
    expect(full.status).toBe(429);
    expect(full.body).toBe(busy.body);
    expect(full.headers['retry-after']).toBe(busy.headers['retry-after']);
    expect(full.headers['retry-after']).toBeUndefined();
    now++;
    expect((await start()).status).toBe(200);
  });

  it('keeps all eight slots after eight unsuccessful program starts in the same minute', async () => {
    let created = 0;
    const daemon = await startLaunchDaemon({
      launcher: profilesOf([{ name: 'quick', command: process.execPath, shell: false }]),
      dashboardSessionFactory: options => {
        const session = standInStart(options, `start-${String(++created)}`);
        if (created <= 8) {
          session.startedProgramPid = () => Promise.resolve(null);
          session.startFailure = () => 'Program did not start.';
        }
        return session;
      },
    });
    const burst = () => Promise.all(Array.from({ length: 8 }, () => launch(daemon, { profile: 'quick' })));
    expect((await burst()).map(reply => reply.status)).toEqual(Array(8).fill(500));
    expect((await burst()).map(reply => reply.status)).toEqual(Array(8).fill(200));
  });

  it('releases cancelled and reaped starts while their console-host results are outstanding', async () => {
    let created = 0;
    let waiting = 0;
    let settleHosts!: (ended: boolean) => void;
    const hosts = new Promise<boolean>(resolve => { settleHosts = resolve; });
    const daemon = await startLaunchDaemon({
      now: () => 1000,
      launcher: profilesOf([{ name: 'quick', command: process.execPath, shell: false }]),
      dashboardSessionFactory: options => {
        const session = standInStart(options, `s${String(++created)}`);
        if (created <= 8) {
          Object.assign(session, {
            exited: true, exitedAt: 0, conptyConnectionTimedOut: true,
            startedProgramPid: () => Promise.resolve(null), startFailure: () => 'ConPTY timeout',
            kill: () => Promise.resolve(),
            whenConsoleHostSettled: () => { waiting++; return hosts; },
          });
          daemon.daemon['manager']['sessions'].set(session.id, session);
        }
        return session;
      },
    });
    const burst = () => Promise.all(Array.from({ length: 8 }, () => launch(daemon, { profile: 'quick' })));
    const first = burst();
    try {
      await eventually(() => waiting === 8);
      expect((await launch(daemon, { profile: 'quick' })).status).toBe(429);
      for (const id of ['s1', 's2', 's3', 's4']) {
        expect((await api(daemon.port, daemon.token, `/sessions/${id}`, { method: 'DELETE' })).status).toBe(200);
      }
      expect(await daemon.daemon['manager'].reapExited(0)).toEqual(['s5', 's6', 's7', 's8']);
      expect((await burst()).map(reply => reply.status)).toEqual(Array(8).fill(200));
      expect((await first).map(reply => reply.status)).toEqual(Array(8).fill(500));
      settleHosts(true);
      expect((await launch(daemon, { profile: 'quick' })).status).toBe(429);
      expect(created).toBe(16);
    } finally {
      settleHosts(false);
      await first;
    }
  });

  it('starts exactly maxSessions of ten simultaneous launches', async () => {
    const daemon = await startLaunchDaemon({
      policy: { mode: 'allow-all', maxSessions: 2 },
      launcher: profilesOf([
        {
          name: 'quiet',
          command: process.execPath,
          args: ['-e', 'setInterval(() => {}, 200)'],
          shell: false,
        },
      ]),
    });
    const results = await Promise.all(
      Array.from({ length: 10 }, () => launch(daemon, { profile: 'quiet' })),
    );
    const statuses = results.map((result) => result.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(2);
    expect(statuses.filter((status) => status === 403)).toHaveLength(8);
    expect(await sessionIds(daemon)).toHaveLength(2);
  });
});

describe('the environment names are the ones actually copied', () => {
  it('names only the variables it copied, in the response and the audit', async () => {
    const copied = 'SP_LAUNCH_COPIED';
    const unset = 'SP_LAUNCH_UNSET';
      const daemon = await startLaunchDaemon({
        daemonEnv: { [copied]: 'made-up-copied-value' },
        launcher: profilesOf([
          {
            name: 'envnames',
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            shell: false,
            envFromDaemon: [copied, unset],
          },
        ]),
      });
      const started = await launch(daemon, { profile: 'envnames' });
      expect(started.status).toBe(200);
      expect((JSON.parse(started.body) as Record<string, unknown>)['envFromDaemon']).toEqual([
        copied,
      ]);
      const entry = auditEntries(daemon.home).find(
        (line) => line['actor'] === 'dashboard' && line['action'] === 'start',
      );
      expect((entry?.['meta'] as Record<string, unknown> | undefined)?.['envFromDaemon']).toEqual([
        copied,
      ]);
  });
});
