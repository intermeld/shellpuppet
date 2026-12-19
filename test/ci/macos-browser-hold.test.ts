import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

const helper = new URL('../../scripts/ci-macos-browser-hold.mjs', import.meta.url).href;

it('samples the identified live child and reduces process, memory and stack output to public fields', () => {
  const program = `
    import assert from 'node:assert/strict';
    import process from 'node:process';
    const { inspectBrowserHold } = await import(process.argv[1]);
    const executable = '/private-user/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
    const calls = [];
    const result = await inspectBrowserHold(executable, 19053, 18694, async (command, args) => {
      calls.push([command, args]);
      if (args.includes('-p')) return { exitCode: 0, stdout: '18694 S+ 2048 0:00.12 ' + executable + '\\n' };
      if (command === '/bin/ps') return { exitCode: 0, stdout: '19053 18694\\n211 19053\\n212 19053\\n213 212\\n' };
      if (command === '/usr/bin/memory_pressure') return { exitCode: 0, stdout: 'System-wide memory free percentage: 73%\\nprivate-output' };
      if (command === '/usr/bin/vm_stat') return { exitCode: 0, stdout: 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\\nPageouts: 12.\\nSwapins: 20.\\nSwapouts: 17.\\nPages occupied by compressor: 431.\\nprivate-output' };
      return { exitCode: 0, stdout: 'Path: ' + executable + '\\nCall graph:\\n    100 Thread_1 DispatchQueue_1: com.apple.main-thread (serial)\\n    + 100 SecAssessmentCreate (in Security) [private-address]\\n    + ! 95 mach_msg2_trap (in libsystem_kernel.dylib) [private-address]\\n    10 Thread_2 private-thread\\n    + 10 MTLCopyAllDevices (in Metal) [private-address]\\n    + 2 private-function (in private-image)\\nBinary Images:\\n   123 csops private-image' };
    });
    assert.deepEqual(calls, [
      ['/bin/ps', ['-ww', '-p', '19053', '-o', 'ppid=,state=,rss=,time=,comm=']],
      ['/usr/bin/sample', ['19053', '1', '10', '-file', '/dev/stdout']],
      ['/bin/ps', ['-ax', '-o', 'pid=,ppid=']],
      ['/usr/bin/memory_pressure', ['-Q']],
      ['/usr/bin/vm_stat', []],
    ]);
    console.log(JSON.stringify(result));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, helper], { encoding: 'utf8', timeout: 5_000 });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('private');
  expect(JSON.parse(result.stdout)).toEqual({ executable: 'Google Chrome for Testing',
    process: { state: 'S', rssKiB: 2048, cpuMs: 120 }, snapshotState: 'matched', childCount: 2, memoryFreePercent: 73,
    vm: { pageSize: 16384, pageouts: 12, swapins: 20, swapouts: 17, compressedPages: 431 },
    sampleExitCode: 0, sampleGraphPresent: true, sampleFrames: ['graphics', 'ipc-wait', 'security-assessment'], mainThreadFrames: ['ipc-wait', 'security-assessment'] });
});

it('does not sample a stale PID and distinguishes unavailable sample and memory data', () => {
  const program = `
    import assert from 'node:assert/strict';
    import process from 'node:process';
    const { inspectBrowserHold } = await import(process.argv[1]);
    const executable = '/private/Google Chrome.app/Contents/MacOS/Google Chrome';
    let calls = 0;
    const stale = await inspectBrowserHold(executable, 10, 20, async () => {
      calls++;
      return { exitCode: 0, stdout: '21 S 12 0:00.01 ' + executable };
    });
    assert.equal(calls, 1);
    const partial = await inspectBrowserHold(executable, 10, 20, async (command, args) => args.includes('-p') ?
      { exitCode: 0, stdout: '20 U 32 1:02:03.04 ' + executable } : { exitCode: null, stderr: 'private-output' });
    console.log(JSON.stringify({ stale, partial }));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, helper], { encoding: 'utf8', timeout: 5_000 });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('private');
  expect(JSON.parse(result.stdout)).toEqual({ stale: { executable: 'Google Chrome', process: null, snapshotState: 'identity-unconfirmed' },
    partial: { executable: 'Google Chrome', process: { state: 'U', rssKiB: 32, cpuMs: 3723040 }, snapshotState: 'matched', childCount: null,
      memoryFreePercent: null, vm: null, sampleExitCode: null, sampleGraphPresent: false, sampleFrames: [], mainThreadFrames: null } });
});

it('requests hold diagnostics only while a child is alive without an endpoint', () => {
  const program = `
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    import { mkdtemp, rm, writeFile } from 'node:fs/promises';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import process from 'node:process';
    import { setTimeout as wait } from 'node:timers/promises';
    const { watchCaptureStartup } = await import(process.argv[1]);
    const directory = await mkdtemp(join(tmpdir(), 'capture-hold-'));
    const child = () => Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
    const seen = [];
    try {
      const held = child();
      // Keep a referenced deadline so a missing callback fails deterministically.
      await Promise.race([
        new Promise(resolve => watchCaptureStartup(held, directory, (at, delay) => {
          seen.push(delay); held.exitCode = 0; held.emit('exit'); resolve();
        }, [5, 100])),
        wait(1000).then(() => { throw new Error('hold callback missing'); }),
      ]);
      const exited = child();
      watchCaptureStartup(exited, directory, () => seen.push('exited'), [5, 15]);
      exited.signalCode = 'SIGTERM'; exited.emit('exit');
      await writeFile(join(directory, 'DevToolsActivePort'), 'private-port');
      watchCaptureStartup(child(), directory, () => seen.push('ready'), [5, 15]);
      await wait(150);
      assert.deepEqual(seen, [5]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, helper], { encoding: 'utf8', timeout: 5_000 });
  expect(result.status, result.stderr).toBe(0);
});
