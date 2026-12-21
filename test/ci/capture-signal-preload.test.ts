import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const preload = new URL('../../scripts/ci-capture-signal-preload.mjs', import.meta.url).href;
const fixture = fileURLToPath(new URL('../fixtures/ci-capture-signal.mjs', import.meta.url));

it('correlates capture children and both Node signal APIs without recording private arguments', () => {
  const directory = mkdtempSync(join(tmpdir(), 'capture-signal-test-'));
  try {
    const log = join(directory, 'signals.jsonl');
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
      expect(exits[i]).toMatchObject({ pid: spawns[i]!.pid, stderrBytes: i === 0 ? Buffer.byteLength('private-fixture') : null });
    }
    expect(attempts[0]).toMatchObject({ api: 'ChildProcess.kill', signal: 'SIGTERM' });
    expect(attempts[1]).toMatchObject({ api: 'process.kill', signal: 'SIGKILL' });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('preserves successful kills and the native ESRCH when stack formatting throws', () => {
  const directory = mkdtempSync(join(tmpdir(), 'capture-signal-stack-test-'));
  try {
    const log = join(directory, 'signals.jsonl');
    const options = { env: { ...process.env, SP_CI_CAPTURE_SIGNAL_LOG: log }, encoding: 'utf8', timeout: 15_000 } as const;
    const baseline = spawnSync(process.execPath, [fixture, '--throwing-stack'], options);
    expect(baseline.error).toBeUndefined();
    expect(baseline.status, baseline.stderr).toBe(0);
    expect(JSON.parse(baseline.stdout)).toMatchObject({ outcomes: [true, true], failure: { code: 'ESRCH' } });

    const traced = spawnSync(process.execPath, ['--import', preload, fixture, '--throwing-stack'], options);
    expect(traced.error).toBeUndefined();
    expect(traced.status, traced.stderr).toBe(0);
    expect(traced.stdout).toBe(baseline.stdout);
    const records = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    const attempts = records.filter(record => record.event === 'signal attempt');
    expect(attempts).toHaveLength(3);
    expect(attempts.every(record => Array.isArray(record.callSites) && record.callSites.length === 0)).toBe(true);
    expect(attempts[2]).toMatchObject({ targetPid: 99_999_999, api: 'process.kill', signal: 'SIGTERM' });
    expect(records.filter(record => record.event === 'signal result')).toEqual([
      expect.objectContaining({ sent: true }), expect.objectContaining({ sent: true }),
      expect.objectContaining({ attempt: attempts[2]!.attempt, sent: false, code: 'ESRCH' }),
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('forwards the original receiver and argument list and preserves result and exception identities', () => {
  const directory = mkdtempSync(join(tmpdir(), 'capture-signal-forward-test-'));
  try {
    const program = `
      import assert from 'node:assert/strict';
      import { ChildProcess } from 'node:child_process';
      import process from 'node:process';
      const receiver = { pid: 123 };
      const result = { private: 'private-result-value' };
      const failure = new Error('fixture failure');
      let codeAccesses = 0;
      Object.defineProperty(failure, 'code', { get() { codeAccesses++; throw new Error('code failed'); } });
      process.kill = function (...args) {
        assert.equal(this, receiver);
        assert.deepEqual(args, [123, undefined, 'private-extra-argument']);
        throw failure;
      };
      ChildProcess.prototype.kill = function (...args) {
        assert.equal(this, receiver);
        assert.deepEqual(args, []);
        return result;
      };
      await import(process.argv[1]);
      Error.prepareStackTrace = () => { throw new Error('stack failed'); };
      assert.throws(() => process.kill.call(receiver, 123, undefined, 'private-extra-argument'), error => error === failure);
      assert.equal(ChildProcess.prototype.kill.call(receiver), result);
      assert.equal(codeAccesses, 0);
    `;
    const log = join(directory, 'signals.jsonl');
    const traced = spawnSync(process.execPath, ['--input-type=module', '-e', program, preload], {
      env: { ...process.env, SP_CI_CAPTURE_SIGNAL_LOG: log }, encoding: 'utf8', timeout: 15_000,
    });
    expect(traced.error).toBeUndefined();
    expect(traced.status, traced.stderr).toBe(0);
    const raw = readFileSync(log, 'utf8');
    expect(raw).not.toContain('private-result-value');
    expect(raw).not.toContain('private-extra-argument');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
