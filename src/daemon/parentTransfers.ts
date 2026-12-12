import { createHash, randomUUID } from 'node:crypto';
import type { ParticipantKind } from '../core/mailbox.js';
import type { Session } from '../core/session.js';
import type { Auditor } from './audit.js';

type Actor = { id: string; kind: ParticipantKind };
type Edge = Pick<Session, 'id' | 'parent' | 'parentKind' | 'parentRevision'>;
type Reply = { status: number; body: Record<string, unknown> };
interface RequestBinding {
  actor: string;
  argumentDigest: string;
  expiresAt: number;
}
interface Receipt extends RequestBinding {
  result: Reply;
}

export const maxParentReceipts = 1024;
export const maxParentAuditFailuresPerActor = 8;
export const parentRetryMs = 60 * 60_000;
const requestIdPattern = /^[A-Za-z0-9._-]{1,128}$/;
// SessionManager numbers sessions from one. A safe integer has at most 16 digits.
const sessionIdPattern = /^s[1-9][0-9]{0,15}$/;

function refusal(status: number, error: string): Reply {
  return { status, body: { error } };
}

export class ParentTransfers {
  private readonly receipts = new Map<string, Receipt>();
  private readonly auditFailures = new Map<string, RequestBinding>();

  constructor(private readonly hooks: {
    instanceId: string;
    now(): number;
    liveSession(id: string): Edge | undefined;
    session(id: string): Edge | undefined;
    earlierRunError?(id: string): string | undefined;
    audit: Auditor['record'];
    committed(child: string, former: string | null, requestId: string): void;
  }) {}

  observe(id: string, actor: Actor | undefined): Reply {
    if (!actor) return refusal(403, 'A verified participant is required.');
    if (!sessionIdPattern.test(id)) return refusal(400, 'Invalid child session id.');
    const child = this.hooks.liveSession(id);
    if (!child) return refusal(409, this.hooks.earlierRunError?.(id) ?? 'The child session has ended or is unavailable.');
    return { status: 200, body: { instanceId: this.hooks.instanceId, parentRevision: child.parentRevision } };
  }

