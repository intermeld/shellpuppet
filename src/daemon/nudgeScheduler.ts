/** Keep delivery checks at the daemon's scan cadence and enforce both rate limits. */
export class NudgeScheduler {
  /** A fresh token keeps a request made during delivery pending. */
  private readonly pending = new Map<string, { held?: string }>();
  private readonly lastSent = new Map<string, number>();
  private readonly sentTimes: number[] = [];
  private running: Promise<void> | null = null;

  constructor(private readonly options: {
    now(): number;
    intervalMs: number;
    perMinute: number;
    deliveryMode?(id: string): 'channel' | 'channel-wait' | 'typed';
    held?(id: string, reason: string): void;
    /** Call onWrite on the first accepted body byte or a later scan's retry key. */
    deliver(id: string, onWrite: () => void, channel: boolean): Promise<'sent' | 'wait' | 'done'>;
  }) {}

  setLimits(intervalMs: number, perMinute: number): void {
    this.options.intervalMs = intervalMs;
    this.options.perMinute = perMinute;
  }

  queue(id: string): void {
    this.pending.set(id, {});
  }
  remove(id: string): void { this.pending.delete(id); this.lastSent.delete(id); }

  tick(): Promise<void> {
    if (this.running !== null) return this.running;
    const run = this.check();
    this.running = run;
    void run.then(() => { this.running = null; }, () => { this.running = null; });
    return run;
  }

  private async check(): Promise<void> {
    let failure: Error | undefined;
    for (const [id, requested] of this.pending) {
      const now = this.options.now();
      while (this.sentTimes.length > 0 && this.sentTimes[0]! <= now - 60_000) this.sentTimes.shift();
      const mode = this.options.deliveryMode?.(id) ?? 'typed';
      const limit = mode === 'channel-wait' ? 'channel-wait'
        : mode === 'typed' && now - (this.lastSent.get(id) ?? -Infinity) < this.options.intervalMs ? 'nudge-interval'
        : this.sentTimes.length >= this.options.perMinute ? 'rate-limit' : undefined;
      if (limit) {
        if (requested.held !== limit) this.options.held?.(id, limit);
        requested.held = limit;
        continue;
      }
      requested.held = undefined;
      // One recipient failing (for example a program that ended mid-delivery) must not
      // hold up the others in this scan: it stays pending, and the first failure is still
      // reported once the scan has visited every recipient.
      let result: 'sent' | 'wait' | 'done';
      try {
        result = await this.options.deliver(id, () => {
          const writtenAt = this.options.now();
          this.sentTimes.push(writtenAt);
          if (this.pending.has(id)) this.lastSent.set(id, writtenAt);
        }, mode === 'channel');
      } catch (error) {
        failure ??= error instanceof Error ? error : new Error(String(error));
        continue;
      }
      // A message that arrived during this delivery was not in its batch: keep the
      // session pending so that message gets its own check.
      if (result !== 'wait' && this.pending.get(id) === requested) this.pending.delete(id);
    }
    if (failure !== undefined) throw failure;
  }
}
