import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureDaemon, waitForPendingDaemon } from '../../src/client/http.js';
import { daemonStatePath, type DaemonState } from '../../src/daemon/paths.js';
import { writeRestartHold } from '../../src/daemon/restartHold.js';

const outgoing: DaemonState = { port: 9_123, token: 'outgoing-fixture', pid: process.pid,
  version: 'old', startedAt: 'same-time', instanceId: 'outgoing-instance' };
const replacement: DaemonState = { ...outgoing, token: 'replacement-fixture', pid: process.pid + 1,
  version: 'new', instanceId: 'replacement-instance' };

let home: string;
const fetchHealth = vi.fn<typeof fetch>();

function publish(state: DaemonState): void {
  fs.writeFileSync(daemonStatePath(home), JSON.stringify(state));
}

function hold(): void {
  writeRestartHold(home, 30, { pid: outgoing.pid, port: outgoing.port,
    instanceId: outgoing.instanceId, startMode: 'direct' });
}

function healthy(state: Pick<DaemonState, 'version' | 'pid' | 'instanceId'>): Response {
  return Response.json({ ok: true, version: state.version, pid: state.pid, instanceId: state.instanceId });
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'shellpuppet-discovery-'));
  publish(outgoing);
  fetchHealth.mockReset();
  vi.stubGlobal('fetch', fetchHealth);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('restart peer discovery', () => {
  it('offers no authenticated connection to a listener without a matching publication', async () => {
    hold();
    fetchHealth.mockImplementation(() => Promise.resolve(healthy({ ...outgoing, instanceId: 'other-instance' })));
    const outcome = expect(ensureDaemon({ home, startWaitTimeoutMs: 450 })).rejects.toThrow('stopped for a restart');
    await Promise.all([outcome, vi.runAllTimersAsync()]);
    expect(fetchHealth).toHaveBeenCalledTimes(3);
    for (const [url, init] of fetchHealth.mock.calls) {
      expect(url).toMatch(/\/health$/);
      expect(new Headers(init?.headers).has('Authorization')).toBe(false);
    }
  });

  it('waits for a replacement on the same port to publish a record that matches both health fields', async () => {
    hold();
    fetchHealth.mockResolvedValueOnce(healthy(replacement))
      .mockImplementationOnce(() => {
        publish(replacement);
        return Promise.resolve(healthy({ ...replacement, pid: outgoing.pid }));
      })
      .mockResolvedValueOnce(healthy(replacement));
    const outcome = ensureDaemon({ home, startWaitTimeoutMs: 600 });
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ port: replacement.port, pid: replacement.pid,
      instanceId: replacement.instanceId, token: replacement.token });
    expect(fetchHealth).toHaveBeenCalledTimes(3);
  });

  it('takes the token from the current record when publication completes during a same-port health probe', async () => {
    hold();
    fetchHealth.mockImplementationOnce(() => {
      publish(replacement);
      return Promise.resolve(healthy(replacement));
    });
    await expect(ensureDaemon({ home, startWaitTimeoutMs: 600 })).resolves.toMatchObject({
      instanceId: replacement.instanceId, token: replacement.token,
    });
  });

  it.each([
    { name: 'ensureDaemon', discover: ensureDaemon },
    { name: 'waitForPendingDaemon', discover: waitForPendingDaemon },
  ])('checks a hold published during ordinary discovery ($name)', async ({ discover }) => {
    fetchHealth.mockImplementationOnce(() => {
      hold();
      return Promise.resolve(healthy(replacement));
    }).mockImplementation(() => Promise.resolve(healthy(replacement)));
    const outcome = expect(discover({ home, startWaitTimeoutMs: 450 })).rejects.toThrow('stopped for a restart');
    await Promise.all([outcome, vi.runAllTimersAsync()]);
  });
});
