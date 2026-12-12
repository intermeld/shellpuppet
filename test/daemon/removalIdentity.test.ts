import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { acquireHomeOwner, AlreadyRunningError, DiscoveryCleanupError } from '../../src/daemon/homeOwner.js';
import { removalIdentity } from '../../src/daemon/removalIdentity.js';

const query = vi.hoisted(() => ({ execFile: vi.fn(), readFile: vi.fn(), kill: vi.fn() }));
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), execFile: query.execFile }));
vi.mock('node:fs/promises', async original => ({ ...await original<typeof import('node:fs/promises')>(), readFile: query.readFile }));

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback port.');
  return address.port;
}

it('preserves the cleanup marker and refuses within the bound when the OS query never settles', async () => {
  query.execFile.mockReturnValue({ kill: query.kill });
  query.readFile.mockImplementation(() => new Promise(() => {}));
  const home = mkdtempSync(join(tmpdir(), 'shellpuppet-query-'));
  const owner = createServer();
  const contender = createServer();
  const guard = new AbortController();
  try {
    const [ownerPort, contenderPort] = await Promise.all([listen(owner), listen(contender)]);
    const directory = join(home, 'daemon-owner');
    mkdirSync(directory);
    const marker = join(directory, [process.pid, ownerPort, randomUUID(), 'removal'].join('.'));
    writeFileSync(marker, 'start-v1:' + '0'.repeat(64));
    const start = acquireHomeOwner({ homePath: home, verifiedHome: () => home }, contenderPort, randomUUID());
    const outcome = await Promise.race([
      start.catch((error: unknown) => error),
      delay(6_500, 'still pending', { signal: guard.signal }),
    ]);
    expect(outcome).toBeInstanceOf(DiscoveryCleanupError);
    expect(existsSync(marker)).toBe(true);
    if (process.platform === 'linux') {
      expect(query.readFile.mock.calls[0]?.[1]).toMatchObject({ signal: { aborted: true } });
    } else {
      expect(query.execFile).toHaveBeenCalledTimes(1);
      expect(query.kill).toHaveBeenCalledWith('SIGKILL');
    }
  } finally {
    guard.abort();
    await Promise.all([owner, contender].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    rmSync(home, { recursive: true, force: true });
  }
}, 12_000);

it('bounds asynchronous Linux proc reads and preserves the existing boot ID and start tick fingerprint', async () => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    const pid = process.pid + 1;
    const stat = [`${String(pid)} (name) S`, ...Array<string>(18).fill('0'), '1234'].join(' ');
    const statPath = `/proc/${String(pid)}/stat`;
    for (const blocked of [statPath, '/proc/sys/kernel/random/boot_id']) {
      query.readFile.mockReset().mockImplementation(() => new Promise(() => {}));
      if (blocked !== statPath) query.readFile.mockResolvedValueOnce(stat);
      await expect(removalIdentity(pid, 50)).rejects.toThrow('timed out');
      expect(query.readFile.mock.lastCall).toMatchObject([blocked, { signal: { aborted: true } }]);
    }
    query.readFile.mockResolvedValueOnce(stat).mockResolvedValueOnce('boot-id\n');
    const fingerprint = createHash('sha256').update('linux/boot-id/1234').digest('hex');
    await expect(removalIdentity(pid, 1_000)).resolves.toBe('start-v1:' + fingerprint);
  } finally { Object.defineProperty(process, 'platform', { value: platform }); }
});

it('gives one of two waiting starters the home when legacy cleanup releases it', async () => {
  const home = mkdtempSync(join(tmpdir(), 'shellpuppet-contenders-'));
  const servers = [createServer(), createServer(), createServer()];
  try {
    const [owner, ...starters] = await Promise.all(servers.map(listen));
    const directory = join(home, 'daemon-owner');
    mkdirSync(directory);
    const marker = join(directory, [process.pid, owner, randomUUID(), 'removal'].join('.'));
    writeFileSync(marker, '');
    const verified = { homePath: home, verifiedHome: () => home };
    const contenders = Promise.allSettled(starters.map(port => acquireHomeOwner(verified, port, randomUUID())));
    await delay(50);
    rmSync(marker);
    const outcomes = await contenders;
    const winners = outcomes.filter(result => result.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    expect(outcomes.find(result => result.status === 'rejected')?.reason).toBeInstanceOf(AlreadyRunningError);
    expect(winners[0]!.value.held()).toBe(true);
    winners[0]!.value.release();
  } finally {
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    rmSync(home, { recursive: true, force: true });
  }
});
