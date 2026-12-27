/**
 * Windows console hosts that node-pty leaves behind.
 *
 * ConPTY creates the host while `spawn` runs, and that call returns only
 * after the host exists. The session stores the time immediately before and
 * after it. Nothing is listed then, and a start does not wait.
 *
 * The session releases its own input pipe on exit or after its tree kill.
 * The daemon then checks for remaining hosts in a batched CIM query. A
 * process timestamp can fall outside the JS spawn interval. The 16 ms guard
 * lets a nearby host withhold confirmation, including for a failed worker
 * start that is waiting to retry. Only the pipe determines which terminal
 * receives EOF. The daemon's queue has no PID termination callback.
 */

import { execFile } from 'node:child_process';

/** Windows only. Sessions queue a console host only when this is set. */
export const TRACK_WINDOWS_CONSOLE_HOST: boolean = process.platform === 'win32';

/** Sessions that end within this of each other share one process list. */
export const CONSOLE_HOST_COALESCE_MS = 300;

/**
 * How long one list may take. A CIM query of one parent's children takes
 * about ten seconds on this machine, cold or warm.
 */
export const CONSOLE_HOST_QUERY_TIMEOUT_MS = 45_000;
/** How long a failed start waits for an outstanding list to answer. */
const START_QUERY_WAIT_MS = 1_000;

export type SlowConsoleHostQuery = 'console host query timed out' | 'console host query still pending';

/** A Windows clock tick can be 15.625 ms; protect neighbouring live windows. */
export const CONSOLE_HOST_GUARD_MS = 16;
/** Limits synchronous matching even when a daemon has many sessions. */
export const CONSOLE_HOST_MAX_CANDIDATES = 1024;
export const CONSOLE_HOST_MAX_WINDOWS = 256;
export const CONSOLE_HOST_MAX_ATTEMPTS = 3;
export const CONSOLE_HOST_SWEEP_MS = 120_000;

/** A console host as one list returned it. Creation time is Unix milliseconds. */
export interface ConsoleHostProcess {
  pid: number;
  parentPid: number;
  name: string;
  creationTime: number;
}

/** Each spawn creates a fresh window object. Its reference identifies that registration. */
export interface SpawnWindow {
  t0: number;
  t1: number;
}

export interface KnownConsoleHostWindow {
  id: string;
  window: SpawnWindow;
}

/** What one ended session asks the shared list to do. */
export interface QueuedConsoleHost {
  id: string;
  window: SpawnWindow;
  log: (level: 'info' | 'warn', message: string, meta: Record<string, unknown>) => void;
  /** Only the ended terminal's own endpoints. No process identity is passed. */
  retryRelease?: () => void;
  /** Result for the waiting start, within the original three attempts. */
  onSettled?: (ended: boolean) => void;
  /** Observe the list itself, separately from any later work to end a host. */
  onQuery?: (query: Promise<unknown>) => void;
}

export interface ConsoleHostQueue {
  push(item: QueuedConsoleHost): void;
  readonly pendingCount: number;
  limitEndCommands(deadline: number): (earlier: number) => void;
  sweepOnStop(deadline: number): Promise<void>;
  /** Wait for prompt and in-flight work. Releases in backoff can outlive this wait. */
  whenSettled(): Promise<void>;
}

const CONSOLE_HOST_NAMES = new Set(['conhost.exe', 'openconsole.exe']);

function isConsoleHostName(name: string): boolean {
  return CONSOLE_HOST_NAMES.has(name.toLowerCase());
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'unknown failure';
}

/**
 * A list timed out when the child was killed or a signal was delivered.
 * The message text is not consulted: a failure that merely mentions a
 * timeout is still a failed list.
 */
function queryTimedOut(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('killed' in error && error.killed === true) return true;
  if ('signal' in error && typeof error.signal === 'string' && error.signal !== '') return true;
  if ('cause' in error && error.cause !== error) return queryTimedOut(error.cause);
  return false;
}

/** Why a list could not be used. A timeout is its own reason. */
export function queryFailureReason(error: unknown): string {
  if (queryTimedOut(error)) return 'console host query timed out';
  return `console host query failed: ${errorText(error)}`;
}

