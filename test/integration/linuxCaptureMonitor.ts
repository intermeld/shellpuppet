import type { ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync, statfsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Linux CI only. The browser can be stuck while the Node worker runs normally.
// Read numeric kernel counters and fixed classifications, never log proc files,
// browser arguments, descriptor destinations or arbitrary filenames.
const SAMPLE_MS = 2_000;
const MAX_SAMPLES = 64;

function read(file: string): string | undefined {
  try { return readFileSync(file, 'utf8'); } catch { return undefined; }
}

function entries(dir: string): string[] | undefined {
  try { return readdirSync(dir); } catch { return undefined; }
}

function numberField(text: string | undefined, name: string): number | undefined {
  const match = new RegExp(`^${name}:?\\s+(\\d+)\\b`, 'm').exec(text ?? '');
  return match ? Number(match[1]) : undefined;
}

function processStat(proc: string, pid: number) {
  const stat = read(join(proc, String(pid), 'stat'));
  if (stat === undefined) return undefined;
  // comm is parenthesised and can itself contain spaces and parentheses.
  const end = stat.lastIndexOf(')');
  const comm = stat.slice(stat.indexOf('(') + 1, end);
  const fields = stat.slice(end + 2).trim().split(/\s+/);
  const state = fields[0];
  if (!state || !/^[RSDZTWtXIP]$/.test(state) || fields.length < 20) return undefined;
  return { pid, parent: Number(fields[1]), state, majorFaults: Number(fields[9]),
    cpuTicks: Number(fields[11]) + Number(fields[12]), startTicks: Number(fields[19]),
    chromium: /^(?:chrome|chromium|chromium-browse|chrome_crashpad|google-chrome|msedge|brave|vivaldi)$/.test(comm) };
}

function availableMiB(dir: string): number | undefined {
  try {
    const stat = statfsSync(dir);
    return Math.round(stat.bavail * stat.bsize / 2 ** 20);
  } catch { return undefined; }
}

function pressure(proc: string, resource: string) {
  const text = read(join(proc, 'pressure', resource));
  const total = (kind: string) => {
    const match = new RegExp(`^${kind} .*\\btotal=(\\d+)`, 'm').exec(text ?? '');
    return match ? Number(match[1]) : undefined;
  };
  return { someUs: total('some'), fullUs: total('full') };
}

function fontCache(dir: string, started: number) {
  const files = entries(dir);
  if (!files) return undefined;
  let newestMs: number | undefined;
  for (const file of files) {
    // Fontconfig caches are flat. Only their count and latest write time matter.
    if (!/\.cache-\d+$/.test(file)) continue;
    try {
      const ms = Math.round(statSync(join(dir, file)).mtimeMs - started);
      newestMs = newestMs === undefined ? ms : Math.max(newestMs, ms);
    } catch { /* A cache may be rewritten between listing and stat. */ }
  }
  return { files: files.filter(file => /\.cache-\d+$/.test(file)).length, newestMs };
}

function processFacts(proc: string, stat: NonNullable<ReturnType<typeof processStat>>, rootPid: number, profile: string,
  inspectDescriptors: boolean) {
  const dir = join(proc, String(stat.pid));
  const type = /(?:^|\0)--type=([^\0]+)/.exec(read(join(dir, 'cmdline')) ?? '')?.[1];
  const role = stat.pid === rootPid ? 'browser'
    : type === 'renderer' || type === 'gpu-process' || type === 'zygote' || type === 'utility' ? type : 'other';
  const sched = read(join(dir, 'schedstat'))?.trim().split(/\s+/);
  const io = read(join(dir, 'io'));
  const status = read(join(dir, 'status'));
  const wchan = read(join(dir, 'wchan'))?.trim();
  const wait = wchan === undefined || wchan === '0' ? undefined
    : /futex/.test(wchan) ? 'futex' : /io_schedule|wait_on_page|folio_wait|blk_/.test(wchan) ? 'disk'
      : /wait_for_child|do_wait/.test(wchan) ? 'child' : /epoll|poll|select/.test(wchan) ? 'poll' : 'other';
  // A descriptor may vanish while inspecting it or be inaccessible in a
  // sandboxed Chromium child. An inspected count distinguishes those cases.
  const fds = inspectDescriptors ? entries(join(dir, 'fd')) : undefined;
  let inspected = 0, fonts = 0, sharedMemory = 0, profileFiles = 0;
  for (const fd of fds?.slice(0, 128) ?? []) {
    try {
      const target = readlinkSync(join(dir, 'fd', fd));
      inspected++;
      if (/\/(?:fonts|fontconfig)\//.test(target)) fonts++;
      if (target.startsWith('/dev/shm/') || target.startsWith('/memfd:')) sharedMemory++;
      if (target.startsWith(profile + '/')) profileFiles++;
    } catch { /* No raw descriptor or error text belongs in logs. */ }
  }
  return { pid: stat.pid, role, state: stat.state, cpuTicks: stat.cpuTicks, majorFaults: stat.majorFaults,
    runQueueMs: sched?.[1] === undefined ? undefined : Math.round(Number(sched[1]) / 1e6),
    readBytes: numberField(io, 'read_bytes'), writeBytes: numberField(io, 'write_bytes'),
    seccomp: numberField(status, 'Seccomp'), noNewPrivs: numberField(status, 'NoNewPrivs'), wait,
    fds: fds?.length, inspected, fonts, sharedMemory, profileFiles };
}

interface LinuxPaths {
  proc: string;
  shm: string;
  fontCaches: string[];
  cgroup?: string;
}

/** Sample a capture's process tree and runner pressure without starting a process. */
export function linuxBrowserSample(pid: number, profile: string, started: number,
  paths: LinuxPaths, includeChildren = true) {
  const sampleStarted = Date.now();
  const root = processStat(paths.proc, pid);
  const tree = root ? [root] : [];
  const procEntries = includeChildren ? entries(paths.proc)?.filter(name => /^\d+$/.test(name)) : undefined;
  let otherBrowserProcesses: number | undefined;
  if (procEntries && root) {
    const all = procEntries.map(name => processStat(paths.proc, Number(name)))
      .filter((stat): stat is NonNullable<typeof stat> => stat !== undefined);
    const seen = new Set([pid]);
    for (const parent of tree) {
      for (const child of all.filter(stat => stat.parent === parent.pid && !seen.has(stat.pid))) {
        seen.add(child.pid);
        tree.push(child);
      }
    }
    otherBrowserProcesses = all.filter(stat => stat.chromium && !seen.has(stat.pid)).length;
  }
  const cpu = /^cpu\s+([^\n]+)/m.exec(read(join(paths.proc, 'stat')) ?? '')?.[1]?.trim().split(/\s+/).map(Number);
  const cpuStat = paths.cgroup ? read(join(paths.cgroup, 'cpu.stat')) : undefined;
  const memoryEvents = paths.cgroup ? read(join(paths.cgroup, 'memory.events')) : undefined;
  const profileEntries = entries(profile);
  const facts = {
    atMs: sampleStarted - started,
    cpuTotalTicks: cpu?.slice(0, 8).reduce((sum, ticks) => sum + ticks, 0),
    cpuIdleTicks: cpu?.[3], cpuWaitTicks: cpu?.[4], cpuStealTicks: cpu?.[7],
    cpuThrottledUs: numberField(cpuStat, 'throttled_usec'), oomKills: numberField(memoryEvents, 'oom_kill'),
    cpuPressure: pressure(paths.proc, 'cpu'), ioPressure: pressure(paths.proc, 'io'),
    memoryPressure: pressure(paths.proc, 'memory'),
    shmFreeMiB: availableMiB(paths.shm), profileFreeMiB: availableMiB(profile),
    fontCaches: includeChildren ? paths.fontCaches.map(dir => fontCache(dir, started)) : undefined,
    profileMarkers: ['Local State', 'Default', 'SingletonLock', 'DevToolsActivePort'].filter(marker =>
      profileEntries?.includes(marker)),
    processes: tree.slice(0, 16).map(stat => processFacts(paths.proc, stat, pid, profile, includeChildren)),
    processCount: tree.length, otherBrowserProcesses,
  };
  return { ...facts, sampleDurationMs: Date.now() - sampleStarted };
}

function linuxPaths(): LinuxPaths {
  const cgroup = /^0::(\/.*)$/m.exec(read('/proc/self/cgroup') ?? '')?.[1];
  return { proc: '/proc', shm: '/dev/shm',
    cgroup: cgroup ? join('/sys/fs/cgroup', cgroup) : undefined,
    fontCaches: ['/var/cache/fontconfig', join(process.env['XDG_CACHE_HOME'] || join(homedir(), '.cache'), 'fontconfig')] };
}

/** One bounded timeline per attempt, including a browser that is later replaced. */
export function monitorLinuxCaptures(paths = linuxPaths()) {
  const attempts: ReturnType<typeof linuxBrowserSample>[][] = [];
  const stops: (() => void)[] = [];
  return {
    observe(child: ChildProcess, profile: string) {
      const pid = child.pid;
      if (pid === undefined) return;
      const started = Date.now();
      const samples: ReturnType<typeof linuxBrowserSample>[] = [];
      attempts.push(samples);
      // Fast starts need only the baseline. Look at descendants when the
      // browser lasts long enough to need a second sample.
      const startTicks = processStat(paths.proc, pid)?.startTicks;
      samples.push(linuxBrowserSample(pid, profile, started, paths, false));
      if (startTicks === undefined) return;
      const timer = setInterval(() => {
        if (processStat(paths.proc, pid)?.startTicks !== startTicks) { clearInterval(timer); return; }
        if (samples.length === MAX_SAMPLES) samples.splice(1, 1);
        samples.push(linuxBrowserSample(pid, profile, started, paths));
      }, SAMPLE_MS);
      timer.unref();
      const stop = () => clearInterval(timer);
      stops.push(stop);
      child.once('exit', stop);
    },
    details: () => attempts,
    stop: () => { for (const stop of stops) stop(); },
  };
}
