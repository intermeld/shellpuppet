import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionOptions } from '../../src/core/types.js';
import { parseDaemonConfig } from '../../src/daemon/config.js';
import { createAuditor } from '../../src/daemon/audit.js';
import { api, eventually, makeTempHome, startTestDaemon, type TestDaemon } from './helpers.js';

it('sets the mailbox switch only for an effective interactive channel launch', async () => {
  const home = makeTempHome();
  const channel = { name: 'channel', command: process.execPath, agent: 'claude', mailboxChannel: 'development',
    args: ['--', '-p'], cwd: home, shell: false };
  const { config, problems } = parseDaemonConfig({ launcher: { sessionLaunch: ['desk'], profiles: [
    channel, { name: 'plain', command: process.execPath, args: ['--print'], cwd: home, shell: false },
  ] } });
  expect(problems).toEqual([]);
  const launcher = config.launcher!;
  const base = launcher.profiles[0]!;
  // Embedded daemons can supply prepared profiles directly.
  launcher.profiles.push({ ...base, name: 'late', args: ['--', ...base.args] },
    { ...base, name: 'print', args: [...base.args.slice(0, 2), '--print'] });
  const spawned: SessionOptions[] = [];
  const td: TestDaemon = await startTestDaemon({ home, launchProfiles: launcher, messaging: { enabled: true, allow: [] },
    daemonEnv: { SHELLPUPPET_MAILBOX_CHANNEL: '1' }, dashboardSessionFactory(options) {
      spawned.push(options);
      return td.daemon['manager'].create({ ...options, command: process.execPath, args: ['-e', '0'] });
    } });
  try {
    const grant = await api(td.port, td.token, '/messages/claims', { body: { name: 'desk' } });
    expect(grant.status).toBe(201);
    const headers = { 'x-shellpuppet-claim': String(grant.body.claimId), 'x-shellpuppet-claim-secret': String(grant.body.secret) };
    const launch = (profile: string) => api(td.port, td.token, '/launcher/launch', { headers, body: { profile } });
    const late = await launch('late');
    expect(late.status).toBe(400);
    expect(late.body.error).toContain('terminator');
    const print = await launch('print');
    expect(print.status).toBe(400);
    expect(print.body.error).toContain('interactive');
    expect(spawned).toHaveLength(0);
    expect((await launch('channel')).status).toBe(200);
    expect((await launch('plain')).status).toBe(200);
    expect(spawned[0]).toMatchObject({ args: ['--dangerously-load-development-channels', 'server:shellpuppet', '--', '-p'],
      env: { SHELLPUPPET_MAILBOX_CHANNEL: '1' } });
    expect(spawned[1]?.env?.['SHELLPUPPET_MAILBOX_CHANNEL']).toBeUndefined();
  } finally { await td.stop(); }
});

it('forwards the channel flags and environment to a wrapper on launch and resume after a config reload', async () => {
  const td = await startTestDaemon();
  try {
    const script = join(td.home, 'example wrapper.cjs');
    writeFileSync(script, [
      "const fs = require('node:fs');",
      'const argv = [...process.execArgv, ...process.argv.slice(1)];',
      "const receipt = process.env.SHELLPUPPET_SESSION + '.json';",
      'fs.writeFileSync(receipt + ".tmp", JSON.stringify({ argv, channel: process.env.SHELLPUPPET_MAILBOX_CHANNEL }));',
      'fs.renameSync(receipt + ".tmp", receipt);',
    ].join('\n'));
    const profile = { name: 'wrapped', command: process.execPath, cwd: td.home, shell: false, agent: 'claude',
      args: ['--no-warnings', script, '--verbose'], mailboxChannel: 'plugin', mailboxChannelAfter: script,
      resume: ['--resume', '{id}'] };
    writeFileSync(join(td.home, 'config.json'), JSON.stringify({ viewer: { launchMode: 'no-window' },
      messaging: { enabled: true, allow: [] }, launcher: { sessionLaunch: ['desk'], profiles: [profile] } }));
    await td.daemon['configWatcher']!.request();
    const grant = await api(td.port, td.token, '/messages/claims', { body: { name: 'desk' } });
    expect(grant.status).toBe(201);
    const headers = { 'x-shellpuppet-claim': String(grant.body.claimId), 'x-shellpuppet-claim-secret': String(grant.body.secret) };
    for (const resumeId of [undefined, 'thread-12']) {
      const launch = await api(td.port, td.token, '/launcher/launch', { headers, body: { profile: 'wrapped', resumeId } });
      expect(launch.status).toBe(200);
      const receipt = join(td.home, String(launch.body.id) + '.json');
      await eventually(() => existsSync(receipt));
      expect(JSON.parse(readFileSync(receipt, 'utf8'))).toEqual({ channel: '1',
        argv: ['--no-warnings', script, '--channels', 'plugin:shellpuppet@intermeld', '--verbose',
          ...(resumeId ? ['--resume', resumeId] : [])] });
    }
  } finally { await td.stop(); }
});