/** A slow query can end the caller's wait while cleanup continues with the same list. */
export function observeSlowConsoleHostQuery(query: Promise<unknown>, report: (reason: SlowConsoleHostQuery) => void): void {
  const timer = setTimeout(() => report('console host query still pending'), START_QUERY_WAIT_MS).unref();
  void query.then(() => clearTimeout(timer), (error: unknown) => {
    clearTimeout(timer);
    if (queryTimedOut(error)) report('console host query timed out');
  });
}

function matchingHosts(
  window: SpawnWindow,
  hosts: readonly ConsoleHostProcess[],
  parentPid: number,
  guard = 0,
): ConsoleHostProcess[] {
  return hosts.filter(
    (host) =>
      host.parentPid === parentPid &&
      isConsoleHostName(host.name) &&
      host.creationTime >= window.t0 - guard &&
      host.creationTime <= window.t1 + guard,
  );
}

function unmatchedReason(count: number): string {
  // "Found", not "created": a start that failed part-way created its host and
  // had it released already (node-pty does that itself), so what is true of
  // every case is that no host of this session was left to find.
  if (count === 0) return 'no console host was found in the session window';
  if (count === 1) return 'console host belongs to more than one session window';
  return `${String(count)} console hosts were created in the session window`;
}

/** One attributed host handed to a batch end. `error === null` means it was ended. */
export interface ConsoleHostEndResult {
  pid: number;
  error: unknown;
}

export interface ConsoleHostQueueOptions {
  parentPid: number;
  list: (parentPid: number, timeoutMs?: number) => Promise<readonly ConsoleHostProcess[]>;
  /** Check an owned pipe release. A surviving candidate withholds confirmation. */
  observeOnly?: boolean;
  /**
   * End one attributed host. May return a promise: the queue settles only
   * after it finishes. Not called when `endBatch` is set.
   */
  endProcess?: (pid: number, host?: ConsoleHostProcess) => void | Promise<void>;
  /**
   * End one command's group of attributed hosts and report each result.
   */
  endBatch?: (
    items: readonly { pid: number; host: ConsoleHostProcess }[],
    deadline?: number,
  ) => Promise<readonly ConsoleHostEndResult[]>;
  coalesceMs?: number;
  /** Includes live sessions and ended sessions awaiting a retry. */
  knownWindows?: () => readonly KnownConsoleHostWindow[];
  /** Forget the spawn window once the host is gone, ended or refused. */
  resolved?: (id: string, window: SpawnWindow) => void;
}

interface PendingRelease extends QueuedConsoleHost {
  attempts: number;
  warnedRefusal: boolean;
}

interface HostAssignment {
  candidates: ConsoleHostProcess[];
  match: ConsoleHostProcess | null;
}

/** Find a one-to-one assignment, optionally excluding one proposed pair. */
function matchWindows(
  windows: readonly HostAssignment[],
  excluded?: { assignment: HostAssignment; pid: number },
): Map<HostAssignment, number> {
  const owner = new Map<number, HostAssignment>();
  const visit = (assignment: HostAssignment, seen: Set<number>): boolean => {
    for (const host of assignment.candidates) {
      if (excluded?.assignment === assignment && excluded.pid === host.pid) continue;
      if (seen.has(host.pid)) continue;
      seen.add(host.pid);
      const previous = owner.get(host.pid);
      if (previous === undefined || visit(previous, seen)) {
        owner.set(host.pid, assignment);
        return true;
      }
    }
    return false;
  };
  for (const window of windows) {
    visit(window, new Set());
  }
  return new Map([...owner].map(([pid, assignment]) => [assignment, pid]));
}

/** Claim only pairs present in every largest one-to-one assignment. */
function assignUnambiguousHosts(assignments: HostAssignment[]): void {
  const candidates = assignments.filter((assignment) => assignment.candidates.length > 0);
  const matching = matchWindows(candidates);
  for (const assignment of candidates) {
    const pid = matching.get(assignment);
    if (pid === undefined || matchWindows(candidates, { assignment, pid }).size === matching.size) continue;
    assignment.match = assignment.candidates.find((host) => host.pid === pid) ?? null;
  }
}

/**
 * Queue ended sessions and list once for each batch. In observation mode
 * the queue is read-only. An explicitly supplied end callback otherwise runs
 * only for an unambiguous match and settles before the queue does.
 */
