/**
 * The mailbox: messages between sessions, held by the daemon in memory
 * (design §2.5).
 *
 * The rules this module owns:
 * - A message is bound to the recipient INSTANCE that held the name when it
 *   was sent. If that participant ends before reading, the message becomes
 *   `not-delivered`. Explicit replacement of a live claim carries unread peer mail.
 * - Unread mail can become read or not-delivered. A resolved parent notice
 *   becomes withdrawn and remains available in bounded history.
 * - One message holds at most 16 KiB of UTF-8 text. Each recipient holds at
 *   most 200 messages and 1 MiB of text; when a send would pass those, the
 *   oldest read or withdrawn entries are dropped to make room, unread peers are never
 *   dropped, and a send that still does not fit is refused.
 * - Everything lives in memory: a daemon restart clears the mailbox.
 *
 * The message TEXT never leaves through events. The wiring forwards events to
 * the session feed and the dashboard; the text is read only through `inbox`,
 * `waitForMessage`, `outbox` and `log`, which exist for the participants and the local owner.
 *
 * This module knows nothing about sessions or the daemon: it never imports
 * them. Everything it needs arrives as constructor dependencies, so the wiring
 * decides what "parent" means and whether messaging is switched on at all.
 *
 * Pure in-memory logic, no I/O, nothing written to stdout or stderr.
 */

import { EventEmitter } from 'node:events';
import { Buffer } from 'node:buffer';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { NUDGE_QUIET_MS, OCCUPIED_OWN_LINE, UNCONFIRMED_OWN_LINE, unreadableInput } from './nudge.js';

/** A participant name: 1 to 40 letters, digits, dots, underscores or hyphens. */
export const NAME_PATTERN = /^[A-Za-z0-9._-]{1,40}$/;

export function claimRecoveryCommand(name: string): string {
  return name.startsWith('-') ? `msg claim --replace --name=${name}` : `msg claim ${name} --replace`;
}

/** The most text one message may hold, in UTF-8 bytes. */
export const MAX_MESSAGE_BYTES = 16 * 1024;
/** The most messages one recipient may hold. */
export const MAX_INBOX_MESSAGES = 200;
/** The most text one recipient may hold, in UTF-8 bytes. */
export const MAX_INBOX_BYTES = 1024 * 1024;
/** The maximum retained history across the daemon. */
export const MAX_MAILBOX_MESSAGES = 2_000;
export const MAX_MAILBOX_BYTES = 8 * 1024 * 1024;
export const MAX_OUTBOX_TOMBSTONES = 200;
const CLAIM_ID_PATTERN = /^claim_[a-f0-9]{32}$/;
const DUMMY_CLAIM_DIGEST = '0'.repeat(64);
const NUDGE_HOLD_REPEAT_MS = 5 * 60_000;
const SIDE_PANEL_HOLD_MS = 15 * 60_000;

// ---------------------------------------------------------------------- types

export type ParticipantKind = 'session' | 'claim';

/** A participant as the mailbox hands it back: who it is, and the name it holds. */
export interface ParticipantRef {
  kind: ParticipantKind;
  id: string;
  name: string;
  role?: 'chair' | 'delegate';
}

/** A daemon session joining the name registry. */
export interface SessionRegistration {
  kind: 'session';
  id: string;
  name: string;
  role?: 'chair' | 'delegate';
}

export type MessageState = 'waiting' | 'nudged' | 'read' | 'not-delivered' | 'withdrawn';

export type WithdrawalReason = 'pause-ended' | 'episode-replaced' | 'reminder-replaced' |
  'child-ended' | 'parent-ended' | 'parent-changed' | 'daemon-stopped' | 'hold-cleared' | 'not-allowed' | 'messaging-disabled';

function unread(state: MessageState): boolean {
  return state === 'waiting' || state === 'nudged';
}

export type PauseKind = 'permission' | 'prompt' | 'stalled' | 'unsent';

// An input condition or an expired submission can warrant a manual check.
function inputHold(reason: string) {
  if (unreadableInput(reason)) return reason;
  switch (reason) {
    case 'unpainted': case 'not-painted': return 'not-painted';
    case 'unknown-composer': return 'input-box-not-found';
    case OCCUPIED_OWN_LINE: case UNCONFIRMED_OWN_LINE: return reason;
    case 'busy': case 'draft': case 'prompt': case 'stalled': case 'quiet': case 'recent-input':
    case 'side-panel-open': return reason;
    default: return undefined;
  }
}

export interface HeldMail {
  reason: NonNullable<ReturnType<typeof inputHold>>;
  ageMs: number;
  count: number;
  oldestSender?: ParticipantRef;
}

export interface HeldMailRow {
  id: string;
  name: string;
  reason: HeldMail['reason'];
  ageMs: number;
  count: number;
}

export const HELD_MAIL_ROW_LIMIT = 8;
type HeldMailFormatter = (rows: readonly HeldMailRow[], total: number, byteLimit: number) => string;

interface HeldMailAdmission {
  notice: ParentNoticeMetadata;
  format: HeldMailFormatter;
  beforeInsert: (time: number) => void;
  inserted: (id: string, bytes: number) => void;
}

export interface ParentNoticeMetadata {
  episode?: number;
  kind?: PauseKind | 'mail-held' | 'unreadable';
  heldCount?: number;
  phase: 'first' | 'reminder' | 'handover';
  former?: string | null;
  parentRevision: number;
}

/** A message as a reader sees it: everything, text included. */
export interface MailboxEntry {
  withdrawalReason?: WithdrawalReason;
  notice?: ParentNoticeMetadata;
  id: string;
  from: ParticipantRef;
  to: { id: string; name: string };
  /** Epoch milliseconds, from the clock the mailbox was built with. */
  time: number;
  text: string;
  state: MessageState;
}

/** Owner-only metadata projection. It never contains message text. */
export interface UnreadAgeEntry {
  id: string;
  from: { id: string; name: string };
  to: { id: string; name: string };
  state: 'waiting' | 'nudged';
  sentAt: number;
  ageMs: number;
}

/** What `send` hands back: the id, the recipient instance and the state now. */
export interface SendResult {
  id: string;
  to: { id: string; name: string };
  state: MessageState;
}

/** The `message` event. The text is deliberately absent. */
export interface MailboxMessageEvent {
  id: string;
  from: ParticipantRef;
  to: { id: string; name: string };
  state: MessageState;
}

/** The `state` event: a message moved between states. */
export interface MailboxStateEvent {
  withdrawalReason?: WithdrawalReason;
  /** The text of an unread summary changed in place. */
  updated?: true;
  id: string;
  state: MessageState;
}

export type MailboxErrorCode =
  | 'invalid-name'
  | 'duplicate-name'
  | 'duplicate-id'
  | 'messaging-disabled'
  | 'unknown-sender'
  | 'unknown-name'
  | 'not-allowed'
  | 'empty-text'
  | 'text-too-large'
  | 'mailbox-full';

/** Every refusal the mailbox makes, with a code the wiring can map to a status. */
export class MailboxError extends Error {
  readonly code: MailboxErrorCode;

  constructor(code: MailboxErrorCode, message: string, readonly hint?: string) {
    super(message);
    this.name = 'MailboxError';
    this.code = code;
  }
}

export type MailboxByteScope = 'inbox' | 'global';
export type ReservedBytes = Partial<Record<MailboxByteScope, number>>;

/** A notice that cannot fit after reclaiming all readable mail. */
export class MailboxByteLimitError extends MailboxError {
  constructor(readonly scope: MailboxByteScope, readonly bytes: number, message: string) {
    super('mailbox-full', message);
  }
}

