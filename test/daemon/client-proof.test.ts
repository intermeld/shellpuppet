import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { WebSocketServer } from 'ws';
import { clientProof } from '../../src/daemon/clientProof.js';
import { readDaemonState } from '../../src/daemon/paths.js';
import { DaemonNotAnsweringError, discoverDaemon, request, type DaemonConnection } from '../../src/client/http.js';
import { openProvedSocket } from '../../src/client/proof.js';
import { MailboxFeed } from '../../src/mcp/mailboxFeed.js';
import { startTestDaemon } from '../integration/helpers.js';

const token = 'example-private-token';
const instanceId = 'f6165523-697a-47cc-b836-ab22670251ca';
const servers: http.Server[] = [];
const folders: string[] = [];
const workers: Worker[] = [];

async function listen(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port.');
  return { server, port: address.port };
}

function connection(port: number, proof = true): DaemonConnection {
  return { port, pid: process.pid, token, version: '0.5.23', instanceId,
    ...(proof ? { clientProof: 1 } : {}), warnings: [] };
}

function record(port: number, proof = true): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-client-proof-'));
  folders.push(home);
  fs.writeFileSync(path.join(home, 'daemon.json'), JSON.stringify({ ...connection(port, proof), startedAt: new Date().toISOString() }));
  return home;
}

