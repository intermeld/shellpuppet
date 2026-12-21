import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

const helper = new URL('../../scripts/ci-macos-browser-hold.mjs', import.meta.url).href;

it('inspects a live child using only non-suspending status queries and publishes only safe fields', () => {
  const program = `
    import assert from 'node:assert/strict';
    import process from 'node:process';
    const { inspectBrowserHold } = await import(process.argv[1]);
    const executable = '/private-user/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
    const calls = [];
    const result = await inspectBrowserHold(executable, 19053, 18694, async (command, args) => {
      calls.push([command, args]);
      if (args.includes('-M')) return { exitCode: 0, stdout: 'USER PID TT %CPU STAT PRI STIME UTIME COMMAND\\nprivate-user 19053 ?? 0.0 S 31 0:00.00 0:00.00 Google Chrome for Testing\\n             19053 ?? 0.0 S 31 0:00.00 0:00.00\\n             19053 ?? 0.0 U 31 0:00.00 0:00.00\\n' };
      if (args.includes('-p')) return { exitCode: 0, stdout: '18694 S+ 2048 0:00.12 ' + executable + '\\n' };
      if (command === '/bin/ps') return { exitCode: 0, stdout: '19053 18694 982 S 4004\\n211 19053 982 S 4004\\n212 19053 982 S 4004\\n213 212 982 S 4004\\n' };
      if (command === '/usr/bin/memory_pressure') return { exitCode: 0, stdout: 'System-wide memory free percentage: 73%\\nprivate-output' };
      if (command === '/usr/bin/vm_stat') return { exitCode: 0, stdout: 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\\nPageouts: 12.\\nSwapins: 20.\\nSwapouts: 17.\\nPages occupied by compressor: 431.\\nprivate-output' };
      assert.fail('Unexpected diagnostic command: ' + command);
    });
    assert.deepEqual(calls, [
      ['/bin/ps', ['-ww', '-p', '19053', '-o', 'ppid=,state=,rss=,time=,comm=']],
      ['/bin/ps', ['-M', '-c', '-p', '19053']],
      ['/bin/ps', ['-ax', '-o', 'pid=,ppid=,pgid=,state=,flags=']],
      ['/usr/bin/memory_pressure', ['-Q']],
      ['/usr/bin/vm_stat', []],
    ]);
    console.log(JSON.stringify(result));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, helper], { encoding: 'utf8', timeout: 5_000 });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('private');
  expect(JSON.parse(result.stdout)).toEqual({ executable: 'Google Chrome for Testing',
    process: { state: 'S', rssKiB: 2048, cpuMs: 120 }, snapshotState: 'matched', childCount: 2, singleChild: null, threadCount: 3, memoryFreePercent: 73,
    vm: { pageSize: 16384, pageouts: 12, swapins: 20, swapouts: 17, compressedPages: 431 } });
});

it('distinguishes a fork still running the browser image from a child that called exec', () => {
  const program = `
    import assert from 'node:assert/strict';
    import process from 'node:process';
    const { inspectBrowserHold } = await import(process.argv[1]);
    const executable = '/private/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
    const inspect = stdout => inspectBrowserHold(executable, 15358, 15282, async (command, args) => {
      if (args.includes('-ax')) return { exitCode: 0, stdout };
      if (args.includes('-ww')) return { exitCode: 0, stdout: '15282 S 31184 0:00.06 ' + executable };
      return { exitCode: null };
    });
    const parent = '15358 15282 989 S 4004\\n';
    const held = await inspect(parent + ' 15367 15358 989 S+ 00000004\\n15400 15367 989 R 4004\\n');
    assert.equal(held.childCount, 1);
    assert.deepEqual(held.singleChild, { pid: 15367, pgid: 989, state: 'S', exec: false });
    const started = await inspect(parent + '15367 15358 15367 Ss 04004004\\n');
    assert.deepEqual(started.singleChild, { pid: 15367, pgid: 15367, state: 'S', exec: true });
    assert.equal((await inspect(parent)).childCount, 0);
    assert.equal((await inspect('15367 15358 989 S 4')).childCount, null);
    assert.equal((await inspect('15358 15282 989 S 4\\n15367 15358 989 S 4')).singleChild.exec, null);
    assert.equal((await inspect(parent + '15367 15358 989 S private')).singleChild.exec, null);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, helper], { encoding: 'utf8', timeout: 5_000 });
  expect(result.status, result.stderr).toBe(0);
});

it('keeps native Darwin process states and records unavailable or missing states as null', () => {
  const program = `
    const { inspectBrowserHold } = await import(process.argv[1]);
    const executable = '/private/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
    const states = [];
    for (const state of ['Hs', '?', '', 'S+', 'R', 'U', 'I', 'T', 'Z']) {
      const result = await inspectBrowserHold(executable, 15358, 15282, async (command, args) => {
        if (args.includes('-ww')) return { exitCode: 0, stdout: ' 15282 ' + state + '    31184   0:00.06 ' + executable + '\\n' };
        if (args.includes('-ax')) return { exitCode: 0, stdout:
          ' 15358 15282   989 S    4004\\n 15367 15358   989 ' + state + '    00000004\\n' };
        return { exitCode: null };
      });
      states.push({ browser: result.process?.state, child: result.singleChild?.state, exec: result.singleChild?.exec });
    }
    console.log(JSON.stringify(states));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, helper], { encoding: 'utf8', timeout: 5_000 });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(['H', null, null, 'S', 'R', 'U', 'I', 'T', 'Z'].map(state =>
    ({ browser: state, child: state, exec: false })));
});

it('does not inspect a stale PID and distinguishes unavailable thread and memory data', () => {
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
    const partial = await inspectBrowserHold(executable, 10, 20, async (command, args) => args.includes('-p') && !args.includes('-M') ?
      { exitCode: 0, stdout: '20 U 32 1:02:03.04 ' + executable } : { exitCode: null, stderr: 'private-output' });
    console.log(JSON.stringify({ stale, partial }));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, helper], { encoding: 'utf8', timeout: 5_000 });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('private');
  expect(JSON.parse(result.stdout)).toEqual({ stale: { executable: 'Google Chrome', process: null, snapshotState: 'identity-unconfirmed' },
    partial: { executable: 'Google Chrome', process: { state: 'U', rssKiB: 32, cpuMs: 3723040 }, snapshotState: 'matched', childCount: null,
      singleChild: null, threadCount: null, memoryFreePercent: null, vm: null } });
});

it('treats header-only and unexpected thread listings as unavailable', () => {
  const program = `
    import assert from 'node:assert/strict';
    import process from 'node:process';
    const { inspectBrowserHold } = await import(process.argv[1]);
    const executable = '/private/Google Chrome.app/Contents/MacOS/Google Chrome';
    const header = 'USER PID TT %CPU STAT PRI STIME UTIME COMMAND';
    for (const stdout of [header, header + '\\nprivate-user 11 ?? 0.0 S', '10 S']) {
      const result = await inspectBrowserHold(executable, 10, 20, async (command, args) => {
        if (args.includes('-M')) return { exitCode: 0, stdout };
        if (args.includes('-p')) return { exitCode: 0, stdout: '20 S 32 0:00.01 ' + executable };
        return { exitCode: null };
      });
      assert.equal(result.threadCount, null);
    }
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, helper], { encoding: 'utf8', timeout: 5_000 });
  expect(result.status, result.stderr).toBe(0);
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