/** Who may message whom. Refuses everything when none is injected. */
export type MessagingPolicy = (from: ParticipantRef, to: ParticipantRef) => boolean;

export interface MailboxDeps {
  onHeldMail?: (session: string, hold: HeldMail) => void;
  onHeldMailDecision?: (child: string, fields: Record<string, unknown>) => void;
  monotonicNow?: () => number;
  onWithdraw?: (record: ParentNoticeMetadata & {
    messageId: string; child: string; recipient: string; reason: WithdrawalReason;
  }) => void;
  claimConnected?: (id: string) => boolean;
  /** Whether the configuration switches messaging on. */
  enabled: boolean;
  policy?: MessagingPolicy;
  /** The clock behind message times. Defaults to the wall clock. */
  now?: () => number;
  reservedNames?: ReadonlySet<string>;
  claimIdleMinutes?: number;
}

// ------------------------------------------------------------------ internals

export interface SavedClaim {
  id: string;
  name: string;
  digest: string;
  lastActivity: number;
}

interface InputHold {
  reason: HeldMail['reason'];
  since: number;
  order: number;
  noticeOnly: boolean;
  reported: boolean;
  recipient?: string;
  retryAt?: number;
}

interface HeldMailMember {
  child: ParticipantRecord;
  hold: InputHold;
  notice: ParentNoticeMetadata;
}

interface HeldMailGroup {
  members: Map<string, HeldMailMember>;
  open?: StoredMessage;
  lastOpened: number;
  /** Includes holds observed before the read even on the same clock tick. */
  readThrough: number;
  format: HeldMailFormatter;
}

function detachHeldMember(group: HeldMailGroup, member: HeldMailMember): void {
  group.members.delete(member.child.id);
  delete member.hold.recipient;
  delete member.hold.retryAt;
}

interface ParticipantRecord {
  inputHold?: InputHold;
  heldMail?: HeldMailGroup;
  unknownComposerSince?: number;
  kind: ParticipantKind;
  id: string;
  name: string;
  role?: 'chair' | 'delegate';
  lastActivity?: number;
  generation: number;
  /** Claims only: the SHA-256 digest of the secret. */
  digest?: string;
}

type Route = 'typed' | 'channel';
interface ReminderDue {
  at: number;
  final: boolean;
  route: Route;
}

interface StoredMessage {
  /** The representative child's own view excludes other children's holds. */
  senderText?: string;
  /** Released idle submissions stay in the inbox and have exhausted their automatic nudge. */
  nudgeOwner?: 'typed' | 'channel' | 'released';
  withdrawalReason?: WithdrawalReason;
  notice?: ParentNoticeMetadata;
  lastNudgeHold?: { reason: string; at: number };
  id: string;
  /** Send order, monotonic for the life of the module. */
  order: bigint;
  from: ParticipantRef;
  fromGeneration: number;
  toId: string;
  toName: string;
  time: number;
  text: string;
  /** UTF-8 bytes charged to the mailbox. An unread summary keeps its space for later row updates. */
  bytes: number;
  state: MessageState;
}

interface Waiter {
  readerId: string;
  heldId?: string;
  from?: string;
  settle: (message: StoredMessage | undefined) => void;
}

function claimDigest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

// ------------------------------------------------------------------- the mailbox

export class Mailbox extends EventEmitter {
  private enabled: boolean;
  private policy: MessagingPolicy;
  private readonly now: () => number;
  private reservedNames: ReadonlySet<string>;
  private claimIdleMs: number;
  private readonly claimConnected?: (id: string) => boolean;

  private readonly participants = new Map<string, ParticipantRecord>();
  private readonly pendingNames = new Map<string, string>();
  private readonly byName = new Map<string, string>();
  private messages: StoredMessage[] = [];
  private readonly reminders = new WeakMap<StoredMessage, ReminderDue>();
  private readonly waiters = new Set<Waiter>();
  private order = 0n;
  private allocateId?: () => string;
  private readonly publishing = new Set<readonly { id: string }[]>();
  private generation = 0;
  private holdOrder = 0;

  constructor(private readonly deps: MailboxDeps) {
    super();
    this.claimConnected = deps.claimConnected;
    this.enabled = deps.enabled;
    // An absent policy refuses everything: the safe default.
    this.policy = deps.policy ?? (() => false);
    this.now = deps.now ?? Date.now;
    this.reservedNames = deps.reservedNames ?? new Set();
    this.claimIdleMs = (deps.claimIdleMinutes ?? 30) * 60_000;
  }

  /** Installed before the daemon listens. Standalone mailboxes use their local order. */
  useIdAllocator(allocate: () => string): void { this.allocateId = allocate; }

  heldMessageIds(): Set<string> {
    const held = new Set(this.messages.map(message => message.id));
    for (const batch of this.publishing) for (const message of batch) held.add(message.id);
    for (const waiter of this.waiters) if (waiter.heldId) held.add(waiter.heldId);
    return held;
  }

  /** A subscriber can re-enter the mailbox and evict an entry during publication. */
  private publish<T>(batch: readonly { id: string }[], notify: () => T): T {
    this.publishing.add(batch);
    try { return notify(); } finally { this.publishing.delete(batch); }
  }

  configure(enabled: boolean, policy: MessagingPolicy, reservedNames: ReadonlySet<string>, claimIdleMinutes?: number): void {
    if (claimIdleMinutes !== undefined) this.claimIdleMs = claimIdleMinutes * 60_000;
    this.enabled = enabled;
    this.policy = policy;
    this.reservedNames = reservedNames;
  }

  /** Keep recent tombstones per sender, then enforce the daemon-wide budget. */
  private trimHistory(): void {
    const tombstones = new Map<number, number>();
    for (let index = this.messages.length - 1; index >= 0; index--) {
      const message = this.messages[index];
      if (message?.state !== 'not-delivered') continue;
      const count = (tombstones.get(message.fromGeneration) ?? 0) + 1;
      tombstones.set(message.fromGeneration, count);
      if (count > MAX_OUTBOX_TOMBSTONES) this.messages.splice(index, 1);
    }
    let bytes = this.messages.reduce((sum, message) => sum + message.bytes, 0);
    for (const state of ['not-delivered', 'withdrawn', 'read'] as const) {
      for (let index = 0; index < this.messages.length &&
        (this.messages.length > MAX_MAILBOX_MESSAGES || bytes > MAX_MAILBOX_BYTES);) {
        const message = this.messages[index];
        if (message?.state === state) {
          bytes -= message.bytes;
          this.messages.splice(index, 1);
        } else index++;
      }
    }
  }

  override on(event: 'message', listener: (event: MailboxMessageEvent) => void): this;
  override on(event: 'state', listener: (event: MailboxStateEvent) => void): this;
  override on(event: string, listener: (...args: unknown[]) => void): this;
  override on(event: string, listener: (event: never) => void): this {
    return super.on(event, listener as unknown as (...args: unknown[]) => void);
  }

  // ------------------------------------------------------------ the name registry

  /**
   * Join the name registry under a name unique among live participants.
   * Frees nothing else: the id must be new.
   */
  register(session: SessionRegistration): void {
    if (typeof session.id !== 'string' || session.id === '') {
      throw new MailboxError('duplicate-id', 'A participant id must be a non-empty string.');
    }
    if (CLAIM_ID_PATTERN.test(session.id) || this.participants.has(session.id)) {
      throw new MailboxError('duplicate-id', `A participant with the id "${session.id}" is already live.`);
    }
    const admitted = this.pendingNames.get(session.name) === session.id;
    this.checkName(session.name, session.id);
    if (!admitted && this.reservedNames.has(session.name)) throw new MailboxError('invalid-name', `The name "${session.name}" is reserved for an outside claim.`);
    this.participants.set(session.id, { kind: 'session', id: session.id, name: session.name, role: session.role ?? 'delegate', generation: ++this.generation });
    this.byName.set(session.name, session.id);
  }

