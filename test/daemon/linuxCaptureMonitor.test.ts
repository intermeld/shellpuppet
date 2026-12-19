import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { linuxBrowserSample, monitorLinuxCaptures } from '../integration/linuxCaptureMonitor.js';

it('reports kernel pressure, browser descendants and cache activity using only safe facts', () => {
  const root = mkdtempSync(join(tmpdir(), 'capture-proc-'));
  const proc = join(root, 'proc');
  const profile = join(root, 'private-profile');
  const fonts = join(root, 'private-fonts');
  const cgroup = join(root, 'cgroup');
  const write = (file: string, text: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const process = (pid: number, parent: number, role: string, comm = 'private) browser name', start = '100') => {
    const fields = Array<string>(20).fill('0');
    fields[0] = 'S';
    fields[1] = String(parent);
    fields[9] = '3';
    fields[11] = '20';
    fields[12] = '5';
    fields[19] = start;
    const dir = join(proc, String(pid));
    write(join(dir, 'stat'), `${pid} (${comm}) ${fields.join(' ')}`);
    write(join(dir, 'cmdline'), `/private/executable\0--type=${role}\0--user-data-dir=/private/profile`);
    write(join(dir, 'schedstat'), '1000000 9000000 5');
    write(join(dir, 'io'), 'read_bytes: 1024\nwrite_bytes: 2048\n');
    write(join(dir, 'status'), 'Seccomp:\t2\nNoNewPrivs:\t1\n');
    write(join(dir, 'wchan'), 'futex_wait_queue');
  };
  try {
    process(100, 1, 'private-browser');
    process(101, 100, 'zygote');
    process(102, 101, 'renderer');
    process(103, 1, 'private-unrelated', 'chrome');
    write(join(proc, 'stat'), 'cpu 1 2 3 4 5 6 7 8\n');
    write(join(proc, 'pressure', 'io'), 'some avg10=0.00 avg60=0.00 avg300=0.00 total=120\nfull avg10=0.00 total=50\n');
    write(join(cgroup, 'cpu.stat'), 'throttled_usec 450\n');
    write(join(cgroup, 'memory.events'), 'oom_kill 3\n');
    write(join(fonts, 'private-font.cache-8'), '');
    write(join(profile, 'DevToolsActivePort'), 'private-endpoint');
    const result = linuxBrowserSample(100, profile, Date.now(),
      { proc, shm: root, fontCaches: [fonts, join(root, 'missing')], cgroup });
    expect(result).toMatchObject({
      cpuIdleTicks: 4, cpuWaitTicks: 5, cpuStealTicks: 8, cpuThrottledUs: 450, oomKills: 3,
      ioPressure: { someUs: 120, fullUs: 50 }, processCount: 3, otherBrowserProcesses: 1,
      profileMarkers: ['DevToolsActivePort'],
      fontCaches: [{ files: 1 }, undefined],
      processes: [
        { pid: 100, role: 'browser', cpuTicks: 25, majorFaults: 3, runQueueMs: 9,
          readBytes: 1024, writeBytes: 2048, seccomp: 2, noNewPrivs: 1, wait: 'futex' },
        { pid: 101, role: 'zygote' },
        { pid: 102, role: 'renderer' },
      ],
    });
    expect(result.fontCaches?.[0]?.newestMs).toBeTypeOf('number');
    expect(JSON.stringify(result)).not.toContain('private');
    expect(linuxBrowserSample(100, profile, Date.now(), { proc, shm: root, fontCaches: [] }, false).processCount).toBe(1);
    expect(linuxBrowserSample(500, profile, Date.now(), { proc, shm: root, fontCaches: [] }).processCount).toBe(0);
    vi.useFakeTimers();
    const monitor = monitorLinuxCaptures({ proc, shm: root, fontCaches: [fonts], cgroup });
    try {
      const first = Object.assign(new EventEmitter(), { pid: 100 }) as ChildProcess;
      monitor.observe(first, profile);
      vi.advanceTimersByTime(2_000);
      first.emit('exit', 0, null);
      const second = Object.assign(new EventEmitter(), { pid: 101 }) as ChildProcess;
      monitor.observe(second, profile);
      vi.advanceTimersByTime(2_000);
      process(101, 100, 'zygote', 'chrome', '200');
      vi.advanceTimersByTime(2_000);
      expect(monitor.details().map(samples => samples.map(sample => sample.processCount))).toEqual([[1, 3], [1, 2]]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { monitor.stop(); vi.useRealTimers(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
