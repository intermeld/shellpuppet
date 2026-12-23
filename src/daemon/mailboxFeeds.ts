import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';

interface Feed {
  socket: WebSocket;
  channel: boolean;
  managed: boolean;
  recipient?: string;
}

const CHANNEL_GRACE_MS = 30_000;
type ChannelGap = { until: number; reason: 'profile-start' | 'feed-closed' | 'write-timeout' | 'write-error' };

/** An outside feed starts anonymous. Only a successful claim creation can bind it. */
export class MailboxFeeds {
  private readonly offers = new Set<readonly string[]>();
  private readonly unbound = new Map<string, Feed>();
  private readonly bound = new Map<string, Feed>();
  private readonly gaps = new Map<string, ChannelGap>();

  constructor(private readonly attached: (id: string) => void, private readonly detached: (id: string) => void,
    private readonly now: () => number) {}

  /** Start the wait at profile publication, even if the first mail arrives much later. */
  expectChannel(id: string): void {
    if (!this.channel(id) && !this.gaps.has(id)) {
      this.gaps.set(id, { until: this.now() + CHANNEL_GRACE_MS, reason: 'profile-start' });
    }
  }

  private unavailable(id: string, feed: Feed, reason: ChannelGap['reason']): void {
    if (feed.channel && feed.managed && this.bound.get(id) === feed) {
      this.gaps.set(id, { until: this.now() + CHANNEL_GRACE_MS, reason });
    }
    feed.channel = false;
  }

  open(socket: WebSocket, channel: boolean, session?: string): void {
    const feed: Feed = { socket, channel, managed: session !== undefined };
    const ticket = randomUUID();
    if (session === undefined) this.unbound.set(ticket, feed);
    else this.bind(feed, session);
    socket.once('close', () => {
      this.unbound.delete(ticket);
      const id = feed.recipient;
      if (id !== undefined && this.bound.get(id) === feed) {
        this.unavailable(id, feed, 'feed-closed');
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

  close(id: string): void {
    this.gaps.delete(id);
    const feed = this.bound.get(id);
    if (feed) {
      feed.channel = false;
      feed.socket.close();
    }
  }
  holds(id: string): boolean { return this.bound.has(id); }

  channel(id: string): boolean {
    const feed = this.bound.get(id);
    if (feed?.channel && feed.socket.readyState !== feed.socket.OPEN) this.unavailable(id, feed, 'feed-closed');
    return feed?.channel === true;
  }

  deliveryMode(id: string): 'channel' | 'channel-wait' | 'typed' {
    if (this.channel(id)) return 'channel';
    const gap = this.gaps.get(id);
    return gap && this.now() < gap.until ? 'channel-wait' : 'typed';
  }

  /** Report the transition once when the scheduler first selects typed delivery. */
  takeFallback(id: string): ChannelGap['reason'] | undefined {
    const gap = this.gaps.get(id);
    this.gaps.delete(id);
    return gap?.reason;
  }

  collectMailIds(held: Set<string>): void {
    for (const ids of this.offers) for (const id of ids) held.add(id);
  }

  /** Same wire format, no receipt, retry or claim on a later acknowledgement. */
  remind(id: string, content: string): boolean {
    const feed = this.bound.get(id);
    if (!feed?.channel || feed.socket.readyState !== feed.socket.OPEN) return false;
    try {
      feed.socket.send(JSON.stringify({ type: 'mailbox-nudge', content, delivery: randomUUID() }));
      return true;
    } catch {
      return false;
    }
  }

  /** Only this socket can confirm its outstanding write. */
  write(id: string, content: string, confirmed: () => void, heldIds: readonly string[]): Promise<'confirmed' | 'unknown' | 'not-sent'> {
    const feed = this.bound.get(id);
    if (!feed?.channel || feed.socket.readyState !== feed.socket.OPEN) return Promise.resolve('not-sent');
    const ws = feed.socket;
    const delivery = randomUUID();
    this.offers.add(heldIds);
    return new Promise(resolve => {
      let finished = false;
      const cleanup = () => {
        this.offers.delete(heldIds);
        finished = true;
        clearTimeout(timer);
        ws.off('message', receive);
        ws.off('close', closed);
      };
      const closed = () => { cleanup(); resolve('unknown'); };
      const receive = (data: Buffer, binary: boolean) => {
        if (binary || data.toString() !== delivery || this.bound.get(id) !== feed || ws.readyState !== ws.OPEN) return;
        try { confirmed(); } finally { cleanup(); }
        if (!feed.channel) {
          feed.channel = true;
          this.gaps.delete(id);
          this.attached(id);
        }
        resolve('confirmed');
      };
      // Yield the scheduler on timeout. The same socket can still acknowledge this offer.
      const unknown = (reason: 'write-error' | 'write-timeout') => {
        if (finished) return;
        clearTimeout(timer);
        this.unavailable(id, feed, reason);
        resolve('unknown');
      };
      const timer = setTimeout(() => unknown('write-timeout'), 2000);
      ws.once('close', closed);
      ws.on('message', receive);
      try {
        ws.send(JSON.stringify({ type: 'mailbox-nudge', content, delivery }), error => {
          if (error) unknown('write-error');
        });
      } catch {
        cleanup();
        this.unavailable(id, feed, 'write-error');
        resolve('not-sent');
      }
    });
  }
}
