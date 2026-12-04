import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { request } from '../../src/client/http.js';
import { makeTempHome, removeTempHome } from './helpers.js';

async function endpoint() {
  const instanceId = randomUUID(), token = randomUUID();
  const posts: string[] = [];
  let dropReply = false;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') { res.end(JSON.stringify({ ok: true, version: '0.5.5', pid: process.pid, instanceId })); return; }
    if (req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + token) { res.writeHead(403).end('{}'); return; }
    req.resume();
    req.on('end', () => {
      posts.push(req.url!);
      if (dropReply) { res.destroy(); return; }
      res.end(JSON.stringify({ id: 's' + String(posts.length) }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    connection: { port: (server.address() as AddressInfo).port, instanceId, token, pid: process.pid, version: '0.5.5', warnings: [] },
    posts,
    loseReply: () => { dropReply = true; },
    close: async () => { if (server.listening) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); },
  };
}

it('rediscovers a refused plain start once and keeps an accepted request or a selected instance pinned', async () => {
  const home = makeTempHome('plain-start-discovery-');
  const old = await endpoint(), next = await endpoint();
  const stale = { ...old.connection };
  const body = { command: 'generated-command' };
  try {
    for (const key of ['SHELLPUPPET_SESSION', 'SHELLPUPPET_SESSION_TOKEN', 'SHELLPUPPET_DAEMON_INSTANCE', 'SHELLPUPPET_CLAIM']) {
      vi.stubEnv(key, undefined);
    }
    writeFileSync(join(home, 'daemon.json'), JSON.stringify(next.connection));
    await old.close();
    const response = await request(stale, 'POST', '/sessions', body, { home });
    expect(response.status).toBe(200);
    expect(stale).toMatchObject({ port: next.connection.port, instanceId: next.connection.instanceId, token: next.connection.token });
    expect(next.posts).toEqual(['/sessions']);
    await expect(request(old.connection, 'POST', '/sessions', body, { home, expectedInstanceId: old.connection.instanceId })).rejects.toThrow();
    expect(next.posts).toHaveLength(1);
    next.loseReply();
    await expect(request(stale, 'POST', '/sessions', body, { home })).rejects.toThrow();
    expect(next.posts).toEqual(['/sessions', '/sessions']);
  } finally {
    vi.unstubAllEnvs();
    await old.close();
    await next.close();
    removeTempHome(home);
  }
});