export function createConsoleHostQueue(options: ConsoleHostQueueOptions): ConsoleHostQueue {
  // The daemon closes a session-owned pipe. Its background check can
  // withhold confirmation when a host remains, including on a clock edge.
  const observeOnly = options.observeOnly === true;
  const unconfirmed = observeOnly ? 'console host release unconfirmed' : 'console host not ended';
  if (!observeOnly && options.endBatch === undefined && options.endProcess === undefined) {
    throw new Error('console host queue has no way to end a process');
  }
  const coalesceMs = options.coalesceMs ?? CONSOLE_HOST_COALESCE_MS;
  const pending: PendingRelease[] = [];
  const deferred: PendingRelease[] = [];
  const outstanding = new Set<PendingRelease>();
  const waiters: Array<() => void> = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let sweepTimer: ReturnType<typeof setTimeout> | null = null;
  let state: 'running' | 'stopping' | 'stopped' = 'running';
  // An outstanding lookup or command keeps its generation's deadline even
  // after a successor has started using the queue.
  let commandBudget: { deadline: number; changed?: () => void } = { deadline: Infinity };
  let activeStop: Promise<void> | undefined;
  const limitEndCommands = (deadline: number) => {
    const budget = commandBudget;
    const limit = (earlier: number): void => {
      if (earlier >= budget.deadline) return;
      budget.deadline = earlier;
      budget.changed?.();
    };
    limit(deadline);
    return limit;
  };
  const running = new Set<Promise<void>>();
  let retryDuringStop: ((item: PendingRelease) => void) | undefined;

  const idle = (): boolean => state !== 'stopping' && timer === null && running.size === 0 &&
    (pending.length === 0 || state === 'stopped');

  const notify = (): void => {
    if (!idle()) return;
    const ready = waiters.splice(0);
    for (const resolve of ready) resolve();
  };

  const schedule = (): void => {
    if (timer !== null || state !== 'running') return;
    timer = setTimeout(() => {
      timer = null;
      const batch = pending.splice(0);
      if (batch.length > 0) void run(batch);
      else notify();
    }, coalesceMs);
    timer.unref();
  };

  const clearTimers = (): void => {
    if (timer !== null) clearTimeout(timer);
    if (sweepTimer !== null) clearTimeout(sweepTimer);
    timer = null;
    sweepTimer = null;
  };

  const sweep = (): Promise<void> => {
    clearTimers();
    const batch = deferred.splice(0).concat(pending.splice(0));
    return batch.length ? run(batch) : Promise.resolve();
  };

  const scheduleSweep = (): void => {
    if (sweepTimer === null && state === 'running' && deferred.length > 0) {
      sweepTimer = setTimeout(() => { void sweep(); }, CONSOLE_HOST_SWEEP_MS).unref();
    }
  };

  const finish = (item: PendingRelease, ended: boolean): void => {
    outstanding.delete(item);
    options.resolved?.(item.id, item.window);
    item.onSettled?.(ended);
  };

  const retry = (item: PendingRelease, refusal?: Record<string, unknown>, remaining = false): void => {
    if (refusal && !item.warnedRefusal) {
      item.log('warn', unconfirmed, { id: item.id, ...refusal });
      item.warnedRefusal = true;
    }
    item.attempts++;
    if (item.attempts >= CONSOLE_HOST_MAX_ATTEMPTS || state !== 'running') {
      if (refusal && !remaining) {
        finish(item, false);
        return;
      }
      // Report the prompt result once. Keep a remaining host in the status
      // count, but drop all terminal references before the read-only sweeps.
      item.onSettled?.(false);
      delete item.onSettled;
      delete item.onQuery;
      delete item.retryRelease;
      deferred.push(item);
      retryDuringStop?.(item);
      scheduleSweep();
      return;
    }
    if (remaining) item.retryRelease?.();
    pending.push(item);
    schedule();
  };

  const noteEndFailure = (item: PendingRelease, pid: number, error: unknown): void => {
    if (failureCode(error) === 'ESRCH') {
      finish(item, true);
      return;
    }
    if (item.attempts < CONSOLE_HOST_MAX_ATTEMPTS) item.log('warn', 'console host not ended', {
      id: item.id,
      pid,
      reason: `console host could not be ended: ${errorText(error)}`,
    });
    retry(item);
  };

  const noteEnded = (item: PendingRelease, pid: number): void => {
    finish(item, true);
    item.log('info', 'console host ended', { id: item.id, pid });
  };

  const endGroup = async (
    items: readonly { item: PendingRelease; pid: number; match: ConsoleHostProcess }[],
    deadline?: number,
  ): Promise<void> => {
    if (items.length === 0) return;
    if (deadline !== undefined && Date.now() >= deadline) {
      const error = new Error('console host stop deadline reached');
      for (const { item, pid } of items) noteEndFailure(item, pid, error);
      return;
    }
    if (options.endBatch) {
      let results: readonly ConsoleHostEndResult[];
      try {
        const targets = items.map(({ pid, match }) => ({ pid, host: match }));
        results = await (deadline === undefined ? options.endBatch(targets) : options.endBatch(targets, deadline));
      } catch (error) {
        for (const { item, pid } of items) noteEndFailure(item, pid, error);
        return;
      }
      const byPid = new Map(results.map((result) => [result.pid, result]));
      for (const { item, pid } of items) {
        const result = byPid.get(pid);
        if (result === undefined) {
          noteEndFailure(item, pid, new Error('console host end did not report a result'));
          continue;
        }
        if (result.error === null) noteEnded(item, pid);
        else noteEndFailure(item, pid, result.error);
      }
      return;
    }
    const endProcess = options.endProcess;
    if (endProcess === undefined) return;
    // Together, so one slow host does not hold the others behind it. The
    // queue still settles only once every one of them has finished.
    await Promise.all(items.map(async ({ item, pid, match }) => {
      try {
        await endProcess(pid, match);
      } catch (error) {
        noteEndFailure(item, pid, error);
        return;
      }
      noteEnded(item, pid);
    }));
  };

  const nearWindow = (host: ConsoleHostProcess, known: KnownConsoleHostWindow): boolean =>
    host.creationTime >= known.window.t0 - CONSOLE_HOST_GUARD_MS &&
    host.creationTime <= known.window.t1 + CONSOLE_HOST_GUARD_MS;

  // Attribute the snapshot once, including releases still in flight at stop.
  // Their decisions are used only if their earlier attempt actually fails.
  const listBatch = (batch: readonly PendingRelease[], deadline?: number) => {
    const batchWindows = new Set(batch.map(item => item.window));
    const remaining = deadline === undefined ? CONSOLE_HOST_QUERY_TIMEOUT_MS : deadline - Date.now();
    const query = remaining > 0 ? options.list(options.parentPid, Math.min(CONSOLE_HOST_QUERY_TIMEOUT_MS, remaining))
      : Promise.reject<readonly ConsoleHostProcess[]>(new Error('console host stop deadline reached'));
    const decisions = query.then(hosts => {
      const others = (options.knownWindows?.() ?? []).filter(known => !batchWindows.has(known.window));
      const windows = [...batch, ...others];
      const refused = (reason: string) => new Map(batch.map(item => [item, { reason }] as const));
      if (windows.length > CONSOLE_HOST_MAX_WINDOWS) return refused('window cap exceeded');
      const assignments: HostAssignment[] = windows.map(known => {
        const candidates = matchingHosts(known.window, hosts, options.parentPid, observeOnly ? CONSOLE_HOST_GUARD_MS : 0);
        return { candidates, match: observeOnly && candidates.length === 1 ? candidates[0]! : null };
      });
      const candidateCount = assignments.reduce((count, assignment) => count + assignment.candidates.length, 0);
      if (candidateCount > CONSOLE_HOST_MAX_CANDIDATES) return refused('candidate cap exceeded');
      if (!observeOnly) assignUnambiguousHosts(assignments);
      const byItem = new Map<PendingRelease, ConsoleHostProcess | { reason: string; pid?: number } | null>();
      for (const [index, item] of batch.entries()) {
        const assignment = assignments[index]!;
        const match = assignment.match;
        if (match === null) {
          const count = assignment.candidates.length;
          byItem.set(item, count === 0 ? null : { reason: unmatchedReason(count) });
        } else if (others.some(known => nearWindow(match, known))) {
          byItem.set(item, { pid: match.pid, reason: 'host near another session window' });
        } else {
          byItem.set(item, match);
        }
      }
      return byItem;
    });
    return { query, decisions, batchWindows, deadline, commandBudget };
  };

  const run = (batch: readonly PendingRelease[], lookup = listBatch(batch), reuse = false): Promise<void> => {
    for (const item of batch) item.onQuery?.(lookup.query);
    const work = lookup.decisions.then(
      async decisions => {
        if (lookup.deadline !== undefined && Date.now() >= lookup.commandBudget.deadline) {
          for (const item of batch) retry(item);
          return;
        }
        const toEnd: { item: PendingRelease; pid: number; match: ConsoleHostProcess }[] = [];
        // A replacement may have registered while an earlier end was in flight.
        const neighbours = reuse ? (options.knownWindows?.() ?? []).filter(known => !lookup.batchWindows.has(known.window)) : [];
        for (const item of batch) {
          const decision = decisions.get(item);
          if (decision === undefined) throw new Error('console host release was not in the lookup');
          if (decision === null) {
            if (observeOnly) item.log('info', 'console host check complete', {
              id: item.id, reason: 'no console host was found near the session window',
            });
            else item.log('info', 'console host not ended', { id: item.id, reason: unmatchedReason(0) });
            finish(item, true);
          } else if ('reason' in decision) {
            retry(item, decision);
          } else if (neighbours.some(known => nearWindow(decision, known))) {
            retry(item, { pid: decision.pid, reason: 'host near another session window' });
          } else if (observeOnly) {
            retry(item, { pid: decision.pid, reason: 'a console host remains near the session spawn' }, true);
          } else {
            toEnd.push({ item, pid: decision.pid, match: decision });
          }
        }
        const groups = options.endBatch ? endCommandGroups(toEnd) : [toEnd];
        for (const group of groups) {
          const limit = lookup.commandBudget.deadline;
          await endGroup(group, limit === Infinity ? undefined : limit);
        }
      },
      (error: unknown) => {
        const reason = queryFailureReason(error);
        for (const item of batch) {
          if (item.attempts < CONSOLE_HOST_MAX_ATTEMPTS) item.log('warn', unconfirmed, { id: item.id, reason });
          retry(item);
        }
      },
    ).finally(() => {
      running.delete(work);
      notify();
    });
    running.add(work);
    return work;
  };

  const drainOnStop = async (): Promise<void> => {
    const budget = commandBudget;
    if (outstanding.size === 0) {
      commandBudget = { deadline: Infinity };
      return;
    }
    state = 'stopping';
    clearTimers();
    const beforeStop = [...running];
    const atStop = new Set(outstanding);
    const eligible = new Set(atStop);
    let lookup: ReturnType<typeof listBatch> | undefined;
    let expired = false;
    let bound: NodeJS.Timeout | undefined;
    const finalSweep = (): Promise<void> => {
      if (expired || Date.now() >= budget.deadline) return Promise.resolve();
      const ready: PendingRelease[] = [];
      for (const queue of [pending, deferred]) {
        for (const item of queue.splice(0)) {
          if (eligible.delete(item)) ready.push(item);
          else queue.push(item);
        }
      }
      if (!ready.length) return Promise.resolve();
      const reuse = lookup !== undefined;
      lookup ??= listBatch([...atStop].filter(item => outstanding.has(item)), budget.deadline);
      return run(ready, lookup, reuse);
    };
    try {
      if (Date.now() >= budget.deadline) return;
      // A failed end can become eligible while a sibling end is still busy.
      // Collect failures from this turn before applying the shared snapshot.
      const retries: Promise<void>[] = [];
      let scheduled = false;
      retryDuringStop = item => {
        if (scheduled || !eligible.has(item)) return;
        scheduled = true;
        retries.push(Promise.resolve().then(() => {
          scheduled = false;
          return finalSweep();
        }));
      };
      const done = Promise.all([finalSweep(), ...beforeStop]).then(() => Promise.all(retries));
      await Promise.race([done, new Promise<void>(resolve => {
        const arm = (): void => {
          clearTimeout(bound);
          const remaining = budget.deadline - Date.now();
          if (remaining <= 0) resolve();
          else bound = setTimeout(resolve, remaining);
        };
        budget.changed = arm;
        arm();
      })]);
    } finally {
      expired = true;
      retryDuringStop = undefined;
      delete budget.changed;
      clearTimeout(bound);
      commandBudget = { deadline: Infinity };
      state = 'stopped';
      if (pending.some(item => !atStop.has(item))) {
        // A successor queued a release while the outgoing snapshot ran.
        state = 'running';
        schedule();
        scheduleSweep();
      }
      notify();
    }
  };

  return {
    push(item: QueuedConsoleHost): void {
      // An embedded process may host a new daemon after stopping the old one.
      if (state === 'stopped') state = 'running';
      const release = { ...item, attempts: 0, warnedRefusal: false };
      outstanding.add(release);
      pending.push(release);
      schedule();
      scheduleSweep();
    },
    get pendingCount(): number { return outstanding.size; },
    limitEndCommands,
    sweepOnStop(deadline: number): Promise<void> {
      limitEndCommands(deadline);
      activeStop ??= drainOnStop().finally(() => { activeStop = undefined; });
      return activeStop;
    },
    whenSettled(): Promise<void> {
      if (idle()) return Promise.resolve();
      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
  };
}

function parseHostLines(stdout: string): ConsoleHostProcess[] {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return lines.map((line) => {
    const parts = line.split(' ');
    if (parts.length !== 4) {
      throw new Error('console host query failed: a process line was incomplete');
    }
    const pid = Number(parts[0]);
    const parentPid = Number(parts[1]);
    const name = parts[2] ?? '';
    const creationTime = Number(parts[3]);
    if (
      !Number.isInteger(pid) ||
      !Number.isInteger(parentPid) ||
      name === '' ||
      !Number.isInteger(creationTime)
    ) {
      throw new Error('console host query failed: a process line was incomplete');
    }
    return { pid, parentPid, name, creationTime };
  });
}

/** Run a console host query and retry a cancelled WMI call within the same child deadline. */
export function queryConsoleHostCim(script: string, timeoutMs = CONSOLE_HOST_QUERY_TIMEOUT_MS): Promise<string> {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'for ($attempt = 1; $attempt -le 2; $attempt++) {',
    '  try {',
    // Buffer the whole query so a cancelled enumeration cannot leak partial rows.
    '    $rows = @(& {',
    script,
    '    })',
    '    $rows',
    '    exit 0',
    '  } catch {',
    "    $errorId = ($_.FullyQualifiedErrorId -split ',', 2)[0]",
    "    if ($errorId -ne 'HRESULT 0x80041032' -and $_.Exception.HResult -ne 0x80041032) { throw }",
    '    if ($attempt -eq 2) {',
    "      [Console]::Error.WriteLine('Console host CIM query was cancelled twice (0x80041032).')",
    '      exit 1',
    '    }',
    '    Start-Sleep -Milliseconds 150',
    '  }',
    '}',
  ].join('\n');
  return new Promise((resolve, reject) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', command],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr = '') => {
        if (error) reject(new Error(stderr.trim() || errorText(error), { cause: error }));
        else resolve(stdout);
      },
    );
    child.unref();
  });
}

