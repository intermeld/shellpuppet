import { execFile, type ExecFileException } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureDaemon, waitForPendingDaemon, withDaemonStartLock } from '../../src/client/http.js';
import { daemonLogPath, daemonStatePath, readDaemonState, removeDaemonStateIf } from '../../src/daemon/paths.js';
import { readRestartHold, restartHoldPath, writeRestartHold } from '../../src/daemon/restartHold.js';
import type { Logger } from '../../src/core/types.js';
import { api, distDaemonEntry, makeTempHome, processAlive, removeTempHome, repoRoot } from './helpers.js';

const execFileAsync = promisify(execFile);
const cliEntry = path.join(repoRoot, 'dist', 'cli', 'index.js');
const markerEntry = path.join(repoRoot, 'test', 'integration', 'fixtures', 'daemon-entry-marker.mjs');
const failureWrapper = path.join(repoRoot, 'test', 'fixtures', 'daemon-start-failure.mjs');
const homes: string[] = [];
const started = new Map<string, number>();
const slowAcl = vi.hoisted(() => ({ enabled: false, delaySeconds: 6,
  padToMs: undefined as number | undefined, calls: 0, realMs: 0, totalMs: 0 }));

const spawnReports = vi.hoisted(() => [] as { pid?: number; command: string; args: readonly string[];
  code?: number | null; signal?: string | null; stderrPath: string }[]);
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  const fs = await import('node:fs');
  const path = await import('node:path');
  return { ...actual, execFileSync(command: string, args: string[], options: import('node:child_process').ExecFileSyncOptions) {
    if (slowAcl.enabled && options.env?.['SP_PRIVATE_HOME'] && args.at(-2) === '-EncodedCommand') {
      slowAcl.calls++;
      if (slowAcl.padToMs !== undefined) {
        const began = Date.now();
        try {
          const result = actual.execFileSync(command, args, options);
          if (slowAcl.calls === 1) {
            slowAcl.realMs = Date.now() - began;
            const remaining = slowAcl.padToMs - slowAcl.realMs;
            if (remaining > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, remaining);
            slowAcl.totalMs = Date.now() - began;
          }
          return result;
        } catch (error) {
          if (slowAcl.calls === 1) slowAcl.realMs = slowAcl.totalMs = Date.now() - began;
          throw error;
        }
      }
      const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le');
      args = [...args.slice(0, -1), Buffer.from(`Start-Sleep -Seconds ${String(slowAcl.delaySeconds)}\n` + script, 'utf16le').toString('base64')];
    }
    return actual.execFileSync(command, args, options);
  }, spawn: (command: string, args: readonly string[], options: import('node:child_process').SpawnOptions) => {
    const home = options.env?.['SHELLPUPPET_HOME'];
    if (home === undefined) return actual.spawn(command, args, options);
    // A file keeps detached children independent of the test's stdio handles.
    const stderrPath = path.join(home, `start-stderr-${String(spawnReports.length)}.log`);
    const fd = fs.openSync(stderrPath, 'w');
    let child: ReturnType<typeof actual.spawn>;
    try { child = actual.spawn(command, args, { ...options, stdio: ['ignore', 'ignore', fd] }); }
    finally { fs.closeSync(fd); }
    const report = { pid: child.pid, command, args, stderrPath } as (typeof spawnReports)[number];
    spawnReports.push(report);
    child.on('exit', (code, signal) => { report.code = code; report.signal = signal; });
    return child;
  } };
});

function readLog(file: string): string {
  try { return fs.readFileSync(file, 'utf8'); }
  catch { return 'not written'; }
}

function spawnDiagnostics(): unknown[] {
  return spawnReports.map((report) => ({ ...report, stderr: readLog(report.stderrPath) }));
}

function cli(home: string, ...args: string[]) {
  return runNode(home, [cliEntry, ...args]);
}

async function runNode(home: string, args: string[]) {
  const began = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, {
      env: { ...process.env, SHELLPUPPET_HOME: home }, timeout: 35_000,
    });
    const pid = readDaemonState(home)?.pid;
    if (pid !== undefined) started.set(home, pid);
    return { code: 0, stdout, stderr, elapsedMs: Date.now() - began };
  } catch (error) {
    const { code, killed, signal, stdout = '', stderr = '' } = error as ExecFileException;
    return { code, killed, signal, stdout, stderr, elapsedMs: Date.now() - began };
  }
}

function home(): string {
  const value = makeTempHome('shellpuppet-hold-');
  homes.push(value);
  return value;
}

