/**
 * Shared plumbing for integration tests: isolated homes, in-process daemons,
 * raw HTTP/WS clients and cross-platform command lines.
 */

import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TestRunner } from 'vitest';
import WebSocket from 'ws';
import { Daemon } from '../../src/daemon/server.js';
import type { DaemonOptions } from '../../src/daemon/server.js';
import { NULL_LOGGER, SESSION_IDENTITY_ENV_NAMES } from '../../src/core/types.js';

export const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);

export const distDaemonEntry = path.join(repoRoot, 'dist', 'daemon', 'index.js');

/** A client outside any session, connected to the test daemon. */
export function outsideSessionEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !SESSION_IDENTITY_ENV_NAMES.has(name.toUpperCase())) env[name] = value;
  }
  env['SHELLPUPPET_HOME'] = home;
  return env;
}

/** A disposable, isolated `~/.shellpuppet` substitute. */
export function makeTempHome(prefix = 'shellpuppet-test-', config: Record<string, unknown> = {}): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  // Silence the viewer launcher for every test home.
  //
  // Tests that drive the CLI spawn the REAL daemon entry point, and that entry
  // point supplies the product default of `dashboard`, so without this the
  // suite opens a browser window on the desktop of whoever is running it.
  //
  // Written as config rather than injected, because config.json is the real
  // mechanism a user has for turning this off, so the suite exercises the
  // documented escape hatch instead of a test-only back door.
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ ...config, viewer: { launchMode: 'no-window' } }, null, 2),
  );
  return home;
}

export function removeTempHome(home: string): void {
  try {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows can transiently hold logs open, and leaked temp dirs are tolerable.
  }
}

export interface TestDaemon {
  daemon: Daemon;
  home: string;
  port: number;
  token: string;
  stop: () => Promise<void>;
}

const inProcessHttpPorts = new Set<number>();

/** Start an in-process daemon on an isolated home. */
export async function startTestDaemon(
  overrides: Partial<DaemonOptions> = {},
): Promise<TestDaemon> {
  const home = overrides.home ?? makeTempHome();
  const daemon = new Daemon({
    home,
    logger: NULL_LOGGER,
    ...overrides,
  });
  const { port, token } = await daemon.start();
  // A blocking ConPTY call can delay both ends' idle timers on this thread.
  // Let the fetch pool expire its idle sockets, with no competing server timer.
  daemon['server'].keepAliveTimeout = 0;
  inProcessHttpPorts.add(port);
  daemon['server'].once('close', () => inProcessHttpPorts.delete(port));
  return {
    daemon,
    home,
    port,
    token,
    stop: async () => {
      try {
        // One small batch can finish promptly. More than four live sessions
        // would need sequential DELETE batches on Windows, each with its own
        // bounded taskkill run. For those, shutdown kills all trees in one run.
        try {
          const response = await fetch(`http://127.0.0.1:${String(port)}/sessions`, {
            headers: { authorization: `Bearer ${token}` },
          });
          const body = (await response.json()) as { sessions?: { id: string }[] };
          const ids = (body.sessions ?? []).map((session) => session.id);
          if (ids.length <= 4) {
            await Promise.all(ids.map((id) =>
              fetch(`http://127.0.0.1:${String(port)}/sessions/${id}`, {
                method: 'DELETE', headers: { authorization: `Bearer ${token}` },
              }).then((deleted) => deleted.arrayBuffer()),
            ));
          }
        } catch {
          // An unreachable daemon still needs its bounded shutdown path.
        }
        await daemon.stop();
      } finally {
        removeTempHome(home);
      }
    },
  };
}

/** Fixtures that seed the mailbox synchronously bypass HTTP send admission. */
export async function readyMailbox(td: TestDaemon) {
  await td.daemon['messageIds']!.recover();
  return td.daemon['mailbox'];
}

/** Obtain real starter credentials from a private daemon running in another process. */
export async function claimFixtureParent(port: number, token: string): Promise<Record<string, string>> {
  const result = await api(port, token, '/messages/claims', { body: { name: 'fixture-' + randomUUID().slice(0, 12) } });
  if (result.status !== 201) throw new Error('Could not claim the private fixture parent.');
  return { 'x-shellpuppet-claim': String(result.body.claimId), 'x-shellpuppet-claim-secret': String(result.body.secret) };
}

export interface ApiOptions {
  method?: string;
  body?: unknown;
  token?: string | null;
  headers?: Record<string, string>;
}

export interface ApiResult {
  status: number;
  body: Record<string, unknown>;
}

/** Authenticated JSON call against a test daemon. */
export async function api(
  port: number,
  token: string | null,
  apiPath: string,
  options: ApiOptions = {},
): Promise<ApiResult> {
  const method = options.method ?? (options.body !== undefined ? 'POST' : 'GET');
  const response = await fetch(`http://127.0.0.1:${String(port)}${apiPath}`, {
    method,
    headers: {
      ...(inProcessHttpPorts.has(port) ? {} : { connection: 'close' }),
      ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const body = (await response.json()) as Record<string, unknown>;
  if (method === 'POST' && apiPath === '/sessions' && response.status !== 200) {
    // Keep expected refusals quiet and include only the response, never the start arguments.
    const report = () => console.error('POST /sessions', response.status, JSON.stringify(body));
    const test = TestRunner.getCurrentTest();
    if (test) test.context.onTestFailed(report);
    else report();
  }
  return { status: response.status, body };
}

/** Set up an explicit grid that a connected dashboard can take back on its next fit. */
export async function setUnheldGrid(daemon: TestDaemon, id: string, cols: number, rows: number): Promise<void> {
  for (const hold of [true, false]) {
    const response = await api(daemon.port, daemon.token, `/sessions/${id}/resize`, { body: { cols, rows, hold } });
    if (response.status !== 200) throw new Error(`Could not set the fixture grid: ${String(response.body.error)}`);
  }
}

/** Raw request with an arbitrary Host header: fetch refuses to forge one. */
export function rawRequestWithHost(
  port: number,
  host: string,
  requestPath = '/health',
): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: requestPath, headers: { host } },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0 });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * Do what a browser does with a viewer URL: load the page once, which redeems
 * the one-use grant, and keep the cookie the daemon set. The returned value is
 * a `Cookie:` header, which is the only thing that opens a viewer's socket
 * (design §4.1).
 */
