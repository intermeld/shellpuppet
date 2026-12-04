import { MailboxError, MailboxByteLimitError, type ParentNoticeMetadata, type ReservedBytes } from '../core/mailbox.js';

type Kind = ParentNoticeMetadata['kind'];
export interface NoticeFields {
  id: string;
  label: string | null;
  cwd: string;
  agent: string | null;
  kind: Kind;
  ageMs: number;
  options?: readonly string[];
}

function field(value: string | null): string {
  if (value === null) return 'null';
  let text = '';
  let bytes = 0;
  for (const character of value) {
    const escaped = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}|]/u.test(character)
      ? '\\u{' + character.codePointAt(0)!.toString(16) + '}' : character;
    bytes += Buffer.byteLength(escaped);
    if (bytes > 2048) return text + '...';
    text += escaped;
  }
  return text;
}

export function noticeBody(phase: ParentNoticeMetadata['phase'], fields: NoticeFields): string {
  const seconds = Math.floor(fields.ageMs / 1000);
  const age = seconds > 0 && seconds < 60 ? String(seconds) + ' s' : String(Math.floor(seconds / 60)) + ' min';
  const parts = [phase === 'first' ? 'Notice' : 'Reminder', field(fields.id), field(fields.label), field(fields.cwd),
    field(fields.agent), fields.kind, (fields.kind === 'stalled' ? 'stalled ' : 'waiting ') + age];
  if (fields.options?.length) {
    const labels = JSON.stringify(fields.options.map(field));
    if (Buffer.byteLength(labels) <= 2048) parts.push('options ' + labels);
  }
  return parts.join(' | ');
}

interface Episode {
  child: string;
  recipient: string;
  parentRevision: number;
  serial: number;
  kind: Kind;
  options?: readonly string[];
  since: number;
  originalTime: number;
  openedAt: number;
  lastSent?: number;
  retry: number;
  suspended: boolean;
  outcome?: string;
}

export class ParentNotices {
  private readonly episodes = new Map<number, Episode>();
  private readonly byteLimits = new Map<Episode, MailboxByteLimitError>();
  private readonly pendingAudits = new Map<string, { child: string; fields: Record<string, unknown> }>();
  private auditDue = Infinity;
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastRecipient?: string;
  private interval = 15 * 60_000;
  readonly counts = { deferred: 0, refused: 0, pendingAudits: 0, maxLatenessMs: 0 };

  constructor(private readonly hooks: {
    now(): number;
    audit(child: string, fields: Record<string, unknown>): void;
    auditFault(): void;
    send(episode: Readonly<Episode>, meta: ParentNoticeMetadata, age: number, inserted: () => void, reserved?: ReservedBytes): boolean | 'screen-pending' | 'child-ended';
    outcome(episode: Readonly<Episode>, phase: ParentNoticeMetadata['phase'], age: number, reason: string): void;
  }) {}

  open(episode: Omit<Episode, 'suspended' | 'retry' | 'openedAt'>): void {
    if (this.episodes.has(episode.serial)) return;
    const added: Episode = { ...episode, openedAt: this.hooks.now(), suspended: false, retry: 0 };
    this.episodes.set(episode.serial, added);
    // Reconciliation can discover a replacement while admitting the old episode.
    if (this.running) this.attempt(added);
    else this.tick();
  }

  suspend(serial: number, suspended: boolean): void {
    const episode = this.episodes.get(serial);
    if (!episode || episode.suspended === suspended) return;
    episode.suspended = suspended;
    if (suspended) this.releaseBytes(episode);
    this.tick();
  }

  close(serial: number): void {
    const e = this.episodes.get(serial);
    if (e) this.releaseBytes(e);
    if (this.episodes.delete(serial)) this.schedule();
  }

  end(id: string): void {
    for (const [serial, episode] of this.episodes) {
      if (episode.child !== id && episode.recipient !== id) continue;
      this.episodes.delete(serial);
      this.releaseBytes(episode);
      if (episode.recipient === id && (episode.lastSent === undefined || this.due(episode) <= this.hooks.now())) {
        this.record(episode, episode.lastSent === undefined ? 'first' : 'reminder', Math.max(0, this.hooks.now() - episode.since), 'no-live-parent');
      }
    }
    this.schedule();
  }

  setReminderInterval(minutes: number): void {
    this.interval = minutes * 60_000;
  }

  configure(minutes?: number): void {
    if (minutes !== undefined) this.setReminderInterval(minutes);
    this.byteLimits.clear();
    for (const episode of this.episodes.values()) episode.retry = 0;
    this.tick();
  }

  capacityChanged(): void {
    for (const episode of this.episodes.values()) {
      if (episode.outcome === 'mailbox-full') episode.retry = 0;
    }
  }

  spaceAvailable(): void {
    this.capacityChanged();
    this.tick();
  }

  private due(e: Episode): number {
    if (e.suspended) return Infinity;
    return Math.max(e.retry, this.deadline(e));
  }

  private deadline(e: Episode): number {
    return e.lastSent === undefined ? e.openedAt : e.lastSent + this.interval;
  }

  private priority(a: Episode, b: Episode): number {
    return this.deadline(a) - this.deadline(b) || a.serial - b.serial;
  }

  private releaseBytes(e: Episode): void {
    if (this.byteLimits.delete(e)) this.capacityChanged();
  }