/** List console hosts whose parent is `parentPid`. No compiled code. */
export function listConsoleHosts(
  parentPid: number,
  timeoutMs = CONSOLE_HOST_QUERY_TIMEOUT_MS,
): Promise<ConsoleHostProcess[]> {
  if (!Number.isInteger(parentPid) || parentPid <= 0) {
    return Promise.reject(new Error('console host query failed: parent pid is not a process id'));
  }
  const script = [
    `Get-CimInstance Win32_Process -Filter "ParentProcessId=${String(parentPid)}" |`,
    "Where-Object { $_.Name -eq 'conhost.exe' -or $_.Name -eq 'OpenConsole.exe' } |",
    'ForEach-Object {',
    '  $unix = [DateTimeOffset]::new($_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds()',
    "  '{0} {1} {2} {3}' -f [int]$_.ProcessId, [int]$_.ParentProcessId, $_.Name, $unix",
    '}',
  ].join('\n');
  return queryConsoleHostCim(script, timeoutMs).then(parseHostLines);
}

/** How close a process start time must be to the listed creation time. */
const HOST_IDENTITY_MS = 50;

/** One end for a batch. PowerShell can take seconds to start; do not block on it. */
const HOST_END_TIMEOUT_MS = 20_000;
/** Includes room for the executable, switches, quoted script and terminating null. */
const HOSTS_PER_END_COMMAND = 30;

