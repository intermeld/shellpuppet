import { randomUUID } from 'node:crypto';
import type { ParticipantKind } from '../core/mailbox.js';
import type { Session } from '../core/session.js';
import type { Auditor } from './audit.js';
import { maxParentReceipts, parentRequestKey, parentRetryMs, type ParentPin } from './parentPins.js';

type Actor = { id: string; kind: ParticipantKind };
type Edge = Pick<Session, 'id' | 'parent' | 'parentKind' | 'parentRevision'>;
type Reply = { status: number; body: Record<string, unknown> };
interface Receipt extends ParentPin {
  actor?: string;
  child?: string;
  arguments?: string;
  result?: Reply;
}
const requestIdPattern = /^[A-Za-z0-9._-]{1,128}$/;

function refusal(status: number, error: string): Reply {
  return { status, body: { error } };
}

export class ParentTransfers {
  private receipts?: Map<string, Receipt>;

  constructor(private readonly hooks: {
    instanceId: string;
    now(): number;
    loadPins(): ParentPin[];
    savePins(pins: ParentPin[]): void;
    liveSession(id: string): Edge | undefined;
    session(id: string): Edge | undefined;
    audit: Auditor['record'];
    committed(child: string, former: string | null, requestId: string): void;
  }) {}

  private reserve(id: string, actor: Actor, requestId: string, expectedRevision?: number): Receipt | Reply {
    const now = this.hooks.now();
    const key = parentRequestKey(requestId);
    try {
      this.receipts ??= new Map(this.hooks.loadPins().map(pin => [pin.key, pin]));
      for (const [oldKey, receipt] of this.receipts) if (receipt.expiresAt <= now) this.receipts.delete(oldKey);
      const existing = this.receipts.get(key);
      if (existing) {
        if (existing.instanceId !== this.hooks.instanceId) return refusal(409, 'The daemon instance has changed.');
        if (existing.actor !== actor.id || existing.child !== id) return refusal(409, 'The request id belongs to another parent change.');
        return existing;
      }
      const revision = expectedRevision ?? this.hooks.liveSession(id)?.parentRevision;
      if (revision === undefined) return refusal(409, 'The child session has ended or is unavailable.');
      if (this.receipts.size >= maxParentReceipts) return refusal(429, 'The parent change retry record is full.');
      const pin = { key, instanceId: this.hooks.instanceId, revision, expiresAt: now + parentRetryMs };
      const pins = Array.from(this.receipts.values(), ({ key, instanceId, revision, expiresAt }) => ({ key, instanceId, revision, expiresAt }));
      this.hooks.savePins([...pins, pin]);
      const receipt = { ...pin, actor: actor.id, child: id };
      this.receipts.set(key, receipt);
      return receipt;
    } catch {
      return refusal(503, 'Could not recover or save the original parent observation.');
    }
  }

  observe(id: string, actor: Actor | undefined, requestId: string): Reply {
    if (!actor) return refusal(403, 'A verified participant is required.');
    if (!requestIdPattern.test(requestId)) return refusal(400, 'Invalid parent change request id.');
    const receipt = this.reserve(id, actor, requestId);
    if ('status' in receipt) return receipt;
    return { status: 200, body: { instanceId: receipt.instanceId, parentRevision: receipt.revision } };
  }

  // Called after reading the body and verifying the live actor. All graph checks,
  // the required audit, the edge and the receipt run in the same event loop turn.
  change(operation: 'adopt' | 'reassign', id: string, actor: Actor | undefined, source: string,
    args: Record<string, unknown>): Reply {
    if (!actor || (operation === 'adopt' && actor.kind !== 'session')) {
      return refusal(403, operation === 'adopt' ? 'Adoption requires a verified live session.' : 'Reassignment requires the current parent.');
    }
    const { parent, instanceId, expectedParentRevision, requestId = randomUUID() } = args;
    if (Object.keys(args).some(key => !['parent', 'instanceId', 'expectedParentRevision', 'requestId'].includes(key)) ||
        (operation === 'adopt' ? parent !== undefined : typeof parent !== 'string' || !/^s\d+$/.test(parent)) ||
        (instanceId !== undefined && typeof instanceId !== 'string') ||
        (expectedParentRevision !== undefined && (typeof expectedParentRevision !== 'number' || !Number.isSafeInteger(expectedParentRevision) || expectedParentRevision < 0)) ||
        typeof requestId !== 'string' || !requestIdPattern.test(requestId)) {
      return refusal(400, 'Invalid parent change arguments.');
    }
    if (instanceId !== undefined && instanceId !== this.hooks.instanceId) return refusal(409, 'The daemon instance has changed.');
    const fingerprint = JSON.stringify([operation, id, parent, instanceId, expectedParentRevision]);
    const record = this.reserve(id, actor, requestId, expectedParentRevision);
    if ('status' in record) return record;
    if (record.arguments !== undefined && record.arguments !== fingerprint) {
      return refusal(409, 'The request id already belongs to a different parent change.');
    }
    if (record.result) return record.result;
    record.arguments = fingerprint;
    const child = this.hooks.liveSession(id);
    const remember = (result: Reply): Reply => {
      record.result = result;
      return result;
    };
    if (!child) return remember(refusal(409, 'The child session has ended or is unavailable.'));
    if (operation === 'reassign' && (child.parent !== actor.id || child.parentKind !== actor.kind)) {
      return remember(refusal(403, 'Only the current parent can reassign this child.'));
    }
    if (operation === 'adopt' && child.parent !== undefined) return remember(refusal(409, 'The child already has a parent. Use reassign.'));
    if (record.revision !== child.parentRevision ||
        (expectedParentRevision !== undefined && expectedParentRevision !== child.parentRevision)) {
      return remember(refusal(409, 'The parent revision has changed.'));
    }
    const destination = this.hooks.liveSession(typeof parent === 'string' ? parent : actor.id);
    if (!destination) return remember(refusal(409, 'The new parent session has ended or is unavailable.'));
    if (destination.id === child.parent) return remember(refusal(409, 'That session is already the parent.'));
    let ancestor: Edge | undefined = destination;
    while (ancestor) {
      if (ancestor.id === child.id) return remember(refusal(409, 'The parent change would create a cycle.'));
      ancestor = ancestor.parentKind === 'session' && ancestor.parent ? this.hooks.session(ancestor.parent) : undefined;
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
      return refusal(503, 'Could not write the parent change audit record.');
    }
    child.parent = destination.id;
    child.parentKind = 'session';
    child.parentRevision = parentRevision;
    const result = { status: 200, body: { session: id, instanceId: this.hooks.instanceId, parent: destination.id,
      parentKind: 'session', parentStatus: 'parented', beforeRevision, parentRevision, requestId } };
    remember(result);
    this.hooks.committed(id, former, requestId);
    return result;
  }
}