afterEach(async () => {
  await Promise.all(workers.splice(0).map(worker => worker.terminate()));
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

describe('client listener proof', () => {
  it('keeps a slow proof separate from a wrong proof', async () => {
    const { port } = await listen((req, res) => {
      const nonce = new URL(req.url ?? '/', 'http://localhost').searchParams.get('nonce') ?? '';
      setTimeout(() => {
        res.setHeader('content-length', 64);
        res.end(clientProof(token, nonce, port, instanceId).toString('hex'));
      }, 3_000);
    });
    const socket = await openProvedSocket(connection(port));
    socket.destroy();
  }, 15_000);

  it('reports a closed proof connection as not answering', async () => {
    const { port } = await listen((req) => req.socket.destroy());
    await expect(openProvedSocket(connection(port))).rejects.toBeInstanceOf(DaemonNotAnsweringError);
  }, 15_000);

  it('preserves the refused connection code before a request is sent', async () => {
    const { server, port } = await listen((_req, res) => res.end());
    await new Promise<void>(resolve => server.close(() => resolve()));
    servers.splice(servers.indexOf(server), 1);
    await expect(openProvedSocket(connection(port))).rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } });
  });

  it('treats an unavailable health response as a daemon that is not answering', async () => {
    const { port } = await listen((_req, res) => { res.writeHead(503); res.end(); });
    await expect(discoverDaemon({ home: record(port) })).rejects.toThrow('did not answer in time');
  }, 20_000);

  it('treats a cut-short health response as a daemon that is not answering', async () => {
    const { port } = await listen((_req, res) => {
      res.writeHead(200, { 'content-length': 100 });
      res.end('{}');
    });
    await expect(discoverDaemon({ home: record(port) })).rejects.toThrow('did not answer in time');
  }, 20_000);

  it('ends a pending proof and closes its socket on cancellation', async () => {
    let closed = false;
    const { port } = await listen((req) => { req.socket.once('close', () => { closed = true; }); });
    const controller = new AbortController();
    const pending = request(connection(port), 'GET', '/sessions', undefined,
      { signal: controller.signal, autoStart: false });
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect.poll(() => closed, { timeout: 2_000 }).toBe(true);
  });

  it.each(['ordinary', 'start', 'supervised', 'submit'] as const)(
    'recovers a %s request after its original daemon has gone', async (kind) => {
      const { server, port } = await listen((_req, res) => res.end());
      await new Promise<void>(resolve => server.close(() => resolve()));
      servers.splice(servers.indexOf(server), 1);
      const home = record(port);
      const replacement = await startTestDaemon({ home });
      try {
        const held = { ...connection(port), pid: 99999999 };
        const isStart = kind === 'start' || kind === 'supervised';
        const response = await request(held, isStart ? 'POST' : 'GET', '/sessions', isStart ? {} : undefined, {
          home,
          ...(kind === 'supervised' ? { expectedInstanceId: readDaemonState(home)?.instanceId } : {}),
          ...(kind === 'submit' ? { submitMode: 'auto' as const } : {}),
        });
        expect(response.status).toBe(isStart ? 400 : 200);
        expect(held.port).toBe(replacement.port);
      } finally { await replacement.stop(); }
    }, 30_000,
  );

  it.each(['ordinary', 'start', 'supervised', 'submit'] as const)(
    'recovers a %s request when the old listener stops before proof', async (kind) => {
      const replacement = await startTestDaemon();
      try {
        const { server, port } = await listen(req => {
          req.socket.destroy();
          server.close();
        });
        servers.splice(servers.indexOf(server), 1);
        const held = connection(port);
        const isStart = kind === 'start' || kind === 'supervised';
        const response = await request(held, isStart ? 'POST' : 'GET', '/sessions', isStart ? {} : undefined, {
          home: replacement.home,
          ...(kind === 'supervised' ? { expectedInstanceId: readDaemonState(replacement.home)?.instanceId } : {}),
          ...(kind === 'submit' ? { submitMode: 'auto' as const } : {}),
        });
        expect(response.status).toBe(isStart ? 400 : 200);
        expect(held.port).toBe(replacement.port);
      } finally { await replacement.stop(); }
    }, 30_000,
  );

  it.each([
    ['ordinary', 3_000], ['start', 3_000], ['supervised', 3_000], ['submit', 3_000],
    ['ordinary', 8_000], ['start', 8_000], ['supervised', 8_000], ['submit', 8_000],
  ] as const)('completes a %s request after the daemon event loop pauses for %i ms', async (kind, delay) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const http = require('node:http');
      const { createHmac } = require('node:crypto');
      let paused = false;
      const server = http.createServer((req, res) => {
        if (req.url.startsWith('/client-proof?')) {
          if (!paused) {
            paused = true;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.delay);
          }
          const nonce = new URL(req.url, 'http://localhost').searchParams.get('nonce');
          const proof = createHmac('sha256', workerData.token)
            .update('shellpuppet-client-proof-v1\\0').update(nonce).update('\\0')
            .update(String(server.address().port)).update('\\0').update(workerData.instanceId)
            .digest('hex');
          res.setHeader('content-length', 64);
          res.end(proof);
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: req.headers.authorization === 'Bearer ' + workerData.token }));
      });
      server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
    `, { eval: true, workerData: { delay, token, instanceId } });
    workers.push(worker);
    const [port] = await once(worker, 'message') as [number];
    const isStart = kind === 'start' || kind === 'supervised';
    const response = await request(connection(port), isStart ? 'POST' : 'GET', '/sessions', isStart ? {} : undefined, {
      autoStart: false,
      ...(kind === 'supervised' ? { expectedInstanceId: instanceId } : {}),
      ...(kind === 'submit' ? { submitMode: 'auto' as const } : {}),
    });
    expect(response).toMatchObject({ status: 200, body: { ok: true } });
  }, 25_000);

  it('publishes the proof capability and answers a fresh challenge on a private daemon', async () => {
    const td = await startTestDaemon();
    try {
      td.daemon['server'].keepAliveTimeout = 5000;
      const state = readDaemonState(td.home);
      expect(state?.clientProof).toBe(1);
      const conn = await discoverDaemon({ home: td.home });
      expect(conn?.clientProof).toBe(1);
      expect((await request(conn!, 'GET', '/sessions')).status).toBe(200);
      const earlierClient = await fetch(`http://127.0.0.1:${String(td.port)}/sessions`, {
        headers: { authorization: `Bearer ${td.token}` },
      });
      expect(earlierClient.status).toBe(200);
      await earlierClient.arrayBuffer();
    } finally { await td.stop(); }
  }, 30_000);

  it('keeps the credential from a listener with copied public health', async () => {
    let credentials = 0;
    const { port } = await listen((req, res) => {
      if (req.headers.authorization) credentials++;
      if (req.url?.startsWith('/health')) res.end(JSON.stringify({ ok: true, pid: process.pid, instanceId, version: '0.5.23' }));
      else res.end('0'.repeat(64));
    });
    await expect(discoverDaemon({ home: record(port) })).rejects.toThrow("Another program is using the ShellPuppet daemon's port");
    await expect(request(connection(port), 'GET', '/sessions')).rejects.toThrow("Another program is using the ShellPuppet daemon's port");
    expect(credentials).toBe(0);
  });

  it('rejects an earlier proof response', async () => {
    let credentials = 0;
    const old = clientProof(token, '0'.repeat(64), 1234, instanceId).toString('hex');
    const { port } = await listen((req, res) => {
      if (req.headers.authorization) credentials++;
      res.setHeader('content-length', 64);
      res.end(old);
    });
    await expect(request(connection(port), 'GET', '/sessions')).rejects.toThrow("Another program is using the ShellPuppet daemon's port");
    expect(credentials).toBe(0);
  });

  it('rejects proof relayed from a daemon on a different port', async () => {
    let credentials = 0;
    const real = await listen((req, res) => {
      if (req.headers.authorization) credentials++;
      const nonce = new URL(req.url ?? '/', 'http://localhost').searchParams.get('nonce') ?? '';
      const proof = clientProof(token, nonce, (real.server.address() as { port: number }).port, instanceId).toString('hex');
      if (req.url?.startsWith('/health')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, pid: process.pid, instanceId, version: '0.5.23', proof }));
      } else { res.setHeader('content-length', 64); res.end(proof); }
    });
    const relay = await listen((req, res) => {
      if (req.headers.authorization) credentials++;
      void fetch(`http://127.0.0.1:${String(real.port)}${req.url ?? '/'}`).then(async upstream => {
        res.setHeader('content-type', upstream.headers.get('content-type') ?? 'text/plain');
        if (!req.url?.startsWith('/health')) res.setHeader('content-length', 64);
        res.end(await upstream.text());
      }).catch(() => { res.writeHead(502); res.end(); });
    });
    await expect(request(connection(relay.port), 'GET', '/sessions')).rejects.toThrow("Another program is using the ShellPuppet daemon's port");
    await expect(discoverDaemon({ home: record(relay.port) })).rejects.toThrow("Another program is using the ShellPuppet daemon's port");
    expect(credentials).toBe(0);
  });

  it('ignores an old version claim when the private record requires proof', async () => {
    const { port } = await listen((req, res) => {
      if (req.url?.startsWith('/health')) res.end(JSON.stringify({ ok: true, pid: process.pid, instanceId, version: '0.5.23' }));
      else res.end('0'.repeat(64));
    });
    await expect(discoverDaemon({ home: record(port) })).rejects.toThrow("Another program is using the ShellPuppet daemon's port");
  });

  it('clears a failed proof through the existing gone-process rule', async () => {
    const stoppedPid = 99999999;
    const { port } = await listen((req, res) => {
      if (req.url?.startsWith('/health')) res.end(JSON.stringify({ ok: true, pid: stoppedPid, instanceId, version: '0.5.23' }));
      else res.end('0'.repeat(64));
    });
    const home = record(port);
    const statePath = path.join(home, 'daemon.json');
    fs.writeFileSync(statePath, JSON.stringify({ ...connection(port), pid: stoppedPid, startedAt: new Date().toISOString() }));
    await expect(discoverDaemon({ home })).resolves.toBeNull();
    expect(fs.existsSync(statePath)).toBe(false);
  }, 30_000);

  it('uses the same socket for proof and the following request', async () => {
    let proofSocket: unknown;
    let sameSocket = false;
    const { port } = await listen((req, res) => {
      if (req.url?.startsWith('/client-proof?')) {
        proofSocket = req.socket;
        const nonce = new URL(req.url, 'http://localhost').searchParams.get('nonce') ?? '';
        res.setHeader('content-length', 64);
        res.end(clientProof(token, nonce, (req.socket.address() as { port: number }).port, instanceId).toString('hex'));
      } else {
        sameSocket = proofSocket === req.socket;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
      }
    });
    const result = await request(connection(port), 'GET', '/sessions');
    expect(result.status).toBe(200);
    expect(sameSocket).toBe(true);
  });

  it('does not move a credential to another socket after the proved socket closes', async () => {
    let credentials = 0;
    const { port } = await listen((req, res) => {
      if (req.headers.authorization) credentials++;
      if (req.url?.startsWith('/client-proof?')) {
        const nonce = new URL(req.url, 'http://localhost').searchParams.get('nonce') ?? '';
        res.setHeader('content-length', 64);
        res.setHeader('connection', 'close');
        res.end(clientProof(token, nonce, (req.socket.address() as { port: number }).port, instanceId).toString('hex'));
      } else { res.setHeader('content-type', 'application/json'); res.end('{}'); }
    });
    await expect(request(connection(port), 'GET', '/sessions', undefined, { autoStart: false })).rejects.toThrow();
    expect(credentials).toBe(0);
  });

  it('supports a running 0.5.23 daemon through its private legacy record', async () => {
    let received = false;
    const { port } = await listen((req, res) => {
      if (req.url === '/health') res.end(JSON.stringify({ ok: true, pid: process.pid, instanceId, version: '0.5.23' }));
      else { received = req.headers.authorization === `Bearer ${token}`; res.setHeader('content-type', 'application/json'); res.end('{}'); }
    });
    const found = await discoverDaemon({ home: record(port, false) });
    expect(found).not.toBeNull();
    expect((await request(found!, 'GET', '/sessions')).status).toBe(200);
    expect(received).toBe(true);
  });

  it('accepts an older client bearer request on a proof-capable listener', async () => {
    let received = false;
    const { port } = await listen((req, res) => {
      received = req.headers.authorization === `Bearer ${token}`;
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    });
    expect((await request(connection(port, false), 'GET', '/sessions')).status).toBe(200);
    expect(received).toBe(true);
  });

  it('proves the mailbox event socket before its token-bearing upgrade', async () => {
    const wss = new WebSocketServer({ noServer: true });
    let proofSocket: unknown;
    let sameSocket = false;
    const { server, port } = await listen((req, res) => {
      if (!req.url?.startsWith('/client-proof?')) { res.writeHead(404); res.end(); return; }
      proofSocket = req.socket;
      const nonce = new URL(req.url, 'http://localhost').searchParams.get('nonce') ?? '';
      res.setHeader('content-length', 64);
      res.end(clientProof(token, nonce, (req.socket.address() as { port: number }).port, instanceId).toString('hex'));
    });
    server.on('upgrade', (req, socket, head) => {
      sameSocket = socket === proofSocket && new URL(req.url ?? '/', 'http://localhost').searchParams.get('token') === token;
      wss.handleUpgrade(req, socket, head, ws => ws.send(JSON.stringify({ type: 'mailbox-ready', ticket: 'ready' })));
    });
    const feed = new MailboxFeed(async () => {});
    try {
      const opened = await feed.open(connection(port), false);
      expect(opened.ticket).toBe('ready');
      expect(sameSocket).toBe(true);
    } finally { feed.close(); wss.close(); }
  });

  it('keeps the mailbox token from a listener without proof', async () => {
    let upgraded = false;
    const { server, port } = await listen((_req, res) => { res.setHeader('content-length', 64); res.end('0'.repeat(64)); });
    server.on('upgrade', () => { upgraded = true; });
    const feed = new MailboxFeed(async () => {});
    await expect(feed.open(connection(port), false)).rejects.toThrow("Another program is using the ShellPuppet daemon's port");
    expect(upgraded).toBe(false);
    feed.close();
  });
});