  /** Hold a name across native startup without publishing a participant. */
  reserveSessionName(name: string, id: string): () => void {
    this.checkName(name);
    this.pendingNames.set(name, id);
    return () => { if (this.pendingNames.get(name) === id) this.pendingNames.delete(name); };
  }

  nameTaken(name: string): boolean { return this.byName.has(name) || this.pendingNames.has(name) || this.reservedNames.has(name); }

  sessionIdByName(name: string): string | undefined {
    const id = this.byName.get(name);
    return id !== undefined && this.participants.get(id)?.kind === 'session' ? id : undefined;
  }

  participant(id: string): ParticipantRef | undefined {
    const record = this.participants.get(id);
    return record === undefined ? undefined : { kind: record.kind, id: record.id, name: record.name, ...(record.role === 'chair' ? { role: record.role } : {}) };
  }

  rename(id: string, name: string): void {
    const record = this.participants.get(id);
    if (record?.kind !== 'session') throw new MailboxError('unknown-sender', 'The session has ended.');
    if (record.name === name) return;
    if (this.reservedNames.has(name)) throw new MailboxError('invalid-name', `The name "${name}" is reserved for an outside claim.`);
    this.checkName(name);
    this.byName.delete(record.name);
    record.name = name;
    this.byName.set(name, id);
  }

  claimExpired(id: string, now = this.now()): boolean {
    const record = this.participants.get(id);
    return record?.kind === 'claim' && now - (record.lastActivity ?? 0) >= this.claimIdleMs &&
      !this.claimConnected?.(id) && ![...this.waiters].some(waiter => waiter.readerId === id);
  }

  expiredClaims(): string[] {
    const lapsed: string[] = [];
    const now = this.now();
    for (const record of this.participants.values()) {
      if (this.claimExpired(record.id, now)) {
        lapsed.push(record.id);
      }
    }
    return lapsed;
  }

  lapseClaims(): string[] {
    const lapsed = this.expiredClaims();
    for (const id of lapsed) this.end(id);
    return lapsed;
  }

  touchClaim(id: string): void {
    const record = this.participants.get(id);
    if (record?.kind === 'claim') record.lastActivity = this.now();
  }