it('strips channel switches from ordinary start overrides regardless of case', async () => {
  const td = await startTestDaemon();
  try {
    const receipt = join(td.home, 'ordinary.json');
    writeFileSync(join(td.home, 'record.cjs'), [
      "const switches = Object.keys(process.env).filter(key => key.toUpperCase() === 'SHELLPUPPET_MAILBOX_CHANNEL');",
      "require('node:fs').writeFileSync('ordinary.json', JSON.stringify([switches, process.env.EXAMPLE]));",
    ].join('\n'));
    const launched = await api(td.port, td.token, '/sessions', { body: { command: process.execPath, agent: 'claude',
      shell: false, cwd: td.home, args: ['record.cjs'], openViewer: false,
      env: { SHELLPUPPET_MAILBOX_CHANNEL: '1', shellpuppet_mailbox_channel: '1', EXAMPLE: 'kept' } } });
    expect(launched.status).toBeLessThan(300);
    await eventually(() => existsSync(receipt));
    expect(JSON.parse(readFileSync(receipt, 'utf8'))).toEqual([[], 'kept']);
  } finally { await td.stop(); }
});

describe('session launch grants', () => {
  const home = makeTempHome();
  const launchedFile = join(home, 'launched.json');
  const program = join(home, 'profile.cjs');
  const profile = { name: 'chair', role: 'chair', purpose: 'Review {name}', command: process.execPath,
    args: [program], cwd: home, shell: false, envFromDaemon: ['EXAMPLE'] };
  const { config, problems } = parseDaemonConfig({ launcher: { sessionLaunch: ['supervisor', 'review'],
    profiles: [profile, { ...profile, name: 'resumable', resume: ['--resume', '{id}'] },
      { ...profile, name: 'denied', policy: { deny: ['node'] } }] } });
  let now = Date.now();
  const opts = { home, now: () => now, audit: createAuditor(home), launchProfiles: config.launcher, messaging: { enabled: true, allow: [], claimIdleMinutes: 1 }, daemonEnv: { EXAMPLE: 'private-value' } };
  let td: TestDaemon;
  beforeAll(async () => {
    expect(problems).toEqual([]);
    writeFileSync(program, [
      "const fs = require('node:fs');",
      'const args = process.argv.slice(2);',
      'if (args.length) {',
      "  fs.writeFileSync('launched.tmp', JSON.stringify({ args, env: process.env.EXAMPLE, token: process.env.SHELLPUPPET_SESSION_TOKEN }));",
      "  fs.renameSync('launched.tmp', 'launched.json');",
      '}',
      "setInterval(() => { if (fs.existsSync('finished')) process.exit(0); }, 50);",
    ].join('\n'));
    td = await startTestDaemon(opts);
  }, 90000);
  afterAll(async () => {
    writeFileSync(join(home, 'finished'), '');
    await td?.stop();
  }, 120000);
  const claim = async (name: string) => {
    const res = await api(td.port, td.token, '/messages/claims', { body: { name } });
    expect(res.status).toBe(201);
    return { 'x-shellpuppet-claim': String(res.body['claimId']), 'x-shellpuppet-claim-secret': String(res.body['secret']) };
  };
  const launch = (headers: Record<string,string>, body: object) => api(td.port, td.token, '/launcher/launch', { headers, body });
  it('requires a live named grant, confines resume arguments and preserves a granted outside claim across restart', async () => {
    const proof = await claim('supervisor');
    expect((await launch({}, { profile: 'chair' })).status).toBe(403);
    expect((await launch(await claim('other'), { profile: 'chair' })).status).toBe(403);
    expect((await launch({ ...proof, 'x-shellpuppet-claim-secret': 'wrong' }, { profile: 'chair' })).status).toBe(403);
    now += 45_000;
    expect((await api(td.port, td.token, '/messages/inbox', { headers: proof })).status).toBe(200);
    await td.daemon.stop();
    now += 30_000;
    td = await startTestDaemon(opts);
    for (const resumeId of ['', '-flag', 'a&b', 'x\n', 'a'.repeat(129)]) {
      expect((await launch(proof, { profile: 'resumable', resumeId })).status).toBe(400);
    }
    expect((await launch(proof, { profile: 'chair', resumeId: 'abc' })).status).toBe(400);
    expect((await launch(proof, { profile: 'resumable', args: [] })).status).toBe(400);
    expect((await launch(proof, { profile: 'resumable', window: 'other-window' })).status).toBe(400);
    expect((await launch(proof, { profile: 'denied' })).status).toBe(403);
    const launched = await launch(proof, { profile: 'resumable', name: 'review', resumeId: 'Thread-12' });
    expect(launched.status).toBe(200);
    const list = await api(td.port, td.token, '/sessions');
    expect(list.body['sessions']).toEqual([expect.objectContaining({ role: 'chair', name: 'review', purpose: 'Review resumable',
      startedBy: 'supervisor' })]);
    await eventually(() => existsSync(launchedFile));
    const readChild = () => JSON.parse(readFileSync(launchedFile, 'utf8')) as { token: string };
    const child = readChild();
    expect(child).toMatchObject({ args: ['--resume', 'Thread-12'], env: 'private-value' });
    const managed = { 'x-shellpuppet-session': String(launched.body['id']), 'x-shellpuppet-session-token': child.token };
    const next = await launch(managed, { profile: 'chair', name: 'ordinary' });
    expect(next.status).toBe(200);
    expect((await api(td.port, td.token, '/sessions')).body['sessions']).toContainEqual(expect.objectContaining({
      id: next.body['id'], role: 'chair', parentStatus: 'unparented', starter: launched.body['id'], startedBy: 'review'
    }));
    // The daemon has published this identity. Test its grant without waiting on another child file write.
    const ordinaryId = String(next.body['id']);
    const ordinaryToken = td.daemon['manager']['identities'].get(ordinaryId)!.token;
    expect(ordinaryToken).not.toBe(child.token);
    const ordinary = { 'x-shellpuppet-session': ordinaryId, 'x-shellpuppet-session-token': ordinaryToken };
    expect((await launch(ordinary, { profile: 'chair' })).status).toBe(403);
    const audit = readFileSync(join(home, 'audit.log'), 'utf8');
    const entries = audit.trim().split('\n').map(line => JSON.parse(line) as { actor: string; action: string; meta?: { reason?: string } });
    expect(entries.some(entry => entry.actor === 'supervisor' && entry.action === 'refuse' && entry.meta?.reason === 'policy')).toBe(true);
    expect(audit).toContain('"startedBy":"supervisor"');
    expect(audit).not.toContain('private-value');
    expect(audit).not.toContain(proof['x-shellpuppet-claim-secret']);
    const stored = readFileSync(join(home, 'launcher-claims.json'), 'utf8');
    expect(stored).not.toContain(proof['x-shellpuppet-claim-secret']);
  }, 60000);
});