  /** Preserve room for the oldest blocked notice at each applicable byte cap. */
  private reservedBytes(e: Episode): ReservedBytes | undefined {
    if (!this.byteLimits.size) return undefined;
    const oldest: Partial<Record<keyof ReservedBytes, Episode>> = {};
    const reserved: ReservedBytes = {};
    for (const [other, limit] of this.byteLimits) {
      if (this.priority(other, e) >= 0 || (limit.scope === 'inbox' && other.recipient !== e.recipient)) continue;
      const previous = oldest[limit.scope];
      if (!previous || this.priority(other, previous) < 0) {
        oldest[limit.scope] = other;
        reserved[limit.scope] = limit.bytes;
      }
    }
    return reserved;
  }

  private schedule(): void {
    clearTimeout(this.timer);
    let next = this.auditDue;
    for (const episode of this.episodes.values()) next = Math.min(next, this.due(episode));
    if (next < Infinity) {
      this.timer = setTimeout(() => this.tick(), Math.min(2_147_483_647, Math.max(1, next - this.hooks.now())));
      this.timer.unref();
    }
  }

  private ready(now: number): Episode[] {
    const groups = new Map<string, Episode[]>();
    for (const episode of this.episodes.values()) {
      if (this.due(episode) > now) continue;
      const group = groups.get(episode.recipient);
      if (group) group.push(episode);
      else groups.set(episode.recipient, [episode]);
    }
    const recipients = [...groups.keys()];
    const start = (recipients.indexOf(this.lastRecipient ?? '') + 1) % (recipients.length || 1);
    const ordered = [...recipients.slice(start), ...recipients.slice(0, start)].map(id =>
      groups.get(id)!.sort((a, b) => this.priority(a, b)));
    const ready: Episode[] = [];
    for (let round = 0; ordered.some(group => group.length > round); round++) {
      for (const group of ordered) {
        const child = group[round];
        if (child) ready.push(child);
      }
    }
    return ready;
  }

  tick(): void {
    if (this.running) return;
    this.running = true;
    try {
      if (this.auditDue <= this.hooks.now()) this.retryAudits();
      for (const e of this.ready(this.hooks.now())) this.attempt(e);
    } finally {
      this.running = false;
      this.schedule();
    }
  }

  private attempt(e: Episode): void {
    if (!this.episodes.has(e.serial) || e.suspended) return;
    const time = this.hooks.now();
    const phase = e.lastSent === undefined ? 'first' : 'reminder';
    const age = Math.max(0, time - e.since);
    const due = this.deadline(e);
    try {
      const inserted = () => {
        e.lastSent = this.hooks.now();
        this.counts.maxLatenessMs = Math.max(this.counts.maxLatenessMs, e.lastSent - due);
        this.releaseBytes(e);
        e.retry = 0;
        e.outcome = undefined;
        this.lastRecipient = e.recipient;
      };
      const result = this.hooks.send(e, { episode: e.serial, kind: e.kind, phase, parentRevision: e.parentRevision }, age, inserted, this.reservedBytes(e));
      if (result === 'child-ended') {
        if (phase === 'first' && this.episodes.has(e.serial)) this.record(e, phase, age, result);
        this.close(e.serial);
      } else if (result === 'screen-pending') {
        this.releaseBytes(e);
        e.retry = time + 25;
        this.record(e, phase, age, 'screen-pending');
      }
    } catch (error) {
      if (!this.episodes.has(e.serial)) return;
      if (error instanceof MailboxByteLimitError) this.byteLimits.set(e, error);
      else this.releaseBytes(e);
      const code = error instanceof MailboxError ? error.code : 'send-failed';
      e.retry = code === 'messaging-disabled' || code === 'not-allowed' ? Infinity : time + 5000;
      this.record(e, phase, age, code);
    }
  }

  private record(e: Episode, phase: ParentNoticeMetadata['phase'], age: number, reason: string): void {
    if (e.outcome === reason) return;
    e.outcome = reason;
    if (reason === 'not-allowed' || reason === 'messaging-disabled') this.counts.refused++;
    else this.counts.deferred++;
    this.hooks.outcome(e, phase, age, reason);
  }

  auditDisposition(child: string, fields: Record<string, unknown>): void {
    const key = JSON.stringify([fields.episode, fields.recipient, fields.phase, fields.reason]);
    this.appendAudit(key, child, fields);
  }

  auditAcceptance(id: string, child: string, fields: Record<string, unknown>): void {
    this.appendAudit(id, child, fields);
  }

  private appendAudit(id: string, child: string, fields: Record<string, unknown>): void {
    try {
      this.hooks.audit(child, fields);
    } catch {
      const firstFault = this.pendingAudits.size === 0;
      this.pendingAudits.set(id, { child, fields });
      this.counts.pendingAudits = this.pendingAudits.size;
      this.auditDue = Math.min(this.auditDue, this.hooks.now() + 5000);
      this.schedule();
      if (firstFault) {
        try { this.hooks.auditFault(); } catch { /* The pending count also exposes the fault. */ }
      }
    }
  }

  private retryAudits(): void {
    for (const [id, record] of this.pendingAudits) {
      try { this.hooks.audit(record.child, record.fields); } catch { break; }
      this.pendingAudits.delete(id);
    }
    this.counts.pendingAudits = this.pendingAudits.size;
    this.auditDue = this.pendingAudits.size ? this.hooks.now() + 5000 : Infinity;
  }

  stop(): void {
    this.episodes.clear();
    this.byteLimits.clear();
    this.pendingAudits.clear();
    clearTimeout(this.timer);
  }
}