  private checkName(name: string, admittedId?: string): void {
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
      throw new MailboxError(
        'invalid-name',
        'A participant name is 1 to 40 characters of letters, digits, dots, underscores or hyphens.',
      );
    }
    const pending = this.pendingNames.get(name);
    if (this.byName.has(name) || (pending !== undefined && pending !== admittedId)) {
      throw new MailboxError('duplicate-name', `The name "${name}" is already held by a live participant.`);
    }
  }

  private newClaimId(): string {
    return `claim_${randomBytes(16).toString('hex')}`;
  }

  /** Issue a proof, carrying unread mail only when replacing a live outside claim. */
  claim(name: string, options: {
    replace?: boolean;
    beforeCommit?: (next: SavedClaim, previousId?: string) => void;
  } = {}) {
    if (typeof name === 'string' && /^s[0-9]+$/.test(name)) {
      throw new MailboxError('invalid-name', 'Session id names are reserved for sessions.');
    }
    const previousId = this.byName.get(name);
    if (previousId === undefined) {
      this.checkName(name);
    } else {
      const previous = this.participants.get(previousId)!;
      if (previous.kind === 'session' || !options.replace) {
        const hint = previous.kind === 'session' ? 'That participant name is unavailable.' :
          `Recover it with ${claimRecoveryCommand(name)} or replace: true on session_claim.`;
        throw new MailboxError('duplicate-name', `The name "${name}" is already held by a live participant.`, hint);
      }
    }
    let claimId: string;
    do {
      claimId = this.newClaimId();
    } while (this.participants.has(claimId));
    const secret = randomBytes(32).toString('base64url');
    const next = { id: claimId, name, digest: claimDigest(secret), lastActivity: this.now() };
    // Finish required writes before retiring the old reader or changing delivery.
    options.beforeCommit?.(next, previousId);
    if (previousId !== undefined) {
      for (const message of this.unreadFor(previousId)) {
        if (!message.notice) message.toId = claimId;
      }
      this.end(previousId);
    }
    this.participants.set(claimId, { ...next, kind: 'claim', generation: ++this.generation });
    this.byName.set(name, claimId);
    return { claimId, secret, previousId };
  }

  savedClaims(granted: readonly string[]) {
    const waiting = new Set([...this.waiters].map(waiter => waiter.readerId));
    const now = this.now();
    return [...this.participants.values()]
      .filter(p => p.kind === 'claim' && granted.includes(p.name))
      .map(({ id, name, digest, lastActivity }) => ({ id, name, digest, lastActivity: waiting.has(id) || this.claimConnected?.(id) ? now : lastActivity }));
  }

  restoreClaims(rows: unknown, granted: readonly string[]): number {
    if (!Array.isArray(rows)) return 0;
    let count = 0;
    for (const value of rows.slice(0, 64) as unknown[]) {
      if (typeof value !== 'object' || value === null) continue;
      const row = value as Record<string, unknown>;
      if (typeof row['name'] !== 'string' || !granted.includes(row['name']) || !NAME_PATTERN.test(row['name']) ||
        typeof row['id'] !== 'string' || !CLAIM_ID_PATTERN.test(row['id']) ||
        typeof row['digest'] !== 'string' || !/^[a-f0-9]{64}$/.test(row['digest']) ||
        typeof row['lastActivity'] !== 'number' || !Number.isFinite(row['lastActivity']) || this.now() - row['lastActivity'] >= this.claimIdleMs ||
        this.participants.has(row['id']) || this.byName.has(row['name'])) continue;
      this.participants.set(row['id'], { kind: 'claim', id: row['id'], name: row['name'],
        digest: row['digest'], lastActivity: row['lastActivity'], generation: ++this.generation });
      this.byName.set(row['name'], row['id']);
      count++;
    }
    return count;
  }

  private compareSecrets(secret: string, digest: string): boolean {
    return timingSafeEqual(Buffer.from(claimDigest(secret)), Buffer.from(digest));
  }

  /** Marked requests can authenticate a proof without refreshing its idle deadline. */
  verifyClaim(claimId: string, secret: string, refresh = true): boolean {
    const record = this.participants.get(claimId);
    const matched = this.compareSecrets(typeof secret === 'string' ? secret : '', record?.digest ?? DUMMY_CLAIM_DIGEST);
    if (record?.kind === 'claim' && typeof secret === 'string' && matched) {
      if (refresh) record.lastActivity = this.now();
      return true;
    }
    return false;
  }

  /** End a claim. The name is freed and its unread messages are not delivered. */
  release(claimId: string): void {
    this.end(claimId);
  }

  /**
   * End a participant: the name is freed, unread messages to it become
   * `not-delivered`, and anyone waiting on its inbox is woken with nothing.
   */
  end(participantId: string): void {
    const record = this.participants.get(participantId);
    if (record === undefined) return;
    this.removeHeldMember(participantId, record.inputHold?.recipient, 'child-ended');
    if (record.heldMail) {
      for (const { hold } of record.heldMail.members.values()) delete hold.recipient;
      delete record.heldMail;
    }
    const changed: StoredMessage[] = [];
    for (const message of this.messages) {
      if (!unread(message.state)) continue;
      if (message.notice && (message.from.id === participantId || message.toId === participantId)) {
        message.state = 'withdrawn';
        message.withdrawalReason = message.from.id === participantId ? 'child-ended' : 'parent-ended';
      } else if (message.toId === participantId) {
        message.state = 'not-delivered';
      } else continue;
      changed.push(message);
    }
    for (let index = this.messages.length - 1; index >= 0; index--) {
      const message = this.messages[index];
      if (message?.toId === participantId && message.state === 'read') this.messages.splice(index, 1);
    }
    for (const waiter of [...this.waiters]) {
      if (waiter.readerId === participantId) waiter.settle(undefined);
    }
    this.participants.delete(participantId);
    if (this.byName.get(record.name) === participantId) this.byName.delete(record.name);
    this.trimHistory();
    this.publish(changed, () => { for (const message of changed) this.publishDisposition(message); });
  }

  // ------------------------------------------------------------------ sending

  withdrawNotices(reason: WithdrawalReason, match: { child?: string; recipient?: string; episode?: number; kind?: ParentNoticeMetadata['kind'] }): void {
    if (match.child && (!match.kind || match.kind === 'mail-held')) {
      const recipient = this.participants.get(match.child)?.inputHold?.recipient;
      if (!match.recipient || recipient === match.recipient) this.removeHeldMember(match.child, recipient, reason, match.episode);
    }
    const changed: StoredMessage[] = [];
    for (const message of this.messages) {
      if (message.notice && unread(message.state) &&
        (match.kind === undefined || message.notice.kind === match.kind) &&
        (match.child === undefined || message.from.id === match.child) &&
        (match.recipient === undefined || message.toId === match.recipient) &&
        (match.episode === undefined || message.notice.episode === match.episode)) {
        message.state = 'withdrawn';
        message.withdrawalReason = reason;
        changed.push(message);
      }
    }
    this.publish(changed, () => { for (const message of changed) this.publishDisposition(message); });
  }

  private publishDisposition(message: StoredMessage, updated = false): void {
    const { id, state, withdrawalReason } = message;
    if (message.senderText !== undefined && !unread(state)) message.bytes = Buffer.byteLength(message.text);
    const group = this.participants.get(message.toId)?.heldMail;
    if (group?.open === message && state === 'withdrawn') delete group.open;
    this.clearSettledHold(message.toId);
    if (message.notice && withdrawalReason) this.deps.onWithdraw?.({
      ...message.notice, messageId: id, child: message.from.id, recipient: message.toId, reason: withdrawalReason,
    });
    const event = { id, state, ...(withdrawalReason && { withdrawalReason }), ...(updated && { updated: true }) };
    for (const listener of this.rawListeners('state')) {
      try { listener.call(this, event); } catch { /* Event subscribers are independent. */ }
    }
  }

  private route(fromId: string, toName: string, recipient?: string) {
    const from = this.participants.get(fromId);
    if (from === undefined) {
      throw new MailboxError('unknown-sender',
        typeof fromId === 'string' && NAME_PATTERN.test(fromId)
          ? `No live participant has the id "${fromId}".` : 'No live participant has that id.');
    }
    if (!this.enabled) {
      throw new MailboxError('messaging-disabled', 'Messaging is switched off in the daemon configuration.');
    }
    const toId = this.byName.get(toName);
    const to = toId === undefined ? undefined : this.participants.get(toId);
    if (to === undefined || (recipient !== undefined && recipient !== to.id)) {
      throw new MailboxError('unknown-name',
        typeof toName === 'string' && NAME_PATTERN.test(toName)
          ? `No live participant is named "${toName}".` : 'No live participant has that name.');
    }
    if (!this.policy(from, to)) {
      throw new MailboxError(
        'not-allowed',
        `Messages from ${from.name} to ${to.name} are not allowed by messaging.allow.`,
      );
    }
    return { from, to };
  }

  /** One inbox entry and one wake-up per recipient, even if more children join before the read. */
  sendHeldMail(fromId: string, recipient: ParticipantRef, text: string, admission: HeldMailAdmission): void {
    const { notice, format, beforeInsert, inserted } = admission;
    const { from, to } = this.route(fromId, recipient.name, recipient.id);
    beforeInsert(this.now());
    const hold = from.inputHold;
    if (!hold) return;
    const group: HeldMailGroup = to.heldMail ??= { members: new Map(), lastOpened: -Infinity, readThrough: 0, format };
    const now = this.deps.monotonicNow?.() ?? this.now();
    hold.recipient = to.id;
    group.members.set(fromId, { child: from, hold, notice });
    const decide = (outcome: string, reason: string, messageId?: string) =>
      this.deps.onHeldMailDecision?.(fromId, { ...notice, recipient: to.id, outcome, reason, messageId,
        ageMs: now - hold.since, holdReason: hold.reason });
    const open = group.open;
    if (open) {
      return this.publish([open], () => {
        this.refreshHeldNotice(to);
        decide('coalesced', 'unread-notice', open.id);
        if (group.open === open) {
          this.publishDisposition(open, true);
          this.wake(open);
        }
      });
    }
    if (hold.order <= group.readThrough) return decide('skipped', 'hold-predates-read');
    if (now - group.lastOpened < NUDGE_HOLD_REPEAT_MS) {
      hold.retryAt = group.lastOpened + NUDGE_HOLD_REPEAT_MS;
      return decide('skipped', 'recipient-interval');
    }
    try {
      this.send(fromId, to.name, text, undefined, { notice, recipient: to.id, beforeInsert, inserted: id => {
        const message = this.messages.find(m => m.id === id)!;
        group.open = message;
        group.lastOpened = this.deps.monotonicNow?.() ?? this.now();
        for (const member of group.members.values()) delete member.hold.retryAt;
        this.refreshHeldNotice(to);
        inserted(id, Buffer.byteLength(message.text));
        for (const member of group.members.values()) {
          if (member.child.id !== fromId) this.deps.onHeldMailDecision?.(member.child.id, { ...member.notice,
            recipient: to.id, messageId: id, outcome: 'coalesced', reason: 'existing-hold' });
        }
      } });
    } catch (error) {
      group.members.delete(fromId);
      delete hold.recipient;
      throw error;
    }
  }

  private removeHeldMember(id: string, recipient: string | undefined, reason: WithdrawalReason, episode?: number): void {
    const to = recipient === undefined ? undefined : this.participants.get(recipient);
    const group = to?.heldMail;
    const member = group?.members.get(id);
    if (!to || !group || !member || (episode !== undefined && member.notice.episode !== episode)) return;
    detachHeldMember(group, member);
    const message = group.open;
    if (!message) return;
    this.publish([message], () => {
      if (group.members.size) {
        this.refreshHeldNotice(to);
        this.deps.onHeldMailDecision?.(id, { ...member.notice, recipient, messageId: message.id, outcome: 'coalesced', reason });
        if (group.open === message) this.publishDisposition(message, true);
      } else {
        delete group.open;
        message.state = 'withdrawn';
        message.withdrawalReason = reason;
        this.publishDisposition(message);
      }
    });
  }

  private refreshHeldNotice(to: ParticipantRecord, notifyRemoval = false): void {
    const group = to.heldMail;
    const message = group?.open;
    if (!group || !message) return;
    const revoked: HeldMailMember[] = [];
    const reason = this.enabled ? 'not-allowed' : 'messaging-disabled';
    // Check every route, including children represented only by the overflow count.
    for (const member of group.members.values()) {
      if (this.enabled && this.policy(member.child, to)) continue;
      detachHeldMember(group, member);
      revoked.push(member);
    }
    const withdrawn = group.members.size === 0;
    if (withdrawn) {
      delete group.open;
      message.state = 'withdrawn';
      message.withdrawalReason = reason;
    } else if (group.members.size > 1 || message.senderText !== undefined || !group.members.has(message.from.id)) {
      this.renderHeldNotice(to, group, message);
    }
    for (const member of revoked) {
      this.deps.onHeldMailDecision?.(member.child.id, { ...member.notice, recipient: to.id,
        messageId: message.id, outcome: 'skipped', reason });
    }
    if (withdrawn) this.publishDisposition(message);
    else if (notifyRemoval && revoked.length && group.open === message) this.publishDisposition(message, true);
  }

  private renderHeldNotice(to: ParticipantRecord, group: HeldMailGroup, message: StoredMessage): void {
    const now = this.deps.monotonicNow?.() ?? this.now();
    let inboxBytes = 0, globalBytes = 0;
    const waiting = new Map<string, number>();
    for (const m of this.messages) {
      if (m !== message) {
        globalBytes += m.bytes;
        if (m.toId === to.id && m.state !== 'not-delivered') inboxBytes += m.bytes;
      }
      if (!m.notice && m.state === 'waiting' && group.members.has(m.toId)) waiting.set(m.toId, (waiting.get(m.toId) ?? 0) + 1);
    }
    const rows: HeldMailRow[] = [];
    for (const { child, hold, notice } of group.members.values()) {
      if (!rows.length) {
        message.from = this.participant(child.id)!;
        message.fromGeneration = child.generation;
        message.notice = { ...notice, heldCount: group.members.size };
      }
      rows.push({ id: child.id, name: child.name, ageMs: now - hold.since, reason: hold.reason, count: waiting.get(child.id) ?? 0 });
      if (rows.length === HELD_MAIL_ROW_LIMIT) break;
    }
    const budget = Math.min(MAX_MESSAGE_BYTES, MAX_INBOX_BYTES - inboxBytes, MAX_MAILBOX_BYTES - globalBytes);
    message.text = group.format(rows, group.members.size, budget);
    message.bytes = Math.max(message.bytes, Buffer.byteLength(message.text));
    message.senderText = group.format(rows.slice(0, 1), 1, budget);
  }

  send(fromId: string, toName: string, text: string, now?: number, admission?: {
    recipient: string;
    notice: ParentNoticeMetadata;
    beforeInsert?: (time: number) => void;
    inserted?: (id: string) => void;
    reserved?: ReservedBytes;
  }): SendResult {
    const { from, to } = this.route(fromId, toName, admission?.recipient);
    if (typeof text !== 'string' || text.length === 0) {
      throw new MailboxError('empty-text', 'A message cannot be empty.');
    }
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > MAX_MESSAGE_BYTES) {
      throw new MailboxError(
        'text-too-large',
        `A message is limited to ${String(MAX_MESSAGE_BYTES)} bytes of UTF-8 text; this one is ${String(bytes)}.`,
      );
    }

    // Plan the replacement and eviction together. A refused reminder leaves
    // the previous notice live, even when it could have used its space.
    const held = this.messages.filter(
      (message) => message.toId === to.id && message.state !== 'not-delivered',
    );
    // A mail hold and a supervision pause can both need attention.
    const previous = admission && held.find(m => m.notice && m.from.id === fromId && unread(m.state) &&
      (m.notice.kind === 'mail-held') === (admission.notice.kind === 'mail-held'));
    const reclaimable = held.filter(m => m.state === 'read' || m.state === 'withdrawn' || m === previous);
    let count = held.length + 1;
    let totalBytes = bytes;
    for (const message of held) totalBytes += message.bytes;
    const inboxLimit = MAX_INBOX_BYTES - (admission?.reserved?.inbox ?? 0);
    const globalLimit = MAX_MAILBOX_BYTES - (admission?.reserved?.global ?? 0);
    const dropped = new Set<StoredMessage>();
    for (const message of reclaimable) {
      if (count <= MAX_INBOX_MESSAGES && totalBytes <= inboxLimit) break;
      dropped.add(message);
      count -= 1;
      totalBytes -= message.bytes;
    }
    if (count > MAX_INBOX_MESSAGES || totalBytes > inboxLimit) {
      const reason = `The mailbox for ${to.name} is full (${String(MAX_INBOX_MESSAGES)} messages or ` +
        `${String(MAX_INBOX_BYTES)} bytes): unread messages are never dropped, so nothing can be added until some are read.`;
      if (admission && totalBytes > MAX_INBOX_BYTES) throw new MailboxByteLimitError('inbox', bytes, reason);
      throw new MailboxError('mailbox-full', reason);
    }
    // Plan global eviction before changing anything. A refused send drops nothing.
    let globalCount = this.messages.length - dropped.size + 1;
    let globalBytes = bytes + this.messages.reduce((sum, item) => sum + (dropped.has(item) ? 0 : item.bytes), 0);
    for (const state of ['not-delivered', 'withdrawn', 'read'] as const) {
      for (const item of this.messages) {
        if (globalCount <= MAX_MAILBOX_MESSAGES && globalBytes <= globalLimit) break;
        const plannedState = item === previous ? 'withdrawn' : item.state;
        if (plannedState !== state || dropped.has(item)) continue;
        dropped.add(item);
        globalCount--;
        globalBytes -= item.bytes;
      }
    }
    if (globalCount > MAX_MAILBOX_MESSAGES || globalBytes > globalLimit) {
      const reason = 'The daemon mailbox is full of unread messages.';
      if (admission && globalBytes > MAX_MAILBOX_BYTES) throw new MailboxByteLimitError('global', bytes, reason);
      throw new MailboxError('mailbox-full', reason);
    }
    // Finish the eviction work before sampling claim validity and committing
    // the inbox. Reserve the id before the final claim check and publication.
    const retained = dropped.size ? this.messages.filter(item => !dropped.has(item)) : this.messages;
    const reservedId = this.allocateId?.();
    const heldIds: { id: string }[] = previous ? [previous] : [];
    if (reservedId !== undefined) heldIds.push({ id: reservedId });
    return this.publish(heldIds, () => {
      const time = now ?? this.now();
      admission?.beforeInsert?.(time);
      const order = ++this.order;
      const message: StoredMessage = {
        id: reservedId ?? `m${String(order)}`,
        order,
        from: { kind: from.kind, id: from.id, name: from.name, ...(from.role === 'chair' ? { role: from.role } : {}) },
        fromGeneration: from.generation,
        ...(admission ? { notice: { ...admission.notice } } : {}),
        toId: to.id,
        toName: to.name,
        time,
        text,
        bytes,
        state: 'waiting',
      };
      if (reservedId === undefined) heldIds.push(message);
      retained.push(message);
      this.messages = retained;
      const replaced = previous && unread(previous.state) ? previous : undefined;
      if (replaced) {
        replaced.state = 'withdrawn';
        replaced.withdrawalReason = admission?.notice.phase === 'reminder' ? 'reminder-replaced' : 'episode-replaced';
      }
      admission?.inserted?.(message.id);
      if (replaced) this.publishDisposition(replaced);
      this.trimHistory();
      const event = {
        id: message.id,
        from: { ...message.from },
        to: { id: to.id, name: to.name },
        state: 'waiting' as const,
      };
      // Publication is final. A failing observer cannot undo the send or strand a waiter.
      for (const listener of this.rawListeners('message')) {
        try { listener.call(this, event); } catch { /* Notify the remaining observers. */ }
      }
      // An observation can be superseded synchronously during the same scan.
      // Let pending readers choose from the settled inbox before returning a notice.
      if (message.notice) {
        const pending = [message];
        this.publishing.add(pending);
        queueMicrotask(() => {
          try { this.wake(message); } finally { this.publishing.delete(pending); }
        });
      } else this.wake(message);
      return { id: message.id, to: { id: to.id, name: to.name }, state: 'waiting' };
    });
  }

  /** Wake every matching waiter; each selects and reads the next live entry. */
  private wake(message: StoredMessage): void {
    if (message.notice && !unread(message.state)) return;
    for (const waiter of this.waiters) {
      if (waiter.readerId !== message.toId) continue;
      if (!this.matchesSender(message, waiter.from)) continue;
      waiter.settle(message);
    }
  }

  /** Move messages from `waiting` to `nudged`. Other states are left alone. */
  markNudged(ids: readonly string[]): string[] {
    const wanted = new Set(ids);
    const listed = this.messages.filter(message => wanted.has(message.id));
    return this.publish(listed, () => {
      const confirmed: string[] = [];
      for (const message of listed) {
        if (message.state !== 'waiting') continue;
        message.state = 'nudged';
        if ((!message.notice || message.notice.kind === 'mail-held') && message.nudgeOwner !== 'released') {
          this.reminders.set(message, { at: this.elapsed() + 120_000, final: false, route: message.nudgeOwner ?? 'typed' });
        }
        this.clearSettledHold(message.toId);
        confirmed.push(message.id);
        this.emit('state', { id: message.id, state: 'nudged' });
      }
      return confirmed;
    });
  }

  assignNudge(ids: readonly string[], owner: StoredMessage['nudgeOwner']): void {
    for (const message of this.messages) {
      if (message.state === 'waiting' && ids.includes(message.id)) message.nudgeOwner = owner;
    }
  }

  private elapsed(): number { return this.deps.monotonicNow?.() ?? performance.now(); }

  /** One pass in send order. Include recipients still waiting for their first deadline so
   * they can start the idle clock. A line has a single stage and names every selected ID. */
  unreadReminders() {
    const now = this.elapsed();
    const groups = new Map<string, StoredMessage[]>();
    for (const message of this.messages) {
      const due = this.reminders.get(message);
      if (!due || message.state !== 'nudged' || this.participants.get(message.toId)?.kind !== 'session') continue;
      let group = groups.get(message.toId);
      if (!group) groups.set(message.toId, group = []);
      if (now >= due.at && group.length < NUDGE_LIST_CAP &&
        (!group.length || this.reminders.get(group[0]!)!.final === due.final)) group.push(message);
    }
    return groups;
  }

  /** Keep the objects themselves across reads, withdrawal and ID reuse. A held-mail notice
   * may change representative or membership without leaving the inbox. */
  reminderBatch(messages: StoredMessage[], route: Route) {
    const entries = messages.map(message => {
      const reader = this.participants.get(message.toId)!;
      const group = reader.heldMail;
      const members = group?.open === message ? [...group.members.values()] : undefined;
      const sender = message.from.id;
      const count = message.notice?.heldCount;
      const current = () => message.state === 'nudged' && message.from.id === sender && message.notice?.heldCount === count &&
        (!members || (group?.open === message && members.length === group.members.size &&
          members.every(member => group.members.get(member.child.id) === member && this.policy(member.child, reader))));
      return { message, current, due: this.reminders.get(message)! };
    });
    const final = entries[0]!.due.final;
    const ids = messages.map(message => message.id);
    const line = nudgeLine(messages, messages.length, final ? 'Final reminder. ' : 'Reminder. ');
    const changedRouteIds = entries.filter(entry => entry.due.route !== route).map(entry => entry.message.id);
    const current = () => this.enabled && entries.every(entry => entry.current());
    // Spend an attempt even on failure. A failed offer cannot change the last successful route.
    const spend = () => {
      const at = this.elapsed() + 900_000;
      for (const { message, due } of entries) {
        if (final) this.reminders.delete(message);
        else { due.at = at; due.final = true; }
      }
    };
    const offered = () => {
      for (const { due } of entries) due.route = route;
      return { messageIds: ids, count: ids.length, route, ...(changedRouteIds.length && { changedRouteIds }) };
    };
    return { ids, line, current, spend, offered };
  }

  /** Fresh channel offers, ordinary typed delivery, or service of an existing typed batch. */
  waitingNudges(readerId: string, route: 'channel' | 'typed' | 'typed-owned'): MailboxEntry[] {
    return this.unreadFor(readerId).filter(message => {
      if (message.state !== 'waiting' || message.nudgeOwner === 'channel' || message.nudgeOwner === 'released') return false;
      if (route === 'channel') return message.nudgeOwner === undefined;
      return route === 'typed' || message.nudgeOwner === 'typed';
    }).map(message => Mailbox.entry(message));
  }

  /** Report each waiting message on a reason change and every five minutes thereafter. */
  observeNudgeHold(readerId: string, reason: string, route: 'typed' | 'typed-owned' = 'typed',
    awaitingInbox?: readonly string[], ownHold?: { reason: typeof UNCONFIRMED_OWN_LINE | typeof OCCUPIED_OWN_LINE; ageMs: number }): string[] {
    const recipient = this.participants.get(readerId);
    if (!recipient) return [];
    const now = this.now();
    const waiting = this.messages.filter(m => m.toId === readerId && m.state === 'waiting');
    if (recipient.kind === 'session' && this.deps.onHeldMail) {
      this.observeInputHold(recipient, ownHold?.reason ?? reason, waiting, route, now, ownHold?.ageMs);
    }
    if (unreadableInput(reason)) {
      recipient.unknownComposerSince ??= now;
      if (now - recipient.unknownComposerSince < NUDGE_QUIET_MS) return [];
    } else delete recipient.unknownComposerSince;
    const due = waiting.filter(m => m.state === 'waiting' && m.nudgeOwner !== 'released' && !awaitingInbox?.includes(m.id) &&
      (m.lastNudgeHold?.reason !== reason || now - m.lastNudgeHold.at >= NUDGE_HOLD_REPEAT_MS));
    for (const message of due) message.lastNudgeHold = { reason, at: now };
    return due.map(m => m.id);
  }

  private observeInputHold(recipient: ParticipantRecord, rawReason: string, waiting: StoredMessage[],
    route: 'typed' | 'typed-owned', now: number, holdAgeMs?: number): void {
    const reason = inputHold(rawReason);
    if (reason === undefined) {
      // An intervening delivery check cannot establish a continuous hold
      // of blocked input, or re-arm a notice already sent for that same hold.
      if (!recipient.inputHold?.reported) delete recipient.inputHold;
      return;
    }
    const eligible = waiting.filter(m => m.nudgeOwner !== 'channel' && m.nudgeOwner !== 'released' &&
      (route === 'typed' || m.nudgeOwner === 'typed'));
    if (!eligible.length) return;
    const noticeOnly = eligible.every(m => m.notice);
    const observedAt = this.deps.monotonicNow?.() ?? now;
    let hold = recipient.inputHold;
    if (!hold || hold.reason !== reason || hold.noticeOnly !== noticeOnly) {
      this.clearInputHold(recipient);
      const since = observedAt - (holdAgeMs ?? 0);
      recipient.inputHold = hold = { reason, since, order: ++this.holdOrder, noticeOnly, reported: false };
    }
    const ageMs = observedAt - hold.since;
    if (hold.reported && (hold.retryAt === undefined || observedAt < hold.retryAt)) return;
    if (ageMs < (reason === 'side-panel-open' ? SIDE_PANEL_HOLD_MS : NUDGE_HOLD_REPEAT_MS)) return;
    if (hold.retryAt !== undefined) {
      delete hold.retryAt;
      this.removeHeldMember(recipient.id, hold.recipient, 'hold-cleared');
    }
    hold.reported = true;
    // The notice describes the session's waiting peer mail across delivery routes.
    const peers = noticeOnly ? [] : waiting.filter(m => !m.notice);
    this.deps.onHeldMail!(recipient.id, { reason, ageMs, count: peers.length, oldestSender: peers[0]?.from });
  }

  private clearSettledHold(id: string): void {
    const recipient = this.participants.get(id);
    const hold = recipient?.inputHold;
    if (recipient && hold && !this.messages.some(m => m.toId === id && m.state === 'waiting' &&
      m.nudgeOwner !== 'channel' && m.nudgeOwner !== 'released' && !!m.notice === hold.noticeOnly)) this.clearInputHold(recipient);
  }

  /** A receipt, release or available editor can end its hold while other mail waits. */
  clearOwnLineHold(id: string, reason: typeof UNCONFIRMED_OWN_LINE | typeof OCCUPIED_OWN_LINE): void {
    const recipient = this.participants.get(id);
    if (recipient?.inputHold?.reason === reason) this.clearInputHold(recipient);
  }

  private clearInputHold(recipient: ParticipantRecord): void {
    const previous = recipient.inputHold;
    delete recipient.inputHold;
    if (previous?.reported && !previous.noticeOnly) {
      this.removeHeldMember(recipient.id, previous.recipient, 'hold-cleared');
    }
  }

  // ------------------------------------------------------------------ reading

  private matchesSender(message: StoredMessage, from?: string): boolean {
    if (from === undefined || message.from.id === from) return true;
    const group = this.participants.get(message.toId)?.heldMail;
    return group?.open === message && group.members.has(from);
  }

  private unreadFor(readerId: string, from?: string): StoredMessage[] {
    return this.messages.filter(
      (message) =>
        message.toId === readerId &&
        unread(message.state) &&
        this.matchesSender(message, from),
    ).sort((a, b) => Number(!!a.notice) - Number(!!b.notice));
  }

  private refreshedUnreadFor(reader: ParticipantRecord, from?: string): StoredMessage[] {
    const open = reader.heldMail?.open;
    if (open) this.publish([open], () => this.refreshHeldNotice(reader, true));
    return this.unreadFor(reader.id, from);
  }

  liveNoticeCount(readerId: string): number {
    return this.messages.filter(m => m.toId === readerId && m.notice && unread(m.state)).length;
  }

  /** The nudge can count notices beyond its listed ids. Retain their identities across eviction. */
  noticeNudgeGuard(readerId: string) {
    const notices = this.messages.filter(m => m.notice && m.toId === readerId && m.state === 'waiting')
      .map(message => ({ message, sender: message.from.id, count: message.notice?.heldCount }));
    const valid = () => notices.every(({ message, sender, count }) =>
      message.state === 'waiting' && message.from.id === sender && message.notice?.heldCount === count);
    return Object.assign(valid, { ids: notices.map(({ message }) => message.id) });
  }

  /** Keep the selected entries across eviction. An idle retry must still be valid for every listed ID. */
  nudgeBatchFinished(ids: readonly string[]): (scope?: 'any' | 'all') => boolean {
    return this.watchNudgeBatch(ids).finished;
  }

  /**
   * True only when every selected message has left the inbox and none of them
   * was read. A marking read finishes the batch too; that is not a withdrawal.
   */
  nudgeBatchLeftWithoutRead(ids: readonly string[]): () => boolean {
    return this.watchNudgeBatch(ids).leftWithoutRead;
  }

  private watchNudgeBatch(ids: readonly string[]) {
    const listed = this.messages.filter(m => ids.includes(m.id));
    const finished = (message: StoredMessage) => !unread(message.state);
    const leftWithoutRead = (message: StoredMessage) =>
      message.state === 'withdrawn' || message.state === 'not-delivered';
    return {
      finished: (scope: 'any' | 'all' = 'all') =>
        scope === 'any' ? listed.some(finished) : listed.length > 0 && listed.every(finished),
      leftWithoutRead: () => listed.length > 0 && listed.every(leftWithoutRead),
    };
  }

  private static entry(message: StoredMessage, senderView = false): MailboxEntry {
    const notice = message.notice && { ...message.notice };
    if (senderView && notice) delete notice.heldCount;
    return {
      id: message.id,
      from: { ...message.from },
      to: { id: message.toId, name: message.toName },
      time: message.time,
      text: senderView ? message.senderText ?? message.text : message.text,
      ...(message.withdrawalReason ? { withdrawalReason: message.withdrawalReason } : {}),
      ...(notice && { notice }),
      state: message.state,
    };
  }

  /**
   * The reader's unread peers, then notices, oldest first within each group. `markRead` (the default)
   * marks the returned messages read; `limit` bounds how many are returned,
   * and marked.
   */
  inbox(readerId: string, opts: { markRead?: boolean; limit?: number } = {}): MailboxEntry[] {
    const { markRead = true, limit } = opts;
    const reader = this.participants.get(readerId);
    const unread = reader ? this.refreshedUnreadFor(reader) : [];
    const chosen = limit === undefined ? unread : unread.slice(0, Math.max(0, limit));
    return markRead ? this.readChosen(readerId, chosen) : chosen.map(message => Mailbox.entry(message));
  }

  /** Consume a selected batch before publishing its entries to a reader. */
  private readChosen(readerId: string, chosen: StoredMessage[]): MailboxEntry[] {
    return this.publish(chosen, () => {
      const group = this.participants.get(readerId)?.heldMail;
      if (group?.open && chosen.includes(group.open)) {
        group.readThrough = this.holdOrder;
        group.open.bytes = Buffer.byteLength(group.open.text);
        delete group.open;
      }
      for (const message of chosen) message.state = 'read';
      this.clearSettledHold(readerId);
      for (const message of chosen) this.emit('state', { id: message.id, state: 'read' });
      return chosen.map(message => Mailbox.entry(message));
    });
  }

  /** The live sender's recent messages, oldest first, with their states. */
  outbox(senderId: string, opts: { limit?: number } = {}): MailboxEntry[] {
    const generation = this.participants.get(senderId)?.generation;
    if (generation === undefined) return [];
    const all = this.messages.filter((message) => message.from.id === senderId && message.fromGeneration === generation);
    const kept = opts.limit === undefined ? all : all.slice(Math.max(0, all.length - Math.max(0, opts.limit)));
    return kept.map((message) => Mailbox.entry(message, true));
  }

  /** Live names this participant may address under the configured policy. */
  directory(senderId: string): ParticipantRef[] {
    const sender = this.participants.get(senderId);
    if (sender === undefined || !this.enabled) return [];
    return [...this.participants.values()]
      .filter((recipient) => this.policy(sender, recipient))
      .map(({ kind, id, name, role }) => ({ kind, id, name, ...(role === 'chair' ? { role } : {}) }));
  }

  /**
   * Every message, oldest first, for the local owner's view. When
   * `participantId` is given, only that participant's messages, sent or
   * received. `limit` keeps the most recent messages, still oldest first.
   */
  log(opts: { participantId?: string; limit?: number } = {}): MailboxEntry[] {
    const { participantId, limit } = opts;
    const all = this.messages.filter(
      (message) =>
        participantId === undefined || message.from.id === participantId || message.toId === participantId,
    );
    const kept = limit === undefined ? all : all.slice(Math.max(0, all.length - Math.max(0, limit)));
    return kept.map((message) => Mailbox.entry(message, participantId === message.from.id));
  }

  /** Oldest unread messages first, using only fields safe for the owner metadata view. */
  unreadAge(at: number): UnreadAgeEntry[] {
    return this.messages
      .filter((message) => message.state === 'waiting' || message.state === 'nudged')
      .sort((left, right) => left.time - right.time || Number(left.order - right.order))
      .map((message) => ({
        id: message.id,
        from: { id: message.from.id, name: message.from.name },
        to: { id: message.toId, name: message.toName },
        state: message.state as 'waiting' | 'nudged',
        sentAt: message.time,
        ageMs: Math.max(0, at - message.time),
      }));
  }

  // ------------------------------------------------------------------ waiting

  /**
   * Read and resolve with the next unread message for a reader, through events rather
   * than polling. Resolves at once when one is already waiting. Resolves with
   * `undefined` on timeout or when the reader ends; rejects with an
   * `AbortError` when the signal fires. `from` waits for one sender only,
   * named by participant id or by the name it holds now.
   * A synchronous consumer can respond in the same turn as the final selection.
   */
  async waitForMessage(
    readerId: string,
    opts: { from?: string; timeoutMs?: number; signal?: AbortSignal; refreshClaim?: boolean; isClosed?: () => boolean } = {},
    onResult?: (entry: MailboxEntry | undefined) => void,
  ): Promise<MailboxEntry | undefined> {
    const { timeoutMs, signal } = opts;
    const abortError = () => new DOMException('The wait for a message was aborted.', 'AbortError');
    const checkAbort = () => {
      if (signal?.aborted || opts.isClosed?.()) throw abortError();
    };
    checkAbort();
    const from = opts.from === undefined || this.participants.has(opts.from)
      ? opts.from
      : this.byName.get(opts.from) ?? opts.from;
    const result = (entry?: MailboxEntry) => {
      onResult?.(entry);
      return entry;
    };
    const reader = this.participants.get(readerId);
    if (!reader) return result();
    const take = () => {
      checkAbort();
      if (this.participants.get(readerId) !== reader) return undefined;
      const next = this.refreshedUnreadFor(reader, from)[0];
      checkAbort();
      return next && this.readChosen(readerId, [next])[0];
    };
    const waiting = take();
    if (waiting) return result(waiting);
    checkAbort();

    type Wake = MailboxEntry | undefined | 'notice' | 'aborted';
    let wake: ((value: Wake) => void) | undefined;
    const waiter: Waiter = {
      readerId, from,
      settle: message => wake?.(message?.notice ? 'notice' : message && Mailbox.entry(message)),
    };
    const onAbort = () => wake?.('aborted');
    let timedOut = false;
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      waiter.settle(this.unreadFor(readerId, from)[0]);
    }, timeoutMs);
    timer?.unref();
    this.waiters.add(waiter);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        const received = await new Promise<Wake>(resolve => {
          wake = value => {
            wake = undefined;
            if (typeof value === 'object') waiter.heldId = value.id;
            resolve(value);
          };
        });
        if (received === 'aborted') throw abortError();
        // Another waiter may already have consumed this entry. A child can also
        // end after waking a reader. Recheck the same claim, sender and deadline.
        checkAbort();
        if (this.participants.get(readerId) !== reader) return result();
        const live = take();
        if (live) return result(live);
        if (timedOut || received === undefined) return result();
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      this.waiters.delete(waiter);
      if (opts.refreshClaim && this.participants.get(readerId) === reader) this.touchClaim(readerId);
    }
  }
}