export async function redeemViewerUrl(viewerUrl: string): Promise<string> {
  const response = await fetch(viewerUrl);
  await response.text();
  const setCookie = response.headers.get('set-cookie');
  if (setCookie === null) {
    throw new Error(`viewer URL yielded no credential: ${String(response.status)}`);
  }
  return setCookie.split(';')[0] ?? '';
}

export interface WsClient {
  ws: WebSocket;
  /** Accumulated PTY output (binary frames). */
  received: () => string;
  /** JSON control messages received as text frames. */
  controls: () => Record<string, unknown>[];
  sawBinary: () => boolean;
  waitForData: (needle: string, timeoutMs?: number) => Promise<void>;
  waitForControl: (
    predicate: (c: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  close: () => void;
}

/**
 * Connect a WS client, splitting the wire protocol as the viewer does:
 * BINARY frames are PTY bytes, TEXT frames are JSON control messages.
 */
export function connectWs(
  port: number,
  sessionId: string,
  token: string,
  headers: Record<string, string> = {},
  options: { drive?: boolean } = {},
): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${String(port)}/sessions/${sessionId}/stream?token=${token}${options.drive === false ? '&drive=0' : ''}`,
      { headers },
    );
    let buffer = '';
    let sawBinary = false;
    const controls: Record<string, unknown>[] = [];
    ws.on('message', (data: Buffer | string, isBinary: boolean) => {
      const text = typeof data === 'string' ? data : data.toString('utf8');
      if (isBinary) {
        sawBinary = true;
        buffer += text;
        return;
      }
      try {
        controls.push(JSON.parse(text) as Record<string, unknown>);
      } catch {
        buffer += text; // unexpected non-JSON text frame: surface it in data
      }
    });
    const poll = <T>(
      probe: () => T | undefined,
      what: string,
      timeoutMs: number,
    ): Promise<T> =>
      new Promise<T>((resolvePoll, rejectPoll) => {
        const startedAt = Date.now();
        const check = (): void => {
          const value = probe();
          if (value !== undefined) {
            resolvePoll(value);
            return;
          }
          if (Date.now() - startedAt > timeoutMs) {
            rejectPoll(new Error(`WS did not receive ${what} in time`));
            return;
          }
          setTimeout(check, 50);
        };
        check();
      });
    ws.on('open', () => {
      resolve({
        ws,
        received: () => buffer,
        controls: () => controls,
        sawBinary: () => sawBinary,
        waitForData: async (needle, timeoutMs = 15_000) => {
          await poll(
            () => (buffer.includes(needle) ? true : undefined),
            JSON.stringify(needle),
            timeoutMs,
          );
        },
        waitForControl: (predicate, timeoutMs = 15_000) =>
          poll(() => controls.find(predicate), 'a matching control message', timeoutMs),
        close: () => ws.close(),
      });
    });
    ws.on('error', reject);
  });
}

/** Connect the way a browser does: no token in the URL, the viewer cookie instead. */
export function connectWsWithCookie(
  port: number,
  sessionId: string,
  cookie: string,
): Promise<WsClient> {
  return connectWs(port, sessionId, '', { cookie });
}

/** Expect a WS connection attempt to be refused during the handshake. */
export function expectWsRejected(
  port: number,
  sessionId: string,
  token: string,
  headers: Record<string, string> = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${String(port)}/sessions/${sessionId}/stream?token=${token}`,
      { headers },
    );
    ws.on('open', () => {
      ws.close();
      reject(new Error('WS connection was accepted but should have been refused'));
    });
    ws.on('error', () => resolve());
  });
}

/** The HTTP status a WS upgrade attempt is refused with (101 if accepted). */
export function wsUpgradeStatus(
  port: number,
  sessionId: string,
  token: string | null,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const suffix = token !== null ? `?token=${token}` : '';
    const ws = new WebSocket(
      `ws://127.0.0.1:${String(port)}/sessions/${sessionId}/stream${suffix}`,
    );
    ws.on('open', () => {
      ws.close();
      resolve(101);
    });
    // With this listener registered, ws reports non-101 responses here
    // instead of as an opaque 'error'.
    ws.on('unexpected-response', (_request, response) => {
      response.resume();
      ws.terminate();
      resolve(response.statusCode ?? 0);
    });
    ws.on('error', reject);
  });
}

/** The platform's interactive shell, spawned WITHOUT the wrapper. */
export function interactiveShell(): { command: string; shell: false } {
  return process.platform === 'win32'
    ? { command: process.env['ComSpec'] ?? 'cmd.exe', shell: false }
    : { command: '/bin/sh', shell: false };
}

/** Poll until `predicate` holds or the timeout lapses. */
/** Whether a program has written to the file: it exists, empty, a moment before. */
export function hasContent(file: string): boolean {
  return (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 0;
}

export async function eventually(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 100,
  description = 'condition',
  observed?: () => unknown,
): Promise<void> {
  const startedAt = Date.now();
  let last: unknown;
  for (;;) {
    const matched = await predicate();
    last = observed ? await observed() : matched;
    if (matched) return;
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Timed out waiting for ${description} after ${String(timeoutMs)} ms; last observed: ${JSON.stringify(last)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
