import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('correlates capture children and both Node signal APIs without recording private arguments', () => {
  const directory = mkdtempSync(join(tmpdir(), 'capture-signal-test-'));
  try {
    const log = join(directory, 'signals.jsonl');
    const preload = new URL('../../scripts/ci-capture-signal-preload.mjs', import.meta.url).href;
    const fixture = fileURLToPath(new URL('../fixtures/ci-capture-signal.mjs', import.meta.url));
    const result = spawnSync(process.execPath, ['--import', preload, fixture], {
      env: { ...process.env, SP_CI_CAPTURE_SIGNAL_LOG: log }, encoding: 'utf8', timeout: 15_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const raw = readFileSync(log, 'utf8');
    expect(raw).not.toContain('private-fixture');
    expect(raw).not.toContain(directory);
    const records = raw.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    const spawns = records.filter(record => record.event === 'capture spawn');
    const attempts = records.filter(record => record.event === 'signal attempt');
    const results = records.filter(record => record.event === 'signal result');
    const exits = records.filter(record => record.event === 'capture exit');
    expect(spawns).toHaveLength(2);
    expect(attempts).toHaveLength(2); // No signal-0 liveness queries.
    expect(results).toHaveLength(2);
    expect(exits).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      expect(typeof spawns[i]!.pid).toBe('number');
      const targetPid = Number(spawns[i]!.pid);
      const detached = i === 1 && process.platform !== 'win32';
      if (detached) expect(spawns[i]!.pgid).toBe(targetPid);
      else if (process.platform === 'darwin') expect(typeof spawns[i]!.pgid).toBe('number');
      else expect(spawns[i]!.pgid).toBeNull();
      expect(attempts[i]).toMatchObject({ targetPid: detached ? -targetPid : targetPid, senderPid: spawns[i]!.senderPid });
      expect(attempts[i]!.callSites).toEqual(expect.arrayContaining([
        expect.stringMatching(/^test\/fixtures\/ci-capture-signal\.mjs:/),
      ]));
      expect(results[i]).toMatchObject({ attempt: attempts[i]!.attempt, sent: true });
      expect(exits[i]).toMatchObject({ pid: spawns[i]!.pid });
    }
    expect(attempts[0]).toMatchObject({ api: 'ChildProcess.kill', signal: 'SIGTERM' });
    expect(attempts[1]).toMatchObject({ api: 'process.kill', signal: 'SIGKILL' });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