// ----------------------------------------------------------------- the nudge line

/** Only the mailbox id, sender and notice metadata appear in a nudge. */
export interface NudgeMessage {
  id: string;
  from: { id: string; name: string };
  notice?: Pick<ParentNoticeMetadata, 'kind' | 'phase' | 'heldCount'>;
}

/** How many mailbox entries the nudge line lists before counting the rest. */
export const NUDGE_LIST_CAP = 3;

function nudgeKind(notice: NudgeMessage['notice']) {
  return notice?.phase === 'handover' ? 'handover' : notice?.kind;
}

function noticeStatus(name: string, { kind, phase, heldCount }: NonNullable<NudgeMessage['notice']>): string {
  if (phase === 'handover') return `handover of ${name}`;
  if (!kind) return `${name} is waiting`;
  if (kind === 'mail-held') return heldCount && heldCount > 1 ? `${heldCount} sessions have held mail` : `${name} has held mail`;
  if (kind === 'stalled') return `${name} ${phase === 'reminder' ? 'remains stalled' : 'has stalled'}`;
  if (kind === 'unsent') return `${name} has unsent text`;
  const action = kind === 'permission' ? 'needs approval' : 'asks a question';
  return `${name} ${phase === 'reminder' ? 'still ' : ''}${action}`;
}

