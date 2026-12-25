import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { parseDaemonConfig } from '../../src/daemon/config.js';
import { readDaemonState } from '../../src/daemon/paths.js';
import { api, makeTempHome, removeTempHome, repoRoot, startTestDaemon } from './helpers.js';

it('names the folder field accepted by each launch profile', async () => {
  const base = { command: process.execPath, shell: false, cwd: 'ask' };
  const { config } = parseDaemonConfig({ launcher: { sessionLaunch: ['chair'], profiles: [
    { ...base, name: 'hermes', agent: 'hermes', folders: 'any' },
    { ...base, name: 'named', folders: [{ name: 'repo', path: repoRoot }] },
    { ...base, name: 'mixed', folders: 'any', folderRoots: [repoRoot] },
  ] } });
  const td = await startTestDaemon({ launchProfiles: config.launcher, messaging: { enabled: true, allow: [] } });
  try {
    const claim = (await api(td.port, td.token, '/messages/claims', { body: { name: 'chair' } })).body;
    const headers = { 'x-shellpuppet-claim': String(claim['claimId']), 'x-shellpuppet-claim-secret': String(claim['secret']) };
    const missing = async (profile: string) => {
      const result = await api(td.port, td.token, '/launcher/launch', { headers, body: { profile } });
      expect(result.status).toBe(400);
      return result.body['error'];
    };
    expect(await missing('named')).toBe('folder (string) is required for profile "named".');
    expect.soft(await missing('hermes')).toBe('folderPath (string) is required for profile "hermes".');
    expect(await missing('mixed')).toMatch(/folderPath.*or.*folder.*rootIndex/);
  } finally { await td.stop(); }
});

it('shows dashboard layout options without starting the daemon', async () => {
  const home = makeTempHome();
  try {
    const { stdout } = await promisify(execFile)(process.execPath,
      [join(repoRoot, 'dist', 'cli', 'index.js'), 'dashboard', 'layout', '--help'],
      { env: { ...process.env, SHELLPUPPET_HOME: home } });
    expect(readDaemonState(home)).toBeNull();
    expect(stdout).toContain('shellpuppet dashboard layout');
    expect(stdout).toMatch(/--operation ID +.*open.*close/i);
    expect(stdout).toMatch(/--saved +.*without starting the daemon/i);
    expect(stdout).toMatch(/--json +.*resume IDs/i);
    expect(stdout).not.toContain('shellpuppet start ');
  } finally { removeTempHome(home); }
});