function* endCommandGroups<T>(targets: readonly T[]): Generator<T[]> {
  for (let offset = 0; offset < targets.length; offset += HOSTS_PER_END_COMMAND) {
    yield targets.slice(offset, offset + HOSTS_PER_END_COMMAND);
  }
}

function expectedCreationTime(pid: number, creationTime: number | undefined): number {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw Object.assign(new Error('console host pid is not a process id'), { code: 'ESRCH' });
  }
  // Name alone is not an identity. Callers have the time the list recorded.
  if (creationTime === undefined) {
    throw Object.assign(new Error('console host creation time is required'), { code: 'ESRCH' });
  }
  if (!Number.isInteger(creationTime)) {
    throw Object.assign(new Error('console host creation time is not a time'), { code: 'ESRCH' });
  }
  return creationTime;
}

/**
 * The check and the handle kill, once per host, in one process. `$PID` is
 * PowerShell's own process, so the target id has another name. Get-Process
 * holds no handle on Windows PowerShell 5.1: the handle is opened by reading
 * it, and Kill then uses that cached handle rather than opening another by
 * pid. A throw, or a handle that comes back empty, is the host gone (2), not
 * a retry. Stdout codes are
 * 0 ended, 2 gone, 3 not that host. A throw is 1, so one host's failure does
 * not skip the rest of the batch. The start time is always compared: there is
 * no sentinel that skips it.
 */