function nudgeItem(id: string, name: string, kind?: string): string {
  return kind ? `${id} (${name}, ${kind})` : `${id} (${name})`;
}

function shown(value: string | undefined, fallback: string): string {
  return typeof value === 'string' && NAME_PATTERN.test(value) ? value : fallback;
}

function countMore(count: number, listed: number): string {
  return count > listed ? `, and ${count - listed} more` : '';
}

function nudgeGroup(count: number, noun: string, items: string[]): string {
  const label = `${count} ${noun}${count === 1 ? '' : 's'}`;
  if (!items.length) return label;
  return label + (count === 1 ? ' ' : ': ') + items.join(', ');
}

function nudgeLine(entries: readonly NudgeMessage[], messageOnlyCount: number, prefix = ''): string {
  if (!entries.length) return '';
  const listed = entries.slice(0, NUDGE_LIST_CAP).map(entry => ({
    id: shown(entry?.id, '?'),
    name: shown(entry?.from?.name, shown(entry?.from?.id, 'unknown')),
    notice: entry?.notice,
    kind: nudgeKind(entry?.notice),
  }));
  const first = listed[0]!;
  const from = listed.map(({ id, name }) => `${id} from ${name}`).join(', ');
  const line = (summary: string) => `[ShellPuppet] ${prefix}${summary}. Read ${listed.length === 1 ? 'it' : 'them'} with the session_inbox tool.`;
  const notices = entries.filter(entry => entry?.notice).length;
  if (!notices) return line(messageOnlyCount === 1 ? `Message ${from} is waiting` :
    `${messageOnlyCount} messages are waiting: ${from}${countMore(messageOnlyCount, listed.length)}`);
  if (entries.length === 1 && first.notice) return line(`Notice ${first.id}: ${noticeStatus(first.name, first.notice)}`);

  const tail = countMore(entries.length, listed.length);
  if (notices === entries.length) {
    const kind = first.kind;
    if (kind && entries.every(entry => nudgeKind(entry.notice) === kind)) return line(`${notices} ${kind} notices: ${from}${tail}`);
    return line(`${notices} notices: ${listed.map(({ id, name, kind }) => nudgeItem(id, name, kind)).join(', ')}${tail}`);
  }
  const messages: string[] = [];
  const noticeItems: string[] = [];
  for (const { id, name, notice, kind } of listed) {
    (notice ? noticeItems : messages).push(nudgeItem(id, name, kind));
  }
  return line(nudgeGroup(entries.length - notices, 'message', messages) + '; ' + nudgeGroup(notices, 'notice', noticeItems) + tail);
}

/** Format a supplied batch, using only plain names, ids and notice metadata. */
export function buildNudge(entries: readonly NudgeMessage[]): string {
  return nudgeLine(entries, entries.length);
}

/** Delivery confirms only the listed ids, even when the wording can include the backlog. */
export function buildNudgeBatch(waiting: readonly NudgeMessage[]) {
  const ids = waiting.slice(0, NUDGE_LIST_CAP).map(entry => entry.id);
  return { ids, line: nudgeLine(waiting, ids.length) };
}
