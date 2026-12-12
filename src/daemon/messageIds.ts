import type { Logger } from '../core/types.js';
import type { VerifiedHome } from './paths.js';
import { IdSequence, IdUnavailableError } from './idSequence.js';

const maximum = 0xffff_ffff;

export class MessageIds extends IdSequence {
  private wrapped = false;

  constructor(home: VerifiedHome, assertOwner: () => void, logger: Logger,
    boot: { newAuditPlaceholder?: boolean; previousDaemon?: boolean }, private readonly limit = maximum) {
    super('message', limit, home, assertOwner, logger, boot);
    if (!Number.isInteger(limit) || limit < 1 || limit > maximum) throw new RangeError('Invalid message id limit.');
  }

  next(heldIds: () => ReadonlySet<string>): string {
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
    this.reserve(next, next <= this.last ? this.cycle + 1n : this.cycle);
    return 'm' + String(next);
  }
}
