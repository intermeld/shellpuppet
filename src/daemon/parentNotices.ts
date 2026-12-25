import { MailboxError, MailboxByteLimitError, type HeldMail, type HeldMailRow, type ParentNoticeMetadata, type PauseKind, type ReservedBytes, type WithdrawalReason } from '../core/mailbox.js';
import type { UnreadableReason } from '../core/nudge.js';

type Kind = PauseKind | 'transfer' | 'unreadable';
export interface NoticeFields {
  id: string;
  label: string | null;
  cwd: string;
  agent: string | null;
  kind: Kind;
  ageMs: number;
  options?: readonly string[];
  survey?: true;
  unreadableReason?: UnreadableReason;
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

function noticeAge(ageMs: number): string {
  const seconds = Math.floor(ageMs / 1000);
  return seconds > 0 && seconds < 60 ? String(seconds) + ' s' : String(Math.floor(seconds / 60)) + ' min';
}

function noticeFields(fields: Pick<NoticeFields, 'id' | 'label' | 'cwd' | 'agent'>): string[] {
  return [field(fields.id), field(fields.label), field(fields.cwd), field(fields.agent)];
}

const holdReasons: Record<HeldMail['reason'], string> = {
  'unconfirmed-own-line': 'the ShellPuppet nudge is still unconfirmed',
  'occupied-own-line': 'a ShellPuppet nudge still occupies the input box',
  'no-reader': 'there is no reader for this agent',
  'no-viewport': 'the screen could not be read',
  'input-box-not-found': 'the input box could not be found',
  'input-box-cursor-outside': 'the cursor is outside the input box and its idle status row',
  'not-painted': 'the screen has not painted',
  busy: 'the agent is busy',
  draft: 'the input box contains a draft',
  prompt: 'a prompt or dialog is showing',
  stalled: 'the agent is stalled',
  quiet: 'the input box has not settled',
  'recent-input': 'someone is using the input box',
  'side-panel-open': 'a side panel is open',
};

const checkHeldMail = 'Check the session manually and submit the nudge if needed. Press Enter on a ShellPuppet nudge line or ask the session to read its inbox.';

export function heldMailNoticeBody(fields: Pick<NoticeFields, 'id' | 'label' | 'cwd' | 'agent'>, hold: HeldMail): string {
  return ['Notice', ...noticeFields(fields), 'mail held ' + noticeAge(hold.ageMs),
    String(hold.count) + (hold.count === 1 ? ' message waiting' : ' messages waiting'), holdReasons[hold.reason],
    checkHeldMail].join(' | ');
}

export function heldMailSummary(rows: readonly HeldMailRow[], total: number, byteLimit: number): string {
  const action = total === 1 ? checkHeldMail : checkHeldMail.replace('the session manually', 'each session manually');
  const lines = rows.map(row => [field(row.id), field(row.name), 'mail held ' + noticeAge(row.ageMs),
    String(row.count) + (row.count === 1 ? ' message waiting' : ' messages waiting'), holdReasons[row.reason]].join(' | '));
  // A full inbox can still update its existing entry within the space it owns.
  while (lines.length) {
    const more = total - lines.length;
    const text = ['Notice | Held mail', ...lines, ...(more ? ['and ' + String(more) + ' more'] : []), action].join('\n');
    if (Buffer.byteLength(text) <= byteLimit) return text;
    lines.pop();
  }
  const first = rows[0]!;
  return [field(first.name), 'mail held ' + noticeAge(first.ageMs),
    String(first.count) + ' waiting', holdReasons[first.reason], ...(total > 1 ? ['and ' + String(total - 1) + ' more'] : []),
    'Check the session manually and submit the nudge if needed.'].join(' | ');
}

export function noticeBody(meta: ParentNoticeMetadata, fields: NoticeFields, recipient: string): string {
  const age = noticeAge(fields.ageMs);
  const title = meta.phase === 'handover' ? 'Handover' : meta.phase === 'first' ? 'Notice' : 'Reminder';
  const parts = [title, ...noticeFields(fields)];
  if (meta.phase === 'handover') parts.push('former parent ' + field(meta.former ?? null), 'parent ' + field(recipient));
  if (fields.kind === 'unsent') parts.push('unsent text for ' + age, 'Check the input box.');
  else if (fields.kind !== 'transfer') parts.push(fields.kind, (fields.kind === 'stalled' ? 'stalled ' : 'waiting ') + age);
  if (fields.kind === 'unreadable') parts.push(fields.unreadableReason === 'no-reader'
    ? 'the session has no reader for its agent' : fields.unreadableReason === 'no-viewport'
      ? 'the session screen could not be read' : fields.unreadableReason === 'input-box-cursor-outside'
        ? 'the cursor is outside the session input box and its idle status row'
        : 'the session input box could not be found');
  if (fields.survey) parts.push('Antigravity feedback survey');
  if (fields.options?.length) {
    const labels = JSON.stringify(fields.options.map(field));
    if (Buffer.byteLength(labels) <= 2048) parts.push('options ' + labels);
  }
  return parts.join(' | ');
}

interface Episode {
  child: string;
  recipient: string | null;
  parentRevision: number;
  serial: number;
  kind: Kind;
  options?: readonly string[];
  survey?: true;
  unreadableReason?: UnreadableReason;
  since: number;
  originalTime: number;
  openedAt: number;
  lastSent?: number;
  retry: number;
  suspended: boolean;
  outcome?: string;
  transfer?: { former: string | null; requestId: string };
}

export class ParentNotices {
  private readonly episodes = new Map<number, Episode>();
  private readonly handovers = new Map<string, Episode>();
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
    auditFault(failure?: Record<string, unknown>): void;
    refreshPause(child: string): void;
    withdraw(child: string, recipient: string, reason: WithdrawalReason, episode?: number): void;
    send(episode: Readonly<Episode & { recipient: string }>, meta: ParentNoticeMetadata, age: number, inserted: () => void, reserved?: ReservedBytes): boolean | 'screen-pending' | 'child-ended';
    outcome(episode: Readonly<Episode>, phase: ParentNoticeMetadata['phase'], age: number, reason: string): void;
  }) {}

  open(episode: Omit<Episode, 'suspended' | 'retry' | 'openedAt'>): void {
    if (this.episodes.has(episode.serial)) return;
    for (const old of this.episodes.values()) {
      if (old.child === episode.child && !old.transfer &&
        (old.kind === 'unreadable') === (episode.kind === 'unreadable')) this.close(old.serial, 'episode-replaced');
    }
    const added: Episode = { ...episode, openedAt: this.hooks.now(), suspended: false, retry: 0 };
    this.episodes.set(episode.serial, added);
    // Reconciliation can discover a replacement while admitting the old episode.
    if (this.running) this.attempt(added);
    else this.tick();
  }

  transfer(link: { child: string; recipient: string; parentRevision: number; serial: number;
    former: string | null; requestId: string; originalTime: number }): void {
    const { child, recipient, parentRevision, serial, former, requestId, originalTime } = link;
    if (former) this.hooks.withdraw(child, former, 'parent-changed');
    const previous = this.handovers.get(child);
    if (previous) {
      this.record(previous, 'handover', Math.max(0, this.hooks.now() - previous.since), 'superseded');
      this.close(previous.serial);
    }
    for (const pause of this.episodes.values()) {
      if (pause.child !== child) continue;
      this.releaseBytes(pause);
      pause.recipient = recipient;
      pause.parentRevision = parentRevision;
      pause.retry = 0;
      pause.outcome = undefined;
    }
    const since = this.hooks.now();
    const intent: Episode = { child, recipient, parentRevision, serial, originalTime, since,
      openedAt: since, kind: 'transfer', suspended: false, retry: 0, transfer: { former, requestId } };
    this.episodes.set(serial, intent);
    this.handovers.set(child, intent);
    this.tick();
  }

  suspend(serial: number, suspended: boolean): void {
    const episode = this.episodes.get(serial);
    if (!episode || episode.suspended === suspended) return;
    episode.suspended = suspended;
    if (suspended) this.releaseBytes(episode);
    this.tick();
  }

  close(serial: number, reason: WithdrawalReason = 'pause-ended'): void {
    const e = this.episodes.get(serial);
    if (!e) return;
    this.releaseBytes(e);
    this.episodes.delete(serial);
    if (e.transfer) this.handovers.delete(e.child);
    else if (e.recipient) this.hooks.withdraw(e.child, e.recipient, reason, serial);
    this.schedule();
  }

  end(id: string): void {
    for (const [serial, episode] of this.episodes) {
      if (episode.child !== id && episode.recipient !== id) continue;
      this.releaseBytes(episode);
      if (episode.recipient === id && (episode.lastSent === undefined || this.due(episode) <= this.hooks.now())) {
        this.record(episode, episode.transfer ? 'handover' : episode.lastSent === undefined ? 'first' : 'reminder',
          Math.max(0, this.hooks.now() - episode.since), 'no-live-parent');
      }
      if (episode.child === id && episode.transfer) {
        this.record(episode, 'handover', Math.max(0, this.hooks.now() - episode.since), 'child-ended');
      }
      if (episode.child === id || episode.transfer) this.close(serial, 'child-ended');
      else {
        // A later adoption inherits both the pause age and its reminder deadline.
        episode.recipient = null;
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
    if (!e.recipient || e.suspended || (!e.transfer && this.handovers.has(e.child))) return Infinity;
    return Math.max(e.retry, this.deadline(e));
  }

  private deadline(e: Episode): number {
    if (e.kind === 'unsent' && e.lastSent !== undefined) return Infinity;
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
      if (!episode.recipient || this.due(episode) > now) continue;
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
    if (this.episodes.get(e.serial) !== e || this.due(e) > this.hooks.now()) return;
    const time = this.hooks.now();
    const phase = e.transfer ? 'handover' : e.lastSent === undefined ? 'first' : 'reminder';
    let age = Math.max(0, time - e.since);
    const due = this.deadline(e);
    let content = e;
    try {
      if (e.transfer) {
        this.hooks.refreshPause(e.child);
        for (const pause of this.episodes.values()) {
          if (pause.child !== e.child || pause.transfer || pause.suspended) continue;
          content = pause;
          if (pause.kind === 'stalled') break;
        }
        age = Math.max(0, time - content.since);
      }
      const inserted = () => {
        e.lastSent = this.hooks.now();
        if (e.transfer) {
          if (content !== e && (content.lastSent === undefined || this.deadline(content) <= e.lastSent)) {
            content.lastSent = e.lastSent;
          }
          this.close(e.serial);
        }
        this.counts.maxLatenessMs = Math.max(this.counts.maxLatenessMs, e.lastSent - due);
        this.releaseBytes(e);
        e.retry = 0;
        e.outcome = undefined;
        this.lastRecipient = e.recipient ?? undefined;
      };
      const meta: ParentNoticeMetadata = { phase, parentRevision: e.parentRevision,
        ...(e.transfer ? { former: e.transfer.former } : {}),
        ...(content.kind === 'transfer' ? {} : { episode: content.serial, kind: content.kind }) };
      if (content.recipient === null) return;
      const result = this.hooks.send({ ...content, recipient: content.recipient, transfer: e.transfer },
        meta, age, inserted, this.reservedBytes(e));
      if (result === 'child-ended') {
        if (phase !== 'reminder' && this.episodes.has(e.serial)) this.record(e, phase, age, result, content);
        this.close(e.serial, 'child-ended');
      } else if (result === 'screen-pending') {
        this.releaseBytes(e);
        e.retry = time + 25;
        this.record(e, phase, age, 'screen-pending', content);
      }
    } catch (error) {
      if (!this.episodes.has(e.serial)) return;
      if (error instanceof MailboxByteLimitError) this.byteLimits.set(e, error);
      else this.releaseBytes(e);
      const code = error instanceof MailboxError ? error.code : 'send-failed';
      e.retry = code === 'messaging-disabled' || code === 'not-allowed' ? Infinity : time + 5000;
      this.record(e, phase, age, code, content);
    }
  }

  private record(e: Episode, phase: ParentNoticeMetadata['phase'], age: number, reason: string, content = e): void {
    if (e.outcome === reason) return;
    e.outcome = reason;
    if (reason === 'not-allowed' || reason === 'messaging-disabled') this.counts.refused++;
    else this.counts.deferred++;
    this.hooks.outcome(content === e ? e : { ...content, transfer: e.transfer }, phase, age, reason);
  }

  auditDisposition(child: string, fields: Record<string, unknown>): void {
    const key = JSON.stringify([child, fields.episode, fields.parentRevision, fields.recipient, fields.phase, fields.reason, fields.messageId]);
    this.appendAudit(key, child, fields);
  }

  collectMailIds(held: Set<string>): void {
    for (const { fields } of this.pendingAudits.values()) {
      if (typeof fields.messageId === 'string') held.add(fields.messageId);
    }
  }

  auditMessage(id: string, child: string, fields: Record<string, unknown> & { outcome: 'accepted' | 'withdrawn' }): void {
    this.appendAudit(id + '/' + fields.outcome, child, { ...fields, messageId: id });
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

  private retryAudits(stopping = false): void {
    for (const [id, record] of this.pendingAudits) {
      try {
        this.hooks.audit(record.child, record.fields);
      } catch (error) {
        if (!stopping) break;
        const { messageId, reason, outcome, instance } = record.fields;
        try {
          this.hooks.auditFault({ child: record.child, instance, messageId, reason, outcome, error: String(error) });
        } catch { /* Continue the final pass even if the logger also fails. */ }
      }
      this.pendingAudits.delete(id);
    }
    this.counts.pendingAudits = this.pendingAudits.size;
    this.auditDue = this.pendingAudits.size ? this.hooks.now() + 5000 : Infinity;
  }

  stop(): void {
    this.episodes.clear();
    this.handovers.clear();
    this.byteLimits.clear();
    clearTimeout(this.timer);
    this.retryAudits(true);
  }
}