function endScript(targets: readonly { pid: number; expected: number }[]): string {
  const hosts = targets.map(({ pid, expected }) => [
    `$targetId = ${String(pid)}`,
    `$expected = ${String(expected)}`,
    'try {',
    '  $proc = Get-Process -Id $targetId -ErrorAction SilentlyContinue',
    '  if ($null -eq $proc) { Write-Output "$targetId 2" }',
    '  else {',
    '    $opened = $true',
    '    try {',
    '      $openedHandle = $proc.Handle',
    '      if ($null -eq $openedHandle -or $openedHandle -eq [IntPtr]::Zero) { $opened = $false }',
    '    } catch { $opened = $false }',
    '    if (-not $opened) { Write-Output "$targetId 2" }',
    '    else {',
    '      $image = $proc.ProcessName',
    '      $code = 0',
    "      if ($image -ne 'conhost' -and $image -ne 'OpenConsole') { $code = 3 }",
    '      else {',
    '        $start = [DateTimeOffset]::new($proc.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()',
    `        if ([Math]::Abs($start - $expected) -gt ${String(HOST_IDENTITY_MS)}) { $code = 3 }`,
    '      }',
    '      if ($code -eq 0) { $proc.Kill() }',
    '      Write-Output "$targetId $code"',
    '    }',
    '  }',
    '} catch {',
    "  $detail = ($_.Exception.Message -replace '\\s+', ' ').Trim()",
    '  Write-Output "$targetId 1 $detail"',
    '}',
  ].join('\n'));
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    "$ErrorActionPreference = 'Stop'",
    ...hosts,
    'exit 0',
  ].join('\n');
}

