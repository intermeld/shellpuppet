import { NULL_LOGGER } from '../core/types.js';
import type { Logger, SessionSummary } from '../core/types.js';

export type FeedSummary = SessionSummary & {
  waitingOnPrompt?: { question: string; options: string[]; selectedOption?: number; waitingMs: number; detectorMs?: number; alerted: boolean };
};

export type FeedFrame =
  | { type: 'hello'; version: string }
  | { type: 'snapshot'; at: string; sessions: FeedSummary[] }
  | { type: 'session-added'; at: string; session: FeedSummary }
  | { type: 'session-updated'; at: string; session: FeedSummary; changed: string[] }
  | { type: 'session-parent'; at: string; session: {
    id: string; parent: string; parentKind: 'session'; parentStatus: 'parented'; parentRevision: number;
  } }
  | { type: 'session-removed'; at: string; session: string };

const parentFields = ['parent', 'parentKind', 'parentRevision', 'parentStatus'] as const;

function withParent(previous: FeedSummary, { parent, parentKind, parentRevision, parentStatus }: SessionSummary): FeedSummary {
  return { ...previous, parent, parentKind, parentRevision, parentStatus };
}

const trackedFields = [
  'cols', 'rows', 'geometryHeld', 'ready', 'readyReason', 'watchers',
  'label', 'purpose', 'exited', 'exitCode', 'exitCodeUnknown', 'fault', 'waitingOnPrompt', 'stalled', 'deliveryAbort', 'unsent',
  'name', ...parentFields,
] as const;

export function changedFields(before: FeedSummary, after: FeedSummary): string[] {
  return trackedFields.filter((field) => {
    if (field === 'stalled') return before.stalled?.reason !== after.stalled?.reason || before.stalled?.since !== after.stalled?.since;
    if (field === 'deliveryAbort') return before.deliveryAbort?.source !== after.deliveryAbort?.source ||
      before.deliveryAbort?.name !== after.deliveryAbort?.name || before.deliveryAbort?.reason !== after.deliveryAbort?.reason ||
      before.deliveryAbort?.acceptedChars !== after.deliveryAbort?.acceptedChars;
    if (field !== 'waitingOnPrompt') return before[field] !== after[field];
    const left = before.waitingOnPrompt;
    const right = after.waitingOnPrompt;
    if (left === undefined || right === undefined) return left !== right;
    return left.question !== right.question || left.alerted !== right.alerted ||
      left.selectedOption !== right.selectedOption ||
      left.options.length !== right.options.length ||
      left.options.some((option, index) => option !== right.options[index]);
  });
}

interface Subscriber {
  listener: (frame: FeedFrame) => void;
  initialising: boolean;
  queued: FeedFrame[];
  sessions: Map<string, FeedSummary>;
}

export class SessionFeed {
  private readonly current = new Map<string, FeedSummary>();
  private readonly subscribers = new Set<Subscriber>();
  private readonly pending: { frame: FeedFrame; recipients: Subscriber[] }[] = [];
  private dispatching = false;

  constructor(
    private readonly version: string,
    private readonly snapshot: () => FeedSummary[],
    private readonly logger: Logger = NULL_LOGGER,
  ) {
    for (const summary of snapshot()) this.current.set(summary.id, summary);
  }

  subscribe(listener: (frame: FeedFrame) => void): () => void {
    // Capture the list before registering. Events raised by a callback while
    // these two frames are delivered queue behind the captured snapshot.
    const sessions = this.snapshot();
    const subscriber: Subscriber = { listener, initialising: true, queued: [], sessions: new Map(sessions.map(row => [row.id, row])) };
    this.subscribers.add(subscriber);
    this.deliver(subscriber, { type: 'hello', version: this.version });
    this.deliver(subscriber, { type: 'snapshot', at: new Date().toISOString(), sessions });
    while (subscriber.queued.length > 0) this.deliver(subscriber, subscriber.queued.shift()!);
    subscriber.initialising = false;
    return () => { this.subscribers.delete(subscriber); };
  }

  add(summary: FeedSummary): void {
    if (this.current.has(summary.id)) return;
    this.current.set(summary.id, summary);
    this.emit({ type: 'session-added', at: new Date().toISOString(), session: summary });
  }

  update(summary: FeedSummary, promptRestarted = false): void {
    const previous = this.current.get(summary.id);
    if (previous === undefined) return;
    const changed = changedFields(previous, summary);
    if (promptRestarted && !changed.includes('waitingOnPrompt')) changed.push('waitingOnPrompt');
    this.current.set(summary.id, summary);
    if (changed.length > 0) {
      this.emit({ type: 'session-updated', at: new Date().toISOString(), session: summary, changed });
    }
  }

  updateParent(summary: SessionSummary): void {
    const previous = this.current.get(summary.id);
    if (previous) this.update(withParent(previous, summary));
  }

  transferParent(id: string, parent: string, parentRevision: number): void {
    const previous = this.current.get(id);
    if (!previous) return;
    const session = { id, parent, parentKind: 'session', parentStatus: 'parented', parentRevision } as const;
    this.current.set(id, { ...previous, ...session });
    this.emit({ type: 'session-parent', at: new Date().toISOString(), session });
  }

  remove(id: string): void {
    if (!this.current.delete(id)) return;
    this.emit({ type: 'session-removed', at: new Date().toISOString(), session: id });
  }

  private emit(frame: FeedFrame): void {
    this.pending.push({ frame, recipients: [...this.subscribers] });
    if (this.dispatching) return;
    this.dispatching = true;
    try {
      while (this.pending.length > 0) {
        const next = this.pending.shift()!;
        for (const subscriber of next.recipients) {
          if (!this.subscribers.has(subscriber)) continue;
          if (subscriber.initialising) subscriber.queued.push(next.frame);
          else this.deliver(subscriber, next.frame);
        }
      }
    } finally {
      this.dispatching = false;
    }
  }

  private deliver(subscriber: Subscriber, frame: FeedFrame): void {
    if (frame.type === 'session-updated') {
      // Each window keeps its last observed attention state until that field changes.
      const prior = subscriber.sessions.get(frame.session.id);
      if (prior) frame = { ...frame, session: { ...frame.session,
        waitingOnPrompt: frame.changed.includes('waitingOnPrompt') ? frame.session.waitingOnPrompt : prior.waitingOnPrompt,
        stalled: frame.changed.includes('stalled') ? frame.session.stalled : prior.stalled,
        deliveryAbort: frame.changed.includes('deliveryAbort') ? frame.session.deliveryAbort : prior.deliveryAbort,
      } };
    }
    if (frame.type === 'session-added' || frame.type === 'session-updated') subscriber.sessions.set(frame.session.id, frame.session);
    else if (frame.type === 'session-parent') {
      const prior = subscriber.sessions.get(frame.session.id);
      if (prior) subscriber.sessions.set(prior.id, { ...prior, ...frame.session });
    } else if (frame.type === 'session-removed') subscriber.sessions.delete(frame.session);
    try {
      subscriber.listener(frame);
    } catch {
      // A fixed message keeps screen text in a thrown error out of the log.
      this.logger.warn('session feed listener failed');
    }
  }
}
