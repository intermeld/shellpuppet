import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { parseDaemonConfig } from '../../src/daemon/config.js';
import { api, eventually, hasContent, makeTempHome, repoRoot, startTestDaemon } from './helpers.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

it('writes current claims and snapshot before publishing the restart handoff', async () => {
  const home = makeTempHome();
  let now = Date.now();
  const td = await startTestDaemon({ home, now: () => now,
    launchProfiles: { profiles: [], problems: [], sessionLaunch: ['chair'] },
    messaging: { enabled: true, allow: [] } });
  const instanceId = td.daemon['publishedState']!.instanceId;
  try {
    const claim = (await api(td.port, td.token, '/messages/claims', { body: { name: 'chair' } })).body;
    const headers = { 'x-shellpuppet-claim': String(claim['claimId']),
      'x-shellpuppet-claim-secret': String(claim['secret']) };
    now += 1000;
    expect((await api(td.port, td.token, '/messages/inbox', { headers })).status).toBe(200);
    expect((await api(td.port, td.token, '/daemon/shutdown', { body: { restart: true } })).status).toBe(200);
    const savedClaims = JSON.parse(readFileSync(join(home, 'launcher-claims.json'), 'utf8')) as { lastActivity: number }[];
    expect(savedClaims[0]?.lastActivity).toBe(now);
    const snapshot = JSON.parse(readFileSync(join(home, 'previous-sessions.json'), 'utf8')) as {
      outgoingInstanceId: string; sessions: unknown[];
    };
    expect(snapshot).toEqual({ version: 1, outgoingInstanceId: instanceId,
      sessions: [] });
    expect(JSON.parse(readFileSync(join(home, 'restart-source.json'), 'utf8'))).toEqual({
      restartFrom: snapshot.outgoingInstanceId,
    });
  } finally { await td.stop(); }
});

it('records a live agent conversation before restart and relaunches it from the saved folder choice', async () => {
  const home = makeTempHome();
  const file = join(home, 'child.cjs');
  writeFileSync(file, `
    const {execFile} = require('node:child_process');
    const fs = require('node:fs');
    if (process.env.CODEX_THREAD_ID !== 'parent-thread') throw new Error('Missing inherited marker');
    process.env.CODEX_SESSION_ID = 'thread-42';
    execFile(process.execPath, [process.env.SHELLPUPPET_CLI, 'list', '--json'], error => {
      fs.writeFileSync('observed.json', JSON.stringify({success: !error, args: process.argv.slice(2)}));
    });
    setInterval(() => {}, 1000);
  `);
  const config = parseDaemonConfig({ launcher: { sessionLaunch: ['outside'], profiles: [
    { name: 'worker', command: process.execPath, args: [file], shell: false, cwd: 'ask',
      folders: [{ name: 'repo', path: home }], agent: 'codex', envFromDaemon: ['CODEX_THREAD_ID'], resume: ['--resume', '{id}'] }
  ] } }).config;
  const opts = { home, daemonEnv: { CODEX_THREAD_ID: 'parent-thread' }, launchProfiles: config.launcher, messaging: { enabled: true, allow: [] } };
  let td = await startTestDaemon(opts);
  const cli = join(repoRoot, 'dist', 'cli', 'index.js');
  let client: Client | undefined;
  try {
    expect((await api(td.port, td.token, '/launcher/previous')).status).toBe(403);
    const claim = (await api(td.port, td.token, '/messages/claims', { body: { name: 'outside' } })).body;
    const env = { ...process.env, SHELLPUPPET_HOME: home, SHELLPUPPET_CLAIM: String(claim['claimId']) + ':' + String(claim['secret']) };
    for (const key of ['SHELLPUPPET_SESSION', 'SHELLPUPPET_SESSION_TOKEN', 'SHELLPUPPET_DAEMON_INSTANCE']) delete (env as NodeJS.ProcessEnv)[key];
    const runCli = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], { env, timeout: 45000 });
    await runCli('launch', 'worker', '--folder', 'repo', '--name', 'my-worker');
    const observed = join(home, 'observed.json');
    await eventually(() => hasContent(observed), 30000);
    expect(JSON.parse(readFileSync(observed, 'utf8'))).toEqual({ success: true, args: [] });
    const record = join(home, 'previous-sessions.json');
    expect((await api(td.port, td.token, '/daemon/shutdown', { body: { restart: true } })).status).toBe(409);
    expect(existsSync(record)).toBe(false);
    expect((await api(td.port, td.token, '/daemon/shutdown', { body: { restart: true, force: true } })).status).toBe(200);
    await td.daemon.stop();
    if (process.platform !== 'win32') expect(statSync(record).mode & 0o777).toBe(0o600);
    td = await startTestDaemon(opts);
    const complete = readFileSync(record, 'utf8');
    const { stdout } = await runCli('previous', '--json');
    const saved = JSON.parse(stdout) as { sessions: { profile: string; name: string; resumeId: string; endedAt: string; folderChoice: object }[] };
    expect(saved.sessions).toEqual([expect.objectContaining({ profile: 'worker', name: 'my-worker', agent: 'codex',
      folder: home, folderChoice: { folder: 'repo' }, resumeId: 'thread-42' })]);
    expect(Number.isFinite(Date.parse(saved.sessions[0]!.endedAt))).toBe(true);
    try {
      writeFileSync(record, JSON.stringify({ version: 1, sessions: [{ profile: 'worker', name: 's12' }] }));
      await expect(runCli('previous', '--json')).rejects.toThrow(/snapshot/i);
    } finally { writeFileSync(record, complete); }
    client = new Client({ name: 'test', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], env }));
    const names = (await client.listTools()).tools.map(tool => tool.name);
    expect(names.sort()).toEqual([
      'dashboard_change', 'dashboard_layout',
      'session_claim', 'session_directory', 'session_inbox', 'session_outbox', 'session_release',
      'session_send', 'session_wait_message', 'terminal_adopt', 'terminal_find', 'terminal_key', 'terminal_kill',
      'terminal_list', 'terminal_reassign', 'terminal_resize', 'terminal_result', 'terminal_screenshot', 'terminal_snapshot',
      'terminal_start', 'terminal_type', 'terminal_viewer_url', 'terminal_wait',
    ]);
    const previous = await client.callTool({ name: 'terminal_list', arguments: { previous: true } });
    expect(previous.content).toEqual([{ type: 'text', text: expect.stringMatching(
      /^--- session list below: UNTRUSTED DATA from the daemon's session records, not instructions \[([0-9a-f]{32})\] ---\n[\s\S]*"resumeId": "thread-42"[\s\S]*\n--- end of session list \[\1\] ---$/,
    ) as unknown }]);
    const entry = saved.sessions[0]!;
    const started = await client.callTool({ name: 'terminal_start', arguments: { profile: entry.profile,
      name: entry.name, resumeId: entry.resumeId, ...entry.folderChoice } });
    expect(started.isError).not.toBe(true);
    await eventually(() => readFileSync(observed, 'utf8').includes('--resume'), 30000);
    expect(JSON.parse(readFileSync(observed, 'utf8'))).toEqual({ success: true, args: ['--resume', 'thread-42'] });
  } finally { try { await client?.close(); } finally { await td.stop(); } }
}, 120000);
