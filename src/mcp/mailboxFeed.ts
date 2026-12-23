import { WebSocket } from 'ws';
import type { DaemonConnection } from '../client/http.js';
import { openProvedSocket } from '../client/proof.js';

export const channelCapabilities = (enabled: boolean) =>
  enabled ? { experimental: { 'claude/channel': {} } } : {};

export interface ClaimFeed { ticket?: string; close(): void }

/** All daemon feeds opened by one stdio connection end with that connection. */
export class MailboxFeed {
  private readonly sockets = new Set<WebSocket>();
  private closed = false;

  constructor(private readonly notify: (content: string) => Promise<void>) {}

  async open(connection: DaemonConnection, channel: boolean, session?: { id: string; token: string }): Promise<ClaimFeed> {
    if (this.closed) throw new Error('The MCP connection has closed.');
    const url = new URL('/events', `ws://127.0.0.1:${connection.port}`);
    url.searchParams.set('token', connection.token);
    url.searchParams.set('mailbox', channel ? 'channel' : 'hold');
    const socket = connection.clientProof === 1 ? await openProvedSocket(connection) : undefined;
    const ws = new WebSocket(url, { handshakeTimeout: 3000, ...(socket ? { createConnection: () => socket } : {}), headers: session && {
      'x-shellpuppet-session': session.id, 'x-shellpuppet-session-token': session.token,
      'x-shellpuppet-inside-session': '1',
    } });
    this.sockets.add(ws);
    ws.once('close', () => this.sockets.delete(ws));
    const close = () => ws.close();
    return new Promise((resolve, reject) => {
      const failed = () => { reject(new Error('The mailbox event connection closed.')); };
      const timer = setTimeout(() => ws.terminate(), 3000);
      ws.once('close', () => { clearTimeout(timer); failed(); });
      ws.on('error', failed);
      ws.on('message', (data: Buffer, binary: boolean) => {
        if (binary) return;
        let frame: Record<string, unknown> | null;
        try { frame = JSON.parse(data.toString()) as typeof frame; } catch { return; }
        if (frame?.type === 'hello') {
          // An older daemon only offers the general event stream. Its usual claim and typing rules apply.
          clearTimeout(timer);
          resolve({ close });
          close();
        } else if (frame?.type === 'mailbox-ready' && (session || typeof frame.ticket === 'string')) {
          clearTimeout(timer);
          resolve({ ticket: typeof frame.ticket === 'string' ? frame.ticket : undefined, close });
        } else if (frame?.type === 'mailbox-nudge' && channel && typeof frame.content === 'string' &&
            typeof frame.delivery === 'string' && !this.closed) {
          const receipt = frame.delivery;
          void this.notify(frame.content).then(() => {
            if (!this.closed && ws.readyState === ws.OPEN) ws.send(receipt);
          }).catch(close);
        }
      });
    });
  }

  close(): void {
    this.closed = true;
    for (const ws of this.sockets) ws.terminate();
  }
}