function replacementHold(homePath: string, instanceId: string, oldPid: number, startedAt: string): void {
  fs.writeFileSync(restartHoldPath(homePath), JSON.stringify({ expiresAt: Date.now() + 30_000,
    pid: process.pid, replacing: { instanceId, startMode: 'direct', pid: oldPid, port: 1, startedAt } }));
}

async function startEndpointOccupied(homePath: string): Promise<boolean> {
  const endpoint = process.platform === 'win32' ?
    `\\\\.\\pipe\\shellpuppet-start-${createHash('sha256').update(path.resolve(homePath)).update('\0')
      .update(os.userInfo().username).digest('hex').slice(0, 32)}` :
    path.join(homePath, 'daemon-start.sock');
  return new Promise<boolean>((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') resolve(true);
      else reject(error);
    });
    probe.listen(endpoint, () => probe.close(() => resolve(false)));
  });
}

afterEach(async () => {
  for (const value of homes.splice(0)) {
    const state = readDaemonState(value);
    if (state !== null && state.pid === started.get(value)) {
      await api(state.port, state.token, '/daemon/shutdown', { body: { force: true } }).catch(() => undefined);
    }
    removeTempHome(value);
    started.delete(value);
  }
  spawnReports.splice(0);
});

describe('planned daemon restart hold', () => {
  it.runIf(process.platform === 'win32')('accepts a slow client permission check before starting the daemon', async () => {
    const value = home();
    slowAcl.enabled = true;
    slowAcl.padToMs = 12_000;
    slowAcl.calls = 0;
    slowAcl.realMs = slowAcl.totalMs = 0;
    try {
      const connection = await ensureDaemon({ home: value, daemonEntry: distDaemonEntry });
      started.set(value, connection.pid);
      expect(connection.pid).toBe(readDaemonState(value)?.pid);
      expect(spawnReports).toHaveLength(1);
      expect(readLog(daemonLogPath(value))).toContain('daemon home permission check finished');
      expect(slowAcl.totalMs).toBeGreaterThan(10_000);
      expect(slowAcl.totalMs).toBeLessThan(20_000);
    } catch (error) {
      const detail = `client ACL check: real=${String(slowAcl.realMs)} ms, total=${String(slowAcl.totalMs)} ms, calls=${String(slowAcl.calls)}`;
      throw new Error(`${error instanceof Error ? error.message : String(error)}; ${detail}`, { cause: error });
    } finally {
      slowAcl.enabled = false;
      slowAcl.padToMs = undefined;
    }
  }, 60_000);

  it.runIf(process.platform === 'win32')('names the known health-wait stage and elapsed time on timeout', async () => {
    const value = home();
    const entry = path.join(value, 'pending-permissions.mjs');
    fs.writeFileSync(entry, `
      setInterval(() => undefined, 1_000);
      await new Promise(() => undefined);`);
    const began = Date.now();
    const message = await ensureDaemon({ home: value, daemonEntry: entry, directStartTimeoutMs: 20_000 })
      .then(() => '', (error: Error) => error.message);
    expect(message).toMatch(/timed out after \d+ ms: waiting for the daemon to become healthy/);
    expect(message).not.toContain(value);
    expect(Date.now() - began).toBeLessThan(50_000);
    expect(spawnReports).toHaveLength(1);
    expect(readDaemonState(value)).toBeNull();
  }, 55_000);

  it('uses the health response identity when the record changes during discovery', async () => {
    const value = home();
    const oldId = 'old-instance';
    const newId = 'new-instance';
    const oldServer = http.createServer((request, response) => {
      if (request.url !== '/health') return;
      const address = newServer.address();
      if (address === null || typeof address === 'string') throw new Error('missing new port');
      fs.writeFileSync(daemonStatePath(value), JSON.stringify({ port: address.port, token: 'new-token',
        pid: process.pid + 1, version: 'new', startedAt: new Date().toISOString(), instanceId: newId }));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, version: 'old', pid: process.pid, instanceId: oldId }));
    });
    const newServer = http.createServer((request, response) => {
      if (request.url !== '/health') return;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, version: 'new', pid: process.pid + 1, instanceId: newId }));
    });
    try {
      await new Promise<void>((resolve) => oldServer.listen(0, '127.0.0.1', resolve));
      await new Promise<void>((resolve) => newServer.listen(0, '127.0.0.1', resolve));
      const address = oldServer.address();
      if (address === null || typeof address === 'string') throw new Error('missing old port');
      const startedAt = new Date().toISOString();
      fs.writeFileSync(daemonStatePath(value), JSON.stringify({ port: address.port, token: 'old-token',
        pid: process.pid, version: 'old', startedAt, instanceId: oldId }));
      replacementHold(value, oldId, process.pid, startedAt);
      const connection = await ensureDaemon({ home: value });
      expect(connection.instanceId).toBe(newId);
      expect(connection.version).toBe('new');
      expect(connection.port).toBe((newServer.address() as net.AddressInfo).port);
      expect(connection.pid).toBe(process.pid + 1);
      expect(connection.token).toBe('new-token');
    } finally {
      await new Promise<void>((resolve) => oldServer.close(() => resolve()));
      await new Promise<void>((resolve) => newServer.close(() => resolve()));
    }
  }, 30_000);

  it('accepts a replacement with a reused pid and start timestamp', async () => {
    const value = home();
    const server = http.createServer((request, response) => {
      if (request.url !== '/health') return;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, version: 'new', pid: process.pid, instanceId: 'new-instance' }));
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('missing port');
      fs.writeFileSync(daemonStatePath(value), JSON.stringify({ port: address.port, token: 'token',
        pid: process.pid, version: 'new', startedAt: 'same-time', instanceId: 'new-instance' }));
      replacementHold(value, 'old-instance', process.pid, 'same-time');
      const connection = await ensureDaemon({ home: value });
      expect(connection.instanceId).toBe('new-instance');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

  it('starts immediately when the process that wrote the hold has gone', async () => {
    const value = home();
    fs.writeFileSync(restartHoldPath(value), JSON.stringify({ expiresAt: Date.now() + 120_000,
      pid: 99_999_999, replacing: { instanceId: 'old-instance', startMode: 'direct',
        pid: process.pid, port: 1, startedAt: 'same-time' } }));
    const startedAt = Date.now();
    const connection = await ensureDaemon({ home: value, daemonEntry: distDaemonEntry });
    started.set(value, connection.pid);
    expect(Date.now() - startedAt).toBeLessThan(process.platform === 'win32' ? 40_000 : 10_000);
  }, 45_000);

  it('keeps one deadline when a restart hold is rewritten', async () => {
    const value = home();
    const write = (): void => replacementHold(value, 'old-instance', process.pid, 'same-time');
    write();
    const timer = setInterval(write, 250);
    try {
      const result = await Promise.race([
        waitForPendingDaemon({ home: value, startWaitTimeoutMs: 4_000 }).then(() => 'settled', () => 'settled'),
        new Promise<string>((resolve) => setTimeout(() => resolve('overran'), 8_000)),
      ]);
      expect(result).toBe('settled');
    } finally { clearInterval(timer); }
  }, 12_000);

  it('refuses restart when the daemon record is unreadable', async () => {
    const value = home();
    fs.writeFileSync(daemonStatePath(value), '{');
    const result = await cli(value, 'daemon', 'restart');
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('Wait about 15 seconds');
    expect(result.stderr).toContain('daemon restart');
    expect(result.stderr).toContain('daemon start');
    expect(result.stderr).toContain('usually');
    expect(result.stderr).toContain('check that no ShellPuppet daemon process is running');
    expect(result.stderr).not.toContain('daemon stop');
    expect(readDaemonState(value)).toBeNull();
  }, 20_000);

  it('refuses restart when the daemon record is missing', async () => {
    const value = home();
    const result = await cli(value, 'daemon', 'restart');
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('Wait about 15 seconds');
    expect(result.stderr).toContain('daemon restart');
    expect(result.stderr).toContain('daemon start');
    expect(result.stderr).toContain('usually');
    expect(result.stderr).toContain('check that no ShellPuppet daemon process is running');
    expect(result.stderr).not.toContain('daemon stop');
    expect(readDaemonState(value)).toBeNull();
  }, 20_000);
  it.each([true, false])('keeps a peer behind restart from the stop through the new healthy daemon (old id: %s)', async (oldHasId) => {
    const value = home();
    const marker = path.join(value, 'peer-started');
    const events: unknown[] = [];
    const record = (message: string, meta?: Record<string, unknown>): void => {
      events.push({ at: Date.now(), message, ...meta });
    };
    const logger: Logger = { debug: record, info: record, warn: record, error: record };
    let signalStopping: () => void = () => undefined;
    const stopping = new Promise<void>((resolve) => { signalStopping = resolve; });
    let finishStop: () => void = () => undefined;
    const stopCanFinish = new Promise<void>((resolve) => { finishStop = resolve; });
    const server = http.createServer((request, response) => {
      record('stand-in request', { path: request.url });
      if (request.url === '/health') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, version: '0.0.0-stand-in', pid: process.pid,
          ...(oldHasId ? { instanceId: 'old-instance' } : {}) }));
      } else if (request.url === '/daemon/shutdown') {
        signalStopping();
        void stopCanFinish.then(() => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.once('finish', () => {
            record('stand-in shutdown response finished');
            // The real daemon withdraws its own record when it stops. A
            // stand-in shares the worker pid, which remains alive afterwards.
            const own = readDaemonState(value);
            if (own?.pid === process.pid && own.token === 'stand-in-token') removeDaemonStateIf(value, own);
            server.close();
          });
          response.end('{}');
        });
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('missing stand-in port');
    fs.writeFileSync(daemonStatePath(value), JSON.stringify({ port: address.port, token: 'stand-in-token',
      pid: process.pid, version: '0.0.0-stand-in', startedAt: new Date().toISOString(),
      ...(oldHasId ? { instanceId: 'old-instance' } : {}) }));
    // Deliberately unusable: Node would parse its own executable as a script.
    // The direct restart must win, and the peer must never invoke this wrapper.
    fs.writeFileSync(path.join(value, 'config.json'), JSON.stringify({
      viewer: { launchMode: 'no-window' }, daemon: { startWith: [process.execPath] },
    }));
    const closed = new Promise<void>((resolve) => server.once('close', () => { record('stand-in closed'); resolve(); }));
    // Keep the real restart coordinator. A full Windows daemon can still be
    // starting normally when the CLI helper ends its child after 35 seconds.
    const preload = new URL('./fixtures/restart-with-stand-in.mjs', import.meta.url).href;
    const spawns = path.join(value, 'restart-spawns');
    const restart = runNode(value, ['--import', preload, cliEntry, 'daemon', 'restart', '--direct']);
    const reachedStop = await Promise.race([stopping.then(() => true), restart.then(() => false)]);
    if (!reachedStop) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      expect(reachedStop, JSON.stringify(await restart)).toBe(true);
      return;
    }
    const previous = process.env['SP_TEST_SPAWN_MARKER'];
    process.env['SP_TEST_SPAWN_MARKER'] = marker;
    try {
      const replaced = readRestartHold(value, logger)?.replacing;
      expect(replaced?.startMode).toBe('direct');
      expect(replaced?.instanceId).toBe(oldHasId ? 'old-instance' : undefined);
      expect(replaced?.pid).toBe(process.pid);
      expect(replaced?.port).toBe(address.port);
      const occupied = await startEndpointOccupied(value);
      const checkedOldHealth = new Promise<void>(resolve => {
        const check = (request: http.IncomingMessage) => {
          if (request.url !== '/health') return;
          server.off('request', check);
          resolve();
        };
        server.on('request', check);
      });
      const peerPromise = ensureDaemon({ home: value, daemonEntry: markerEntry, logger });
      expect(await Promise.race([checkedOldHealth.then(() => 'checked'), peerPromise.then(() => 'settled')])).toBe('checked');
      finishStop();
      await closed;
      const peer = await peerPromise;
      record('peer connected', { pid: peer.pid, port: peer.port });
      started.set(value, peer.pid);
      const result = await restart;
      expect(result.code).toBe(0);
      expect(occupied).toBe(true);
      expect(result.stdout).toContain(`restarted on port ${String(peer.port)},`);
      expect(readDaemonState(value)).toMatchObject({ pid: peer.pid, port: peer.port, instanceId: peer.instanceId });
      expect(readLog(spawns)).toBe(String(peer.pid) + '\n');
      expect(spawnReports).toHaveLength(0);
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(restartHoldPath(value))).toBe(false);
    } catch (error) {
      finishStop();
      console.error('Restart failure diagnostics', { error: String(error), restart: await restart,
        restartSpawns: readLog(spawns), peerSpawns: spawnDiagnostics(), events, daemonLog: readLog(daemonLogPath(value)) });
      throw error;
    } finally {
      finishStop();
      await restart;
      const state = readDaemonState(value);
      if (state !== null) started.set(value, state.pid);
      if (previous === undefined) delete process.env['SP_TEST_SPAWN_MARKER'];
      else process.env['SP_TEST_SPAWN_MARKER'] = previous;
    }
  }, 60_000);

  it('starts in the same call when a one-second hold expires', async () => {
    const value = home();
    writeRestartHold(value, 1);
    const connection = await ensureDaemon({ home: value, daemonEntry: distDaemonEntry });
    started.set(value, connection.pid);
    expect(connection.pid).toBe(readDaemonState(value)?.pid);
    expect(fs.existsSync(restartHoldPath(value))).toBe(false);
  }, 45_000);

  it('keeps the start poll inside the deadline after an eight-second hold', async () => {
    const value = home();
    writeRestartHold(value, 8);
    const began = Date.now();
    await expect(ensureDaemon({ home: value, daemonEntry: path.join(value, 'missing-daemon.mjs') }))
      .rejects.toThrow(process.platform === 'win32' ? /timed out after \d+ ms: waiting for the daemon to become healthy/ : 'did not settle within its health bound');
    expect(Date.now() - began).toBeLessThan(process.platform === 'win32' ? 65_000 : 12_000);
    expect(readDaemonState(value)).toBeNull();
  }, 70_000);

  it.runIf(process.platform === 'win32')('bounds slow failure-log permission checks after a hold', async () => {
    const value = home();
    writeRestartHold(value, 8);
    fs.writeFileSync(daemonLogPath(value), 'previous entry\n');
    slowAcl.enabled = true;
    slowAcl.delaySeconds = 21;
    try {
      const began = Date.now();
      await expect(ensureDaemon({ home: value, daemonEntry: path.join(value, 'missing.mjs') }))
        .rejects.toThrow(/timed out after \d+ ms: client permission check/);
      expect(Date.now() - began).toBeLessThan(35_000);
      expect(spawnReports).toHaveLength(0);
      expect(readLog(daemonLogPath(value))).toBe('previous entry\n');
      expect(await startEndpointOccupied(value)).toBe(false);
    } finally { slowAcl.enabled = false; slowAcl.delaySeconds = 6; }
  }, 40_000);

  it('reaps a timed-out direct replacement before releasing the restart lock to stop', async () => {
    const value = home();
    const entry = path.join(value, 'pending.mjs');
    const gate = path.join(value, 'resume');
    fs.writeFileSync(entry, `
      import fs from 'node:fs';
      import { setTimeout } from 'node:timers/promises';
      while (!fs.existsSync(${JSON.stringify(gate)})) await setTimeout(50);
      await import(${JSON.stringify(pathToFileURL(distDaemonEntry).href)});`);
    try {
      await withDaemonStartLock({ home: value }, async lock => {
        await expect(ensureDaemon({ home: value, direct: true, daemonEntry: entry, directStartTimeoutMs: 2_000 }, lock)).rejects.toThrow();
      });
      const pid = spawnReports[0]?.pid;
      expect(pid).toBeDefined();
      const stopped = await cli(value, 'daemon', 'stop', '--json');
      expect(stopped.code).toBe(0);
      expect(JSON.parse(stopped.stdout)).toMatchObject({ stopped: true });
      fs.writeFileSync(gate, '');
      expect(processAlive(pid!)).toBe(false);
      expect(readDaemonState(value)).toBeNull();
    } finally {
      const pid = spawnReports[0]?.pid;
      if (pid && processAlive(pid)) process.kill(pid, 'SIGKILL');
    }
  }, 30_000);

  it('keeps busy discovery inside the deadline when state appears late in a hold', async () => {
    const value = home();
    writeRestartHold(value, 8);
    const busy = http.createServer(() => undefined);
    await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', resolve));
    const address = busy.address();
    if (address === null || typeof address === 'string') throw new Error('missing busy port');
    const publish = setTimeout(() => fs.writeFileSync(daemonStatePath(value), JSON.stringify({
      port: address.port, token: 'busy-token', pid: process.pid, version: '0.0.0-busy',
      startedAt: new Date().toISOString(), instanceId: 'busy-instance',
    })), 7_200);
    try {
      const began = Date.now();
      const outcome = await ensureDaemon({ home: value, startWaitTimeoutMs: 20_000 }).then(
        () => ({ error: undefined }), (error: unknown) => ({ error }),
      );
      // Both paths share the deadline. A late timer can expire the hold before
      // the next discovery starts, leaving the outer start loop to report it.
      expect(Date.now() - began).toBeLessThan(25_000);
      expect(outcome.error).toBeInstanceOf(Error);
      expect(String(outcome.error)).toMatch(/running but did not answer in time|A pending daemon start did not settle within its health bound/);
      expect(readDaemonState(value)?.instanceId).toBe('busy-instance');
      expect(spawnReports).toHaveLength(0);
    } finally {
      clearTimeout(publish);
      busy.closeAllConnections();
      await new Promise<void>((resolve) => busy.close(() => resolve()));
    }
  }, 30_000);

  it('ends a live wrapper before a held call rejects at its deadline', async () => {
    const value = home();
    const marker = path.join(value, 'wrapper-pid');
    fs.writeFileSync(path.join(value, 'config.json'), JSON.stringify({
      daemon: { startWith: [process.execPath, failureWrapper, 'hang', marker] },
    }));
    writeRestartHold(value, 8, { instanceId: 'old-instance', pid: process.pid,
      port: 1, startMode: 'direct' });
    let pid: number | undefined;
    try {
      const began = Date.now();
      await expect(ensureDaemon({ home: value, wrappedStartTimeoutMs: 6_000 })).rejects.toThrow('daemon.startWith');
      const elapsed = Date.now() - began;
      expect(fs.existsSync(marker)).toBe(true);
      pid = Number(fs.readFileSync(marker, 'utf8'));
      const parentPid = Number(fs.readFileSync(`${marker}.parent`, 'utf8'));
      expect(processAlive(pid), `wrapper pid=${String(pid)}, test child=${String(parentPid === process.pid)}, ` +
        `parent pid=${String(parentPid)}, exit status=unknown, elapsed=${String(elapsed)} ms`).toBe(false);
      expect(elapsed).toBeLessThan(55_000);
      expect(await startEndpointOccupied(value)).toBe(false);
    } finally {
      if (pid !== undefined && processAlive(pid)) process.kill(pid, 'SIGKILL');
    }
  }, 60_000);

  it('starts in the same call when a hold is removed early', async () => {
    const value = home();
    writeRestartHold(value, 30);
    const pending = ensureDaemon({ home: value, daemonEntry: distDaemonEntry });
    setTimeout(() => fs.unlinkSync(restartHoldPath(value)), 350);
    const connection = await pending;
    started.set(value, connection.pid);
    expect(connection.pid).toBe(readDaemonState(value)?.pid);
  }, 45_000);

  it('lets a pending-start waiter finish when its hold expires', async () => {
    const value = home();
    writeRestartHold(value, 1);
    await expect(waitForPendingDaemon({ home: value })).resolves.toBeNull();
    expect(fs.existsSync(restartHoldPath(value))).toBe(false);
  }, 20_000);

  it('does not follow a linked hold record', ({ skip }) => {
    const value = home();
    const target = path.join(value, 'linked-target.json');
    fs.writeFileSync(target, JSON.stringify({ expiresAt: Date.now() + 30_000, pid: process.pid }));
    try { fs.symlinkSync(target, restartHoldPath(value), 'file'); }
    catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        skip('Creating symbolic links is unavailable on this platform');
        return;
      }
      throw error;
    }
    const warnings: string[] = [];
    const logger: Logger = { debug: () => undefined, info: () => undefined, warn: (message) => { warnings.push(message); }, error: () => undefined };
    expect(readRestartHold(value, logger)).toBeNull();
    expect(readRestartHold(value, logger)).toBeNull();
    expect(warnings).toHaveLength(1);
  });

  it('treats a directory hold record as malformed and warns once', () => {
    const value = home();
    fs.mkdirSync(restartHoldPath(value));
    const warnings: string[] = [];
    const logger: Logger = { debug: () => undefined, info: () => undefined, warn: (message) => { warnings.push(message); }, error: () => undefined };
    expect(readRestartHold(value, logger)).toBeNull();
    expect(readRestartHold(value, logger)).toBeNull();
    expect(warnings).toEqual(['ignoring invalid restart hold record']);
  });

  it('does not overwrite a hard-linked temporary pathname', () => {
    const value = home();
    const sentinel = path.join(value, 'sentinel');
    fs.writeFileSync(sentinel, 'unchanged');
    fs.linkSync(sentinel, path.join(value, `.restart-hold-${String(process.pid)}.tmp`));
    writeRestartHold(value, 5);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('unchanged');
  });

  it('removes old regular temporary records when writing a hold', () => {
    const value = home();
    const oldFile = path.join(value, '.restart-hold-old.tmp');
    const recentFile = path.join(value, '.restart-hold-recent.tmp');
    fs.writeFileSync(oldFile, 'old');
    fs.writeFileSync(recentFile, 'recent');
    const oldTime = new Date(Date.now() - 3_700_000);
    fs.utimesSync(oldFile, oldTime, oldTime);
    writeRestartHold(value, 5);
    expect(fs.existsSync(oldFile)).toBe(false);
    expect(fs.readFileSync(recentFile, 'utf8')).toBe('recent');
  });

  it('waits through a slow stop and a slow direct start', async () => {
    const value = home();
    let stopRequested: () => void = () => undefined;
    const stopping = new Promise<void>((resolve) => { stopRequested = resolve; });
    const oldServer = http.createServer((request, response) => {
      if (request.url === '/health') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, version: '0.0.0-old', pid: process.pid, instanceId: 'old-instance' }));
      } else if (request.url === '/daemon/shutdown') {
        stopRequested();
        response.writeHead(200);
        response.end('{}');
      }
    });
    await new Promise<void>((resolve) => oldServer.listen(0, '127.0.0.1', resolve));
    const oldAddress = oldServer.address();
    if (oldAddress === null || typeof oldAddress === 'string') throw new Error('missing old port');
    const startedAt = new Date().toISOString();
    fs.writeFileSync(daemonStatePath(value), JSON.stringify({ port: oldAddress.port, token: 'old-token',
      pid: process.pid, version: '0.0.0-old', startedAt, instanceId: 'old-instance' }));
    let replacement: http.Server | undefined;
    const info = vi.fn();
    try {
      const coordinator = withDaemonStartLock({ home: value }, async () => {
        writeRestartHold(value, 30, { instanceId: 'old-instance', pid: process.pid,
          port: oldAddress.port, startMode: 'direct' });
        const shutdown = fetch(`http://127.0.0.1:${String(oldAddress.port)}/daemon/shutdown`, { method: 'POST' });
        await stopping;
        await new Promise((resolve) => setTimeout(resolve, 5_500));
        await new Promise<void>((resolve) => oldServer.close(() => resolve()));
        await shutdown;
        await new Promise((resolve) => setTimeout(resolve, 5_500));
        // An older daemon can close its listener before withdrawing its record.
        // The waiting client leaves that record for the restart coordinator.
        const outgoingId = readDaemonState(value)?.instanceId;
        replacement = http.createServer((request, response) => {
          if (request.url === '/health') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ ok: true, version: '0.0.0-new', pid: process.pid + 1, instanceId: 'new-instance' }));
          }
        });
        await new Promise<void>((resolve) => replacement?.listen(0, '127.0.0.1', resolve));
        const address = replacement.address();
        if (address === null || typeof address === 'string') throw new Error('missing replacement port');
        fs.writeFileSync(daemonStatePath(value), JSON.stringify({ port: address.port, token: 'new-token',
          pid: process.pid + 1, version: '0.0.0-new', startedAt: new Date().toISOString(), instanceId: 'new-instance' }));
        return { port: address.port, outgoingId };
      });
      const peer = stopping.then(() => ensureDaemon({ home: value, daemonEntry: markerEntry,
        logger: { debug: () => undefined, info, warn: () => undefined, error: () => undefined } }));
      const [handoff, connection] = await Promise.all([coordinator, peer]);
      expect(connection.port).toBe(handoff.port);
      expect(connection.pid).toBe(process.pid + 1);
      expect(handoff.outgoingId).toBe('old-instance');
      expect(info).not.toHaveBeenCalledWith('clearing stale daemon.json', expect.anything());
    } finally {
      await new Promise<void>((resolve) => oldServer.close(() => resolve()));
      if (replacement !== undefined) await new Promise<void>((resolve) => replacement?.close(() => resolve()));
    }
  }, 30_000);

  it('prevents auto-start during a hold, then starts when it expires', async () => {
    const value = home();
    const probe = path.join(repoRoot, 'test/integration/fixtures/list-during-hold.mjs');
    const timing = path.join(value, 'peer-timing.json');
    const began = Date.now();
    try {
      const { stdout } = await execFileAsync(process.execPath, ['--import', pathToFileURL(probe).href, cliEntry, 'list'],
        { env: { ...process.env, SHELLPUPPET_HOME: value }, timeout: 45_000 });
      expect(stdout).toContain('no sessions');
      const { published, expiresAt, firstCheck, decision } = JSON.parse(fs.readFileSync(timing, 'utf8')) as {
        published: number; expiresAt: number; firstCheck: number | null; decision: number | null;
      };
      expect(firstCheck, 'list did not read the hold').not.toBeNull();
      expect(firstCheck, 'list must first read the hold before expiry').toBeLessThan(expiresAt);
      expect(decision, 'list did not spawn the daemon').not.toBeNull();
      expect(decision).toBeGreaterThanOrEqual(expiresAt);
      expect(decision).toBeGreaterThanOrEqual(published + 4_000);
      expect(Date.now() - began).toBeLessThan(45_000);
      expect(fs.existsSync(restartHoldPath(value))).toBe(false);
    } catch (error) {
      console.error('Restart hold timing (ms)', { began, probe: readLog(timing) });
      throw error;
    } finally {
      const state = readDaemonState(value);
      if (state) started.set(value, state.pid);
    }
    const connection = await ensureDaemon({ home: value, daemonEntry: distDaemonEntry });
    started.set(value, connection.pid);
    expect(connection.pid).toBeGreaterThan(0);
  }, 80_000);

  it('explicit start ends the hold and a waiting peer connects', async () => {
    const value = home();
    expect((await cli(value, 'daemon', 'stop', '--hold', '30')).code).toBe(0);
    const marker = path.join(value, 'peer-started');
    const previous = process.env['SP_TEST_SPAWN_MARKER'];
    process.env['SP_TEST_SPAWN_MARKER'] = marker;
    try {
      const peer = ensureDaemon({ home: value, daemonEntry: markerEntry }).then(
        (connection) => ({ connection }), (error: unknown) => ({ error }),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      const start = await cli(value, 'daemon', 'start');
      expect(start.code).toBe(0);
      expect(start.stdout).toContain('started on port');
      expect(fs.existsSync(restartHoldPath(value))).toBe(false);
      const result = await peer;
      if ('error' in result) throw result.error;
      const connection = result.connection;
      started.set(value, connection.pid);
      expect(connection.pid).toBe(readDaemonState(value)?.pid);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env['SP_TEST_SPAWN_MARKER'];
      else process.env['SP_TEST_SPAWN_MARKER'] = previous;
    }
  }, 45_000);

  it('ignores malformed and over-long records with one warning', async ({ signal }) => {
    const value = home();
    const daemonEntry = path.join(repoRoot, 'test', 'integration', 'fixtures', 'hold-daemon.mjs');
    const began = Date.now();
    const events: string[] = [];
    const record = (stage: string) => { events.push(`${String(Date.now() - began)} ms ${stage}`); };
    const warnings: string[] = [];
    const logger: Logger = { debug: () => undefined, info: record, warn: (message) => { warnings.push(message); }, error: record };
    // A Vitest timeout can run teardown while ensureDaemon is still pending.
    signal.addEventListener('abort', () => console.error('Invalid hold diagnostics', {
      events, warnings, spawns: spawnDiagnostics(), publishedPid: readDaemonState(value)?.pid,
    }), { once: true });
    // Exercise two cold starts in the same home, keeping the warning history.
    for (const kind of ['malformed', 'over-long']) {
      const raw = kind === 'malformed' ? '{' : JSON.stringify({ expiresAt: Date.now() + 700_000, pid: process.pid });
      fs.writeFileSync(restartHoldPath(value), raw);
      record(kind + ' start');
      const connection = await ensureDaemon({ home: value, logger, daemonEntry });
      started.set(value, connection.pid);
      record(kind + ' healthy');
      const count = kind === 'malformed' ? 1 : 2;
      expect(spawnReports).toHaveLength(count);
      expect(connection.pid).toBe(spawnReports.at(-1)?.pid);
      expect(warnings.filter((warning) => warning.includes('restart hold record'))).toHaveLength(count);
      expect(readRestartHold(value, logger)).toBeNull();
      expect(warnings.filter((warning) => warning.includes('restart hold record'))).toHaveLength(count);
      record(kind + ' shutdown');
      const stopped = await api(connection.port, connection.token, '/daemon/shutdown', { body: { force: true } });
      expect(stopped.status).toBe(200);
      expect(readDaemonState(value)).toBeNull();
      record(kind + ' stopped');
    }
  }, 45_000);

  it('rejects invalid durations', async () => {
    const value = home();
    for (const duration of ['0', '601', 'x']) {
      const result = await cli(value, 'daemon', 'stop', '--hold', duration);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('1 to 600');
    }
  }, 45_000);

  it('reports the default hold in text and JSON', async () => {
    const value = home();
    expect((await cli(value, 'daemon', 'stop', '--force', '--hold')).code).toBe(0);
    expect((await cli(value, 'daemon', 'status')).stdout).toContain('restart hold ends in');
    const status = await cli(value, 'daemon', 'status', '--json');
    const body = JSON.parse(status.stdout) as { running: boolean; holdRemainingSeconds: number };
    expect(body.running).toBe(false);
    expect(body.holdRemainingSeconds).toBeGreaterThan(110);
    expect(body.holdRemainingSeconds).toBeLessThanOrEqual(120);
  }, 45_000);

  it('makes a pending-start waiter honour the hold', async () => {
    const value = home();
    expect((await cli(value, 'daemon', 'stop', '--hold', '30')).code).toBe(0);
    await expect(waitForPendingDaemon({ home: value, startWaitTimeoutMs: 4_000 })).rejects.toThrow('stopped for a restart');
    expect(readDaemonState(value)).toBeNull();
  }, 20_000);
});
