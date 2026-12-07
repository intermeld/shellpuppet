import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';

interface Feed {
  socket: WebSocket;
  channel: boolean;
  recipient?: string;
}

/** An outside feed starts anonymous. Only a successful claim creation can bind it. */
export class MailboxFeeds {
  private readonly unbound = new Map<string, Feed>();
  private readonly bound = new Map<string, Feed>();

  constructor(private readonly attached: (id: string) => void, private readonly detached: (id: string) => void) {}

  open(socket: WebSocket, channel: boolean, session?: string): void {
    const feed: Feed = { socket, channel };
    const ticket = randomUUID();
    if (session === undefined) this.unbound.set(ticket, feed);
    else this.bind(feed, session);
    socket.once('close', () => {
      this.unbound.delete(ticket);
      const id = feed.recipient;
      if (id !== undefined && this.bound.get(id) === feed) {
        this.detached(id);
        this.bound.delete(id);
      }
    });
    socket.send(JSON.stringify({ type: 'mailbox-ready', ...(session === undefined ? { ticket } : {}) }));
  }

  /** Validation and publication of the new claim run in the same synchronous turn. */
  claimBinding(ticket: unknown): ((id: string) => void) | undefined {
    if (typeof ticket !== 'string') return undefined;
    const feed = this.unbound.get(ticket);
    if (!feed || feed.socket.readyState !== feed.socket.OPEN) return undefined;
    return id => {
      this.unbound.delete(ticket);
      this.bind(feed, id);
    };
  }

  private bind(feed: Feed, id: string): void {
    this.close(id);
    feed.recipient = id;
    this.bound.set(id, feed);
    if (feed.channel) this.attached(id);
  }

  close(id: string): void { this.bound.get(id)?.socket.close(); }
  holds(id: string): boolean { return this.bound.has(id); }

  channel(id: string): boolean {
    const feed = this.bound.get(id);
    return feed?.channel === true && feed.socket.readyState === feed.socket.OPEN;
  }

  /** Only this socket can confirm its outstanding write. An unresponsive writer yields to typing. */
  write(id: string, content: string): Promise<boolean> {
    const feed = this.bound.get(id)!;
    const ws = feed.socket;
    const delivery = randomUUID();
    return new Promise(resolve => {
      const finish = (written: boolean) => {
        clearTimeout(timer);
        ws.off('message', receive);
        ws.off('close', closed);
        resolve(written && this.bound.get(id) === feed && ws.readyState === ws.OPEN);
      };
      const closed = () => finish(false);
      const receive = (data: Buffer, binary: boolean) => {
        if (!binary && data.toString() === delivery) finish(true);
      };
      const timer = setTimeout(() => { feed.channel = false; finish(false); }, 2000);
      ws.once('close', closed);
      ws.on('message', receive);
      ws.send(JSON.stringify({ type: 'mailbox-nudge', content, delivery }), error => {
        if (error) { feed.channel = false; finish(false); }
      });
    });
  }
}
