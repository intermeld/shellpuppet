import type { Logger } from '../core/types.js';
import type { AuditHistory } from './audit.js';
import { isHomeError, prepareSequenceRecord, type PreparedSequenceRecord, type VerifiedHome } from './paths.js';
import { IdSequence, IdUnavailableError, type SequenceBoot } from './idSequence.js';

const maximum = 0xffff_ffff;
const recoveryWaitMs = 2_000;
const recoveryPending = 'Message id recovery is pending. Retry the send.';

export class MessageIdsHeldError extends Error {}

export class MessageIds extends IdSequence {
  private staged?: Map<string, PreparedSequenceRecord>;
  private preparing?: Promise<void>;
  private closed = false;

  constructor(home: VerifiedHome, assertOwner: () => void, logger: Logger,
    boot: SequenceBoot, private readonly limit = maximum, auditHistory?: AuditHistory) {
    super('message', limit, home, assertOwner, logger, boot, auditHistory);
    if (!Number.isInteger(limit) || limit < 1 || limit > maximum) throw new RangeError('Invalid message id limit.');
  }

  /** A pair of empty files can serve any sender. No id has been reserved. */
  prepare(): Promise<void> {
    if (process.platform !== 'win32' || this.closed || this.staged) return Promise.resolve();
    return this.preparing ??= this.preparePair().finally(() => { this.preparing = undefined; });
  }

  async admit(send: () => void): Promise<void> {
    if (!this.ready && !this.closed) {
      // Bound only this request's wait. The shared scan can finish for a
      // later retry, but a timed-out request must never publish its message.
      let timer: NodeJS.Timeout | undefined;
      const deadline = performance.now() + recoveryWaitMs;
      try {
        await Promise.race([this.recover(), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new IdUnavailableError(recoveryPending)), recoveryWaitMs);
        })]);
        // Verification may finish in the same turn as an expired timer.
        if (this.historyReadAt >= deadline) throw new IdUnavailableError(recoveryPending);
      } finally { clearTimeout(timer); }
    }
    // Several requests can await the same pair. Only one can consume it, and
    // mailbox checks run again after every asynchronous permission check.
    while (process.platform === 'win32' && !this.closed && !this.staged) {
      try { await this.prepare(); }
      catch (error) {
        if (!(error instanceof IdUnavailableError)) throw error;
        break; // A counter-file fault can still be retried with the ordinary private writer.
      }
    }
    send();
  }

  private async preparePair(): Promise<void> {
    const pair = new Map<string, PreparedSequenceRecord>();
    const results = await Promise.allSettled(this.records.map(async name => {
      pair.set(name, await prepareSequenceRecord(this.home, name));
    }));
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length || this.closed) {
      for (const record of pair.values()) record.discard();
      const homeFailure = failures.find(failure => isHomeError(failure.reason));
      if (homeFailure) throw homeFailure.reason;
      if (failures[0]) throw new IdUnavailableError('Cannot prepare message-sequence.json and message-sequence.backup.json. Restore write access to the private home, check free space and retry.', { cause: failures[0].reason });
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
    if (this.last === undefined) throw new IdUnavailableError(recoveryPending);
    const advance = (n: number) => n === this.limit ? 1 : n + 1;
    let next = advance(this.last);
    if (this.last === this.limit || this.cycle > 0n) {
      const held = heldIds();
      const first = next;
      while (held.has('m' + String(next))) {
        next = advance(next);
        if (next === first) throw new MessageIdsHeldError('All message ids are held. Retry after mailbox history or pending deliveries have been released.');
      }
    }
    const pair = this.staged;
    this.staged = undefined;
    try { this.reserve(next, next <= this.last ? this.cycle + 1n : this.cycle, pair); }
    catch (error) {
      // A lock on a staged file can also prevent its removal. Preserve the
      // reservation error and still close the other file in the pair.
      if (pair) for (const record of pair.values()) {
        try { record.discard(); } catch { /* The private file may still be held. */ }
      }
      throw error;
    }
    // Refill only after a successful reservation. A later send can retry preparation.
    if (pair) void this.prepare().catch(() => {});
    return 'm' + String(next);
  }
}