interface ReportedEnd {
  status: number;
  message: string;
}

function parseEndReport(stdout: string): Map<number, ReportedEnd> {
  const reported = new Map<number, ReportedEnd>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^(\d+) (\d+)(?: (.*))?$/.exec(line.trim());
    if (match === null) continue;
    const pid = Number(match[1]);
    const status = Number(match[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(status)) continue;
    reported.set(pid, { status, message: match[3] ?? '' });
  }
  return reported;
}

function gone(): Error {
  return Object.assign(new Error('console host is gone'), { code: 'ESRCH' });
}

function failureCode(error: unknown): unknown {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return error.code;
}

function resultsFromReport(
  runnable: readonly { pid: number }[],
  stdout: string,
  fallback: unknown,
): ConsoleHostEndResult[] {
  const reported = parseEndReport(stdout);
  const fallbackCode = failureCode(fallback);
  return runnable.map(({ pid }) => {
    const line = reported.get(pid);
    if (line === undefined) {
      if (fallbackCode === 'ESRCH') return { pid, error: gone() };
      if (fallback instanceof Error) return { pid, error: fallback };
      return { pid, error: new Error('console host end did not report a result') };
    }
    if (line.status === 0) return { pid, error: null };
    // 2: the pid is gone. 3: it is no longer the listed host. Either way the
    // host we meant has gone, and the process that has the pid is not ours.
    if (line.status === 2 || line.status === 3) return { pid, error: gone() };
    const message = line.message.trim();
    return { pid, error: new Error(message === '' ? 'console host could not be ended' : message) };
  });
}

function runEndScript(script: string, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        const text = typeof stdout === 'string' ? stdout : '';
        if (error) {
          // The script always exits 0. A host's own result is a stdout code,
          // so a non-zero status here is PowerShell failing, not "gone".
          const wrapped = error instanceof Error ? error : new Error(errorText(error), { cause: error });
          reject(Object.assign(wrapped, { stdout: text }));
          return;
        }
        resolve(text);
      },
    );
    child.unref();
  });
}

