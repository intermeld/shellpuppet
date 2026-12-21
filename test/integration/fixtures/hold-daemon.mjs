// Hold tests need a distinct process, discovery and a working health endpoint.
// Full daemon startup includes independent home and configuration checks.
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { daemonStatePath, removeDaemonStateIf } from '../../../dist/daemon/paths.js';

const home = process.env.SHELLPUPPET_HOME;
const identity = { version: '0.0.0-stand-in', pid: process.pid, instanceId: randomUUID() };
const token = randomUUID();
const server = createServer((request, response) => {
  if (request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, ...identity }));
  } else if (request.url === '/daemon/shutdown' && request.headers.authorization === 'Bearer ' + token) {
    // A successful reply means the next start has an empty discovery slot.
    removeDaemonStateIf(home, state);
    server.close();
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  } else {
    response.writeHead(404).end();
  }
});
let state;
server.listen(0, '127.0.0.1', () => {
  state = { ...identity, port: server.address().port, token, startedAt: new Date().toISOString() };
  writeFileSync(daemonStatePath(home), JSON.stringify(state), { flag: 'wx', mode: 0o600 });
});
// A detached stand-in must also end if the test worker disappears.
setTimeout(() => server.close(), 60_000).unref();
