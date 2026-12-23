import { randomBytes } from 'node:crypto';
import * as net from 'node:net';
import type { DaemonState } from '../daemon/paths.js';
import { daemonStatePath, shellpuppetHome } from '../daemon/paths.js';
import { clientProof, matchesClientProof } from '../daemon/clientProof.js';
import { DaemonNotAnsweringError } from './notAnswering.js';

const MAX_REPLY_BYTES = 4096;
const PROOF_TIMEOUTS_MS = [1_500, 3_000, 5_000];

export class DaemonPortOccupiedError extends Error {
  constructor(readonly beforeRequest = false) {
    super("Another program is using the ShellPuppet daemon's port; no credential was sent. Check the daemon before trying again.");
    this.name = 'DaemonPortOccupiedError';
  }
}

export class DaemonProofNotAnsweringError extends DaemonNotAnsweringError {
  constructor(state: Pick<DaemonState, 'pid' | 'port'>) {
    super(state.pid, state.port, daemonStatePath(shellpuppetHome()));
  }
}

/** A credential may be sent only on the socket which supplied this proof. */
export async function openProvedSocket(
  state: Pick<DaemonState, 'pid' | 'port' | 'token' | 'instanceId'>,
  signal?: AbortSignal,
): Promise<net.Socket> {
  if (!state.instanceId || !Number.isInteger(state.port) || state.port < 1 || state.port > 65535) {
    throw new DaemonPortOccupiedError(true);
  }
  for (const timeoutMs of PROOF_TIMEOUTS_MS) {
    signal?.throwIfAborted();
    const nonce = randomBytes(32).toString('hex');
    const expected = clientProof(state.token, nonce, state.port, state.instanceId);
    const socket = net.createConnection({ host: '127.0.0.1', port: state.port });
    try {
      await new Promise<void>((resolve, reject) => {
        let reply = Buffer.alloc(0);
        const cleanup = () => {
          clearTimeout(timer);
          socket.off('data', onData);
          socket.off('error', onError);
          socket.off('close', onClose);
          socket.off('connect', onConnect);
          signal?.removeEventListener('abort', onAbort);
        };
        const fail = (error: Error) => { cleanup(); reject(error); };
        const onAbort = () => fail(signal?.reason instanceof Error ? signal.reason
          : new DOMException('The operation was aborted.', 'AbortError'));
        const onError = (error: NodeJS.ErrnoException) => {
          fail(error.code === 'ECONNREFUSED' ? new TypeError('fetch failed', { cause: error })
            : new DaemonProofNotAnsweringError(state));
        };
        const onClose = () => fail(new DaemonProofNotAnsweringError(state));
        const onConnect = () => {
          socket.write(`GET /client-proof?nonce=${nonce} HTTP/1.1\r\nHost: 127.0.0.1:${String(state.port)}\r\nConnection: keep-alive\r\n\r\n`);
        };
        const onData = (chunk: Buffer) => {
          reply = Buffer.concat([reply, chunk]);
          if (reply.length > MAX_REPLY_BYTES) { fail(new DaemonPortOccupiedError(true)); return; }
          const headerEnd = reply.indexOf('\r\n\r\n');
          if (headerEnd < 0) return;
          const headers = reply.subarray(0, headerEnd).toString('latin1');
          const length = /^content-length:\s*(\d+)\s*$/im.exec(headers);
          if (!/^HTTP\/1\.[01] 200\b/.test(headers) || length?.[1] !== '64') {
            fail(new DaemonPortOccupiedError(true)); return;
          }
          if (reply.length < headerEnd + 4 + 64) return;
          if (reply.length !== headerEnd + 4 + 64 ||
              !matchesClientProof(expected, reply.subarray(headerEnd + 4).toString('ascii'))) {
            fail(new DaemonPortOccupiedError(true)); return;
          }
          cleanup();
          resolve();
        };
        const timer = setTimeout(() => fail(new DaemonProofNotAnsweringError(state)), timeoutMs);
        socket.on('data', onData);
        socket.once('error', onError);
        socket.once('close', onClose);
        socket.once('connect', onConnect);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted === true) onAbort();
      });
      return socket;
    } catch (error) {
      socket.destroy();
      if (error instanceof DaemonProofNotAnsweringError && timeoutMs !== PROOF_TIMEOUTS_MS.at(-1)) continue;
      throw error;
    }
  }
  throw new DaemonProofNotAnsweringError(state);
}