  // Called after reading the body and verifying the live actor. All graph checks,
  // the required audit, the edge and the receipt run in the same event loop turn.
  change(operation: 'adopt' | 'reassign', id: string, actor: Actor | undefined, source: string,
    args: Record<string, unknown>): Reply {
    if (!actor || (operation === 'adopt' && actor.kind !== 'session')) {
      return refusal(403, operation === 'adopt' ? 'Adoption requires a verified live session.' : 'Reassignment requires the current parent.');
    }
    const { parent, instanceId, expectedParentRevision, requestId = randomUUID() } = args;
    if (!sessionIdPattern.test(id) || Object.keys(args).some(key => !['parent', 'instanceId', 'expectedParentRevision', 'requestId'].includes(key)) ||
        (operation === 'adopt' ? parent !== undefined : typeof parent !== 'string' || !sessionIdPattern.test(parent)) ||
        (instanceId !== undefined && typeof instanceId !== 'string') ||
        (expectedParentRevision !== undefined && (typeof expectedParentRevision !== 'number' || !Number.isSafeInteger(expectedParentRevision) || expectedParentRevision < 0)) ||
        typeof requestId !== 'string' || !requestIdPattern.test(requestId)) {
      return refusal(400, 'Invalid parent change arguments.');
    }
    if (args.requestId !== undefined && (instanceId === undefined || expectedParentRevision === undefined)) {
      return refusal(400, 'A request id requires the original daemon instance and parent revision.');
    }
    if (instanceId !== undefined && instanceId !== this.hooks.instanceId) {
      return refusal(409, this.hooks.earlierRunError?.(id) ?? 'The daemon instance has changed.');
    }
    const child = this.hooks.liveSession(id);
    const revision = expectedParentRevision ?? child?.parentRevision;
    const argumentDigest = createHash('sha256').update(JSON.stringify([operation, id, parent, this.hooks.instanceId, revision])).digest('hex');
    const now = this.hooks.now();
    const receipt = this.receipts.get(requestId);
    const binding = receipt ?? this.auditFailures.get(requestId);
    if (binding && binding.expiresAt > now) {
      if (binding.actor !== actor.id || binding.argumentDigest !== argumentDigest) {
        return refusal(409, 'The request id belongs to another parent change.');
      }
      if (receipt) return receipt.result;
    }
    if (!child) return refusal(409, this.hooks.earlierRunError?.(id) ?? 'The child session has ended or is unavailable.');
    if (operation === 'reassign' && (child.parent !== actor.id || child.parentKind !== actor.kind)) {
      return refusal(403, 'Only the current parent can reassign this child.');
    }
    if (operation === 'adopt' && child.parent !== undefined) return refusal(409, 'The child already has a parent. Use reassign.');
    if (revision !== child.parentRevision) return refusal(409, 'The parent revision has changed.');
    const destinationId = typeof parent === 'string' ? parent : actor.id;
    const destination = this.hooks.liveSession(destinationId);
    if (!destination) return refusal(409, this.hooks.earlierRunError?.(destinationId) ?? 'The new parent session has ended or is unavailable.');
    if (destination.id === child.parent) return refusal(409, 'That session is already the parent.');
    let ancestor: Edge | undefined = destination;
    while (ancestor) {
      if (ancestor.id === child.id) return refusal(409, 'The parent change would create a cycle.');
      ancestor = ancestor.parentKind === 'session' && ancestor.parent ? this.hooks.session(ancestor.parent) : undefined;
    }

    for (const [key, old] of this.receipts) if (old.expiresAt <= now) this.receipts.delete(key);
    if (this.receipts.size >= maxParentReceipts) return refusal(429, 'The parent change retry record is full.');

    // Before calling the audit, ensure a failure can be remembered for the full retry window.
    let actorFailures = 0;
    for (const [key, failure] of this.auditFailures) {
      if (failure.expiresAt <= now) this.auditFailures.delete(key);
      else if (failure.actor === actor.id) actorFailures++;
    }
    const retryAfterFailure = this.auditFailures.has(requestId);
    if (!retryAfterFailure && (actorFailures >= maxParentAuditFailuresPerActor || this.auditFailures.size >= maxParentReceipts)) {
      return refusal(429, 'The audit retry limit has been reached. Retry an existing request id with its original arguments.');
    }

    const former = child.parent ?? null;
    const beforeRevision = child.parentRevision, parentRevision = beforeRevision + 1;
    const outcome = operation === 'adopt' ? 'adopted' : 'reassigned';
    try {
      this.hooks.audit(source, 'parent-' + outcome, id, { instance: this.hooks.instanceId, actorKind: actor.kind,
        actorId: actor.id, former, formerKind: child.parentKind ?? null, parent: destination.id, parentKind: 'session',
        beforeRevision, afterRevision: parentRevision, requestId, reason: operation, outcome, handover: 'pending' },
      actor.kind === 'session' ? actor.id : undefined);
    } catch {
      if (!retryAfterFailure) {
        this.auditFailures.set(requestId, { actor: actor.id, argumentDigest, expiresAt: this.hooks.now() + parentRetryMs });
      }
      return { status: 503, body: { error: 'Could not write the parent change audit record.',
        requestId, instanceId: this.hooks.instanceId, expectedParentRevision: beforeRevision } };
    }
    child.parent = destination.id;
    child.parentKind = 'session';
    child.parentRevision = parentRevision;
    const result = { status: 200, body: { session: id, instanceId: this.hooks.instanceId, parent: destination.id,
      parentKind: 'session', parentStatus: 'parented', beforeRevision, parentRevision, requestId } };
    this.auditFailures.delete(requestId);
    this.receipts.set(requestId, { actor: actor.id, argumentDigest, expiresAt: this.hooks.now() + parentRetryMs, result });
    this.hooks.committed(id, former, requestId);
    return result;
  }
}
