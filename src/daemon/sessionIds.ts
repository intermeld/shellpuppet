import { NULL_LOGGER, type Logger } from '../core/types.js';
import type { VerifiedHome } from './paths.js';
import { IdSequence, IdUnavailableError } from './idSequence.js';
import { sessionNumber } from './sessionAudit.js';

export class SessionIds extends IdSequence {
  constructor(home: VerifiedHome, assertOwner: () => void, logger: Logger = NULL_LOGGER,
    boot: { newAuditPlaceholder?: boolean; previousDaemon?: boolean } = {}) {
    super('session', Number.MAX_SAFE_INTEGER, home, assertOwner, logger, boot);
  }

  earlierRunError(id: unknown): string | undefined {
    const n = sessionNumber(id);
    if (n > 0 && n <= this.previous) return `Session s${String(n)} belonged to an earlier daemon run and has ended.`;
  }

  next(): string {
    if (this.last === undefined) throw new IdUnavailableError('Session id recovery is pending. Retry the session start.');
    const next = this.last + 1;
    if (!Number.isSafeInteger(next)) throw new IdUnavailableError(
      'The session id sequence is exhausted. Preserve this home and its history. Use a separate ShellPuppet home for new sessions.');
    this.reserve(next);
    return 's' + String(next);
  }
}
