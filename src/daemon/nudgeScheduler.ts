/** Keep delivery checks at the daemon's scan cadence and enforce both rate limits. */
export class NudgeScheduler {
  /** A fresh token keeps a request made during delivery pending. */
  private readonly pending = new Map<string, { held?: string; typedNext?: boolean }>();
  private readonly lastSent = new Map<string, number>();
  private readonly lastTyped = new Map<string, number>();
  private readonly lastOfferElapsed = new Map<string, number>();
  private readonly sentTimes: { at: number }[] = [];
  private running: Promise<void> | null = null;

  constructor(private readonly options: {
    now(): number;
    monotonicNow?(): number;
    intervalMs: number;
    perMinute: number;
    deliveryMode?(id: string): 'channel' | 'channel-wait' | 'typed' | 'both';
    /** Receipt checks and cleanup still run when fresh delivery is rate limited. */
    checkMailDeadline?(id: string): string | undefined | Promise<undefined>;
    held?(id: string, reason: string): void;
    /** Charge a typed write or reserve a channel dispatch. Undo only a definite pre-handoff failure. */
    deliver(id: string, onWrite: () => () => void, channel: boolean): Promise<'sent' | 'wait' | 'done'>;
  }) {}

  setLimits(intervalMs: number, perMinute: number): void {
    this.options.intervalMs = intervalMs;
    this.options.perMinute = perMinute;
  }

  queue(id: string): void {
    this.pending.set(id, { typedNext: this.pending.get(id)?.typedNext });
  }
  remove(id: string): void {
    this.pending.delete(id);
    this.lastSent.delete(id);
    this.lastTyped.delete(id);
    this.lastOfferElapsed.delete(id);
  }

  private elapsed(): number { return this.options.monotonicNow?.() ?? performance.now(); }

  /** Only after the ordinary round. Leave at least a quarter of the window for new mail.
   * Reminders share the cap but never advance the first-announcement interval. */
  canRemind(id: string, typed: boolean): boolean {
    const now = this.options.now();
    this.trim(now);
    const last = this.lastOfferElapsed.get(id) ?? -Infinity;
    return !this.pending.has(id) && this.sentTimes.length < Math.max(1, Math.floor(this.options.perMinute * 3 / 4)) &&
      (!typed || this.elapsed() - last >= this.options.intervalMs);
  }

  chargeReminder(id: string): void {
    const at = this.options.now();
    this.sentTimes.push({ at });
    this.lastOfferElapsed.set(id, this.elapsed());
  }

  private trim(now: number): void {
    while (this.sentTimes.length > 0 && this.sentTimes[0]!.at <= now - 60_000) this.sentTimes.shift();
  }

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
      this.trim(now);
      const available = this.options.deliveryMode?.(id) ?? 'typed';
      // Give an outstanding typed submission a turn even under a steady stream of fresh
      // channel mail. Only its own writes pace this maintenance while both routes are live.
      const typedDue = now - (this.lastTyped.get(id) ?? -Infinity) >= this.options.intervalMs;
      const mode = available === 'both' ? (requested.typedNext && typedDue ? 'typed' : 'channel') : available;
      const limit = mode === 'channel-wait' ? 'channel-wait'
        : mode === 'typed' && available !== 'both' && now - (this.lastSent.get(id) ?? -Infinity) < this.options.intervalMs ? 'nudge-interval'
        : this.sentTimes.length >= this.options.perMinute ? 'rate-limit' : undefined;
      if (limit) {
        const check = this.options.checkMailDeadline?.(id);
        const mailHold = check instanceof Promise ? await check : check;
        const reason = mailHold ?? limit;
        if (mailHold || requested.held !== reason) this.options.held?.(id, reason);
        requested.held = reason;
        continue;
      }
      requested.held = undefined;
      if (available === 'both') requested.typedNext = mode === 'channel';
      // One recipient failing (for example a program that ended mid-delivery) must not
      // hold up the others in this scan: it stays pending, and the first failure is still
      // reported once the scan has visited every recipient.
      let result: 'sent' | 'wait' | 'done';
      try {
        result = await this.options.deliver(id, () => {
          const writtenAt = this.options.now();
          const previous = this.lastSent.get(id);
          const previousElapsed = this.lastOfferElapsed.get(id);
          const slot = { at: writtenAt };
          this.sentTimes.push(slot);
          if (this.pending.has(id)) {
            this.lastSent.set(id, writtenAt);
            this.lastOfferElapsed.set(id, this.elapsed());
            if (mode === 'typed') this.lastTyped.set(id, writtenAt);
          }
          return () => {
            const index = this.sentTimes.indexOf(slot);
            if (index < 0) return;
            this.sentTimes.splice(index, 1);
            if (this.pending.has(id) && this.lastSent.get(id) === writtenAt) {
              if (previous === undefined) this.lastSent.delete(id);
              else this.lastSent.set(id, previous);
              if (previousElapsed === undefined) this.lastOfferElapsed.delete(id);
              else this.lastOfferElapsed.set(id, previousElapsed);
            }
          };
        }, mode === 'channel');
      } catch (error) {
        failure ??= error instanceof Error ? error : new Error(String(error));
        continue;
      }
      // A message that arrived during this delivery was not in its batch: keep the
      // session pending so that message gets its own check.
      if (available !== 'both' && result !== 'wait' && this.pending.get(id) === requested) this.pending.delete(id);
    }
    if (failure !== undefined) throw failure;
  }
}