/**
 * End independently identified hosts in bounded PowerShell commands. The
 * caller establishes terminal ownership separately. The daemon uses
 * read-only checks. By the time this runs Windows may have given a listed pid to
 * another process. A bare `process.kill` would then reach that process,
 * including one on another console.
 */
export async function endConsoleHostProcesses(
  targets: readonly { pid: number; creationTime?: number }[],
  deadline?: number,
): Promise<readonly ConsoleHostEndResult[]> {
  const results: ConsoleHostEndResult[] = [];
  const runnable: { pid: number; expected: number }[] = [];
  for (const target of targets) {
    try {
      runnable.push({
        pid: target.pid,
        expected: expectedCreationTime(target.pid, target.creationTime),
      });
    } catch (error) {
      results.push({ pid: target.pid, error });
    }
  }
  for (const group of endCommandGroups(runnable)) {
    try {
      const script = endScript(group);
      const remaining = deadline === undefined ? HOST_END_TIMEOUT_MS : deadline - Date.now();
      if (remaining <= 0) throw new Error('console host stop deadline reached');
      const stdout = await runEndScript(script, Math.min(remaining, HOST_END_TIMEOUT_MS));
      results.push(...resultsFromReport(group, stdout, null));
    } catch (error) {
      const stdout = (error as { stdout?: unknown }).stdout;
      results.push(...resultsFromReport(group, typeof stdout === 'string' ? stdout : '', error));
    }
  }
  return results;
}

/**
 * End `pid` only when it is still the console host listed at `creationTime`.
 * The time is required: without it the call is refused and nothing is opened.
 * Reads that process's handle first, which opens and caches it, then checks
 * the name and the start time, and kills through the cached handle. A pid
 * reused after the open is not the one killed, and the open handle keeps
 * Windows from reusing the pid until it is closed. Rejects with `ESRCH` when
 * the pid is gone, the handle cannot be opened, or the process is no longer
 * that host, and the caller leaves that process running. The PowerShell is
 * asynchronous.
 */
export function endConsoleHostProcess(pid: number, creationTime?: number): Promise<void> {
  return endConsoleHostProcesses([{ pid, creationTime }]).then((ended) => {
    const result = ended.find((entry) => entry.pid === pid);
    if (result === undefined) throw gone();
    if (result.error === null) return;
    if (result.error instanceof Error) throw result.error;
    throw new Error(errorText(result.error));
  });
}

let daemonQueue: ConsoleHostQueue | null = null;
const knownConsoleHostWindows = new Map<SpawnWindow, string>();

/** Keep live and unresolved windows available while another batch lists. */
export function registerConsoleHostWindow(id: string, window: SpawnWindow, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') knownConsoleHostWindows.set(window, id);
}

/**
 * Resolves when the daemon's queue has finished the batches already pushed.
 * Nothing is listed at the call. Tests wait here instead of polling; the
 * daemon does not.
 */
export function whenConsoleHostBatchSettled(): Promise<void> {
  if (daemonQueue === null) return Promise.resolve();
  return daemonQueue.whenSettled();
}

export function pendingConsoleHostReleases(): number {
  return daemonQueue?.pendingCount ?? 0;
}

export function sweepConsoleHostsOnStop(deadline: number): Promise<void> {
  return daemonQueue?.sweepOnStop(deadline) ?? Promise.resolve();
}

function getDaemonQueue(): ConsoleHostQueue {
  daemonQueue ??= createConsoleHostQueue({
    parentPid: process.pid,
    list: listConsoleHosts,
    observeOnly: true,
    knownWindows: () => [...knownConsoleHostWindows].map(([window, id]) => ({ id, window })),
    resolved: (_id, window) => { knownConsoleHostWindows.delete(window); },
  });
  return daemonQueue;
}

/** Apply the stop budget to outstanding commands before session teardown. */
export function limitConsoleHostEndCommands(deadline: number): (earlier: number) => void {
  return getDaemonQueue().limitEndCommands(deadline);
}

/** Queue one ended session. The list runs later, off the caller's stack. */
export function queueConsoleHostEnd(item: QueuedConsoleHost): void {
  if (TRACK_WINDOWS_CONSOLE_HOST) getDaemonQueue().push(item);
}
