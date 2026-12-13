import type { Logger } from '../core/types.js';
import { prepareSequenceRecord, type PreparedSequenceRecord, type VerifiedHome } from './paths.js';
import { IdSequence, IdUnavailableError } from './idSequence.js';

const maximum = 0xffff_ffff;

export class MessageIds extends IdSequence {
  private wrapped = false;

  private staged?: Map<string, PreparedSequenceRecord>;
  private preparing?: Promise<void>;
  private closed = false;

  constructor(home: VerifiedHome, assertOwner: () => void, logger: Logger,
    boot: { newAuditPlaceholder?: boolean; previousDaemon?: boolean }, private readonly limit = maximum) {
    super('message', limit, home, assertOwner, logger, boot);
    if (!Number.isInteger(limit) || limit < 1 || limit > maximum) throw new RangeError('Invalid message id limit.');
  }

  /** A pair of empty files can serve any sender. No id has been reserved. */
  prepare(): Promise<void> {
    if (process.platform !== 'win32' || this.closed || this.staged) return Promise.resolve();
    return this.preparing ??= this.preparePair().finally(() => { this.preparing = undefined; });
  }

  async admit(send: () => void): Promise<void> {
    // Several requests can await the same pair. Only one can consume it, and
    // mailbox checks run again after every asynchronous permission check.
    while (process.platform === 'win32' && !this.closed && !this.staged) {
      try { await this.prepare(); }
      catch { break; } // Admission reports policy errors first and retries the ordinary private writer.
    }
    send();
  }

  private async preparePair(): Promise<void> {
    const pair = new Map<string, PreparedSequenceRecord>();
    const results = await Promise.allSettled(this.records.map(async name => {
      pair.set(name, await prepareSequenceRecord(this.home, name));
    }));
    const failure = results.find(result => result.status === 'rejected');
    if (failure || this.closed) {
      for (const record of pair.values()) record.discard();
      if (failure) throw new IdUnavailableError('Cannot prepare message-sequence.json and message-sequence.backup.json. Restore write access to the private home, check free space and retry.', { cause: failure.reason });
    } else this.staged = pair;
  }

  async close(): Promise<void> {
    this.closed = true;
    try { await this.preparing; } finally {
      for (const record of this.staged?.values() ?? []) record.discard();
      this.staged = undefined;
    }
  }

  next(heldIds: () => ReadonlySet<string>): string {
    if (this.closed) throw new IdUnavailableError('The daemon is stopping. Reconnect and retry the send.');
    if (this.last === undefined) throw new IdUnavailableError('Message id recovery is pending. Retry the send.');
    const advance = (n: number) => n === this.limit ? 1 : n + 1;
    let next = advance(this.last);
    if (next === 1 && this.last !== 0) this.wrapped = true;
    if (this.wrapped) {
      const held = heldIds();
      const first = next;
      while (held.has('m' + String(next))) {
        next = advance(next);
        if (next === first) throw new IdUnavailableError('All message ids are held. Retry after mailbox history or pending deliveries have been released.');
      }
    }
    const pair = this.staged;
    this.staged = undefined;
    try { this.reserve(next, next <= this.last ? this.cycle + 1n : this.cycle, pair); }
    finally {
      if (pair) {
        for (const record of pair.values()) record.discard();
        // A later send retries preparation if this background attempt fails.
        void this.prepare().catch(() => {});
      }
    }
    return 'm' + String(next);
  }
}
