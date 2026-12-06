import { randomUUID } from 'node:crypto';
import type { ParticipantKind } from '../core/mailbox.js';
import type { Session } from '../core/session.js';
import type { Auditor } from './audit.js';

type Actor = { id: string; kind: ParticipantKind | 'dashboard' };
type Edge = Pick<Session, 'id' | 'parent' | 'parentKind' | 'parentRevision'>;
type Reply = { status: number; body: Record<string, unknown> };
interface Receipt {
  actor: string;
  child: string;
  revision?: number;
  arguments?: string;
  result?: Reply;
}
const requestIdPattern = /^[A-Za-z0-9._-]{1,128}$/;

function refusal(status: number, error: string): Reply {
  return { status, body: { error } };
}

export class ParentTransfers {
  private readonly receipts = new Map<string, Receipt>();

  constructor(private readonly hooks: {
    instanceId: string;
    liveSession(id: string): Edge | undefined;
    session(id: string): Edge | undefined;
    audit: Auditor['record'];
    committed(child: string, former: string | null, requestId: string): void;
  }) {}

  endActor(id: string): void {
    for (const [key, receipt] of this.receipts) if (receipt.actor === id) this.receipts.delete(key);
  }

  observe(id: string, actor: Actor | undefined, requestId: string): Reply {
    if (!actor) return refusal(403, 'A verified participant is required.');
    const receipt = this.receipts.get(requestId);
    if (!requestIdPattern.test(requestId)) return refusal(400, 'Invalid parent change request id.');
    if (receipt && (receipt.actor !== actor.id || receipt.child !== id)) {
      return refusal(409, 'The request id belongs to another parent change.');
    }
    const parentRevision = receipt ? receipt.revision : this.hooks.liveSession(id)?.parentRevision;
    if (parentRevision === undefined) return refusal(409, 'The child session has ended or is unavailable.');
    if (!receipt) this.receipts.set(requestId, { actor: actor.id, child: id, revision: parentRevision });
    return { status: 200, body: { instanceId: this.hooks.instanceId, parentRevision } };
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
    const receipt = this.receipts.get(requestId);
    if (receipt && (receipt.actor !== actor.id || receipt.child !== id ||
        (receipt.arguments !== undefined && receipt.arguments !== fingerprint))) {
      return refusal(409, 'The request id already belongs to a different parent change.');
    }
    if (receipt?.result) return receipt.result;
    const child = this.hooks.liveSession(id);
    const record: Receipt = { actor: actor.id, child: id, arguments: fingerprint,
      revision: receipt?.revision ?? expectedParentRevision ?? child?.parentRevision };
    const remember = (result: Reply): Reply => {
      record.result = result;
      this.receipts.set(requestId, record);
      return result;
    };
    if (!child) return remember(refusal(409, 'The child session has ended or is unavailable.'));
    if (operation === 'reassign' && actor.kind !== 'dashboard' && (child.parent !== actor.id || child.parentKind !== actor.kind)) {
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
      if (args.requestId !== undefined) this.receipts.set(requestId, record);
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
