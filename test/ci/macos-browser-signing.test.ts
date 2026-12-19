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
      if (command === '/usr/bin/xattr') return { exitCode: 0, stdout: args[0] === '-r' ? bundle + '/private-file: com.apple.quarantine\\n' : args[0] === bundle ? 'com.apple.quarantine\\nprivate-attribute' : 'private-attribute' };
      if (args.includes('--display')) return { exitCode: 0, stderr: 'Executable=' + executable + '\\nSignature=adhoc\\nTeamIdentifier=private-id' };
      if (args.includes('--ignore-resources')) return { exitCode: 0 };
      return { exitCode: 1, state: 'exited', stderr: args.includes('--deep') ? bundle + ': a sealed resource is missing or invalid\\nfile modified: private-output' : executable + ': invalid signature (code or signature have been modified)' };
    });
    assert.deepEqual(calls, [
      ['/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', bundle + '/Contents/Info.plist']],
      ['/usr/bin/codesign', ['--verify', '--strict', executable]],
      ['/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]],
      ['/usr/bin/codesign', ['--display', '--verbose=4', executable]],
      ['/usr/bin/codesign', ['--display', '--verbose=4', bundle]],
      ['/usr/bin/xattr', [executable]],
      ['/usr/bin/xattr', [bundle]],
      ['/usr/bin/codesign', ['--verify', '--strict', '--ignore-resources', executable]],
      ['/usr/bin/xattr', ['-r', bundle]],
    ]);
    console.log(JSON.stringify(result));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, helper], { encoding: 'utf8', timeout: 5_000 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('private');
  expect(JSON.parse(result.stdout)).toEqual({ executable: 'Google Chrome for Testing', bundleVersion: '159.0.8154.59',
    executableSignature: { exitCode: 1, state: 'exited', reason: 'invalid-signature', type: 'adhoc', quarantine: 'absent' },
    bundleSignature: { exitCode: 1, state: 'exited', reason: 'invalid-resource', type: 'adhoc', quarantine: 'present' },
    codeOnlySignature: { exitCode: 0, state: 'exited', reason: 'valid' }, bundleTreeQuarantine: 'present' });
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
    bad: { executable: 'Google Chrome', bundleVersion: null, executableSignature: { exitCode: null, state: 'unavailable', reason: 'unavailable', type: 'unknown', quarantine: 'unknown' },
      bundleSignature: { exitCode: null, state: 'interrupted', reason: 'unavailable', type: 'unknown', quarantine: 'unknown' },
      codeOnlySignature: { exitCode: null, state: 'unavailable', reason: 'unavailable' }, bundleTreeQuarantine: 'unknown' },
    unknown: { executable: null, bundleVersion: null, executableSignature: null, bundleSignature: null, codeOnlySignature: null, bundleTreeQuarantine: 'unknown' },
  });
});

it('publishes only the signing report schema even if a log record contains unexpected fields', () => {
  const directory = mkdtempSync(join(tmpdir(), 'browser-signing-test-'));
  try {
    writeFileSync(join(directory, 'vitest-macos-capture-signing.jsonl'), JSON.stringify({ phase: 'capture-exit', pid: 22729,
      observedAtMs: 100, checkedAtMs: 101, finishedAtMs: 102, executable: 'Google Chrome', bundleVersion: '159.0.8154.59',
      trigger: 'SIGKILL', executableSignature: { exitCode: 1, state: 'exited', reason: 'unsigned', type: 'unsigned', quarantine: 'absent', stdout: 'private-output' },
      bundleSignature: { exitCode: null, state: 'interrupted', reason: 'private-reason', type: 'private-type', quarantine: 'private-attribute', stderr: 'private-output' },
      codeOnlySignature: { exitCode: 0, state: 'exited', reason: 'valid', stdout: 'private-output' }, bundleTreeQuarantine: 'private-value', path: '/private/path', args: ['private-argument'] }) + '\n');
    const result = spawnSync(process.execPath, [fileURLToPath(helper), 'report'], {
      env: { ...process.env, RUNNER_TEMP: directory }, encoding: 'utf8', timeout: 5_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('private');
    expect(JSON.parse(result.stdout)).toEqual({ phase: 'capture-exit', pid: 22729, observedAtMs: 100, checkedAtMs: 101,
      finishedAtMs: 102, executable: 'Google Chrome', bundleVersion: '159.0.8154.59', trigger: 'SIGKILL',
      executableSignature: { exitCode: 1, state: 'exited', reason: 'unsigned', type: 'unsigned', quarantine: 'absent' },
      bundleSignature: { exitCode: null, state: 'interrupted', reason: 'unavailable', type: 'unknown', quarantine: 'unknown' },
      codeOnlySignature: { exitCode: 0, state: 'exited', reason: 'valid' }, bundleTreeQuarantine: 'unknown' });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it('reports a post-failure assessment as a separate decision with only recognised source values', () => {
  const program = `
    import assert from 'node:assert/strict';
    import process from 'node:process';
    const { assessBrowser } = await import(process.argv[1]);
    const bundle = '/private-user/Google Chrome.app';
    const executable = bundle + '/Contents/MacOS/Google Chrome';
    const rejected = await assessBrowser(executable, async (command, args) => {
      assert.equal(command, '/usr/sbin/spctl');
      assert.deepEqual(args, ['--assess', '--type', 'execute', '--verbose=2', bundle]);
      return { exitCode: 3, stderr: bundle + ': rejected\\nsource=No Matching Rule\\norigin=private-id' };
    });
    const unknown = await assessBrowser(executable, async () => ({ exitCode: 1, stderr: 'source=private-id' }));
    console.log(JSON.stringify({ rejected, unknown }));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, helper], { encoding: 'utf8', timeout: 5_000 });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('private');
  expect(JSON.parse(result.stdout)).toEqual({
    rejected: { executable: 'Google Chrome', assessment: { exitCode: 3, state: 'exited', decision: 'rejected', source: 'No Matching Rule' } },
    unknown: { executable: 'Google Chrome', assessment: { exitCode: 1, state: 'exited', decision: 'unavailable', source: null } },
  });
});
