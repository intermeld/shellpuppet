import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const helper = new URL('../../scripts/ci-macos-browser-signing.mjs', import.meta.url).href;

it('reads a browser bundle version and verifies the executable and bundle without recording tool output or paths', () => {
  const program = `
    import assert from 'node:assert/strict';
    import process from 'node:process';
    const { inspectBrowserSigning } = await import(process.argv[1]);
    const bundle = '/private-user/Google Chrome for Testing.app';
    const executable = bundle + '/Contents/MacOS/Google Chrome for Testing';
    const calls = [];
    const result = await inspectBrowserSigning(executable, async (command, args) => {
      calls.push([command, args]);
      if (command === '/usr/bin/plutil') return { exitCode: 0, state: 'exited', stdout: '159.0.8154.59\\n' };
      return { exitCode: args.includes('--deep') ? 1 : 0, state: 'exited', stdout: 'private-output ' + executable };
    });
    assert.deepEqual(calls, [
      ['/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', bundle + '/Contents/Info.plist']],
      ['/usr/bin/codesign', ['--verify', '--strict', executable]],
      ['/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]],
    ]);
    console.log(JSON.stringify(result));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, helper], { encoding: 'utf8', timeout: 5_000 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('private');
  expect(JSON.parse(result.stdout)).toEqual({ executable: 'Google Chrome for Testing', bundleVersion: '159.0.8154.59',
    executableSignature: { exitCode: 0, state: 'exited' }, bundleSignature: { exitCode: 1, state: 'exited' } });
});

it('omits malformed versions and unknown executables and distinguishes interrupted verification', () => {
  const program = `
    import process from 'node:process';
    const { inspectBrowserSigning } = await import(process.argv[1]);
    const executable = '/private/Google Chrome.app/Contents/MacOS/Google Chrome';
    const bad = await inspectBrowserSigning(executable, async (command, args) => {
      if (command === '/usr/bin/plutil') return { exitCode: 0, stdout: '159.0.8154.59 private-secret' };
      return { exitCode: 'private-secret', state: args.includes('--deep') ? 'interrupted' : 'private-secret' };
    });
    const unknown = await inspectBrowserSigning('/private/Private Secret.app/Contents/MacOS/Private Secret', () => {
      throw new Error('Should not inspect an unknown executable');
    });
    console.log(JSON.stringify({ bad, unknown }));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, helper], { encoding: 'utf8', timeout: 5_000 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('private');
  expect(JSON.parse(result.stdout)).toEqual({
    bad: { executable: 'Google Chrome', bundleVersion: null, executableSignature: { exitCode: null, state: 'unavailable' },
      bundleSignature: { exitCode: null, state: 'interrupted' } },
    unknown: { executable: null, bundleVersion: null, executableSignature: null, bundleSignature: null },
  });
});

it('publishes only the signing report schema even if a log record contains unexpected fields', () => {
  const directory = mkdtempSync(join(tmpdir(), 'browser-signing-test-'));
  try {
    writeFileSync(join(directory, 'vitest-macos-capture-signing.jsonl'), JSON.stringify({ phase: 'capture-exit', pid: 22729,
      observedAtMs: 100, checkedAtMs: 101, finishedAtMs: 102, executable: 'Google Chrome', bundleVersion: '159.0.8154.59',
      trigger: 'SIGKILL', executableSignature: { exitCode: 1, state: 'exited', stdout: 'private-output' },
      bundleSignature: { exitCode: null, state: 'interrupted', stderr: 'private-output' }, path: '/private/path', args: ['private-argument'] }) + '\n');
    const result = spawnSync(process.execPath, [fileURLToPath(helper), 'report'], {
      env: { ...process.env, RUNNER_TEMP: directory }, encoding: 'utf8', timeout: 5_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('private');
    expect(JSON.parse(result.stdout)).toEqual({ phase: 'capture-exit', pid: 22729, observedAtMs: 100, checkedAtMs: 101,
      finishedAtMs: 102, executable: 'Google Chrome', bundleVersion: '159.0.8154.59', trigger: 'SIGKILL',
      executableSignature: { exitCode: 1, state: 'exited' }, bundleSignature: { exitCode: null, state: 'interrupted' } });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
