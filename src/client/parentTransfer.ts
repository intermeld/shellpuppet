import { randomUUID } from 'node:crypto';
import { isDaemonInstanceId } from '../daemon/paths.js';

type Body = Record<string, unknown>;

export interface ParentSelection {
  session: string;
  instanceId?: string;
  expectedParentRevision?: number;
  requestId?: string;
  parent?: string;
}

type ParentRetry = Required<Pick<ParentSelection, 'requestId' | 'instanceId' | 'expectedParentRevision'>>;

export class ParentAuditError extends Error {
  constructor(message: string, readonly retry: ParentRetry) { super(message); }

  result(hint: string) {
    return { status: 503, error: this.message, ...this.retry, hint };
  }
}

/** Preserve the daemon's retry fields before an adapter reduces an HTTP error to text. */
export function throwIfParentAuditFailed(method: string, path: string, status: number, payload: Body): void {
  if (status !== 503 || method !== 'POST' || !/^\/sessions\/s[1-9][0-9]{0,15}\/(?:adopt|reassign)$/.test(path)) return;
  const { error, requestId, instanceId, expectedParentRevision } = payload;
  if (typeof error === 'string' && typeof requestId === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(requestId) &&
      isDaemonInstanceId(instanceId) && typeof expectedParentRevision === 'number' &&
      Number.isSafeInteger(expectedParentRevision) && expectedParentRevision >= 0) {
    throw new ParentAuditError(error, { requestId, instanceId, expectedParentRevision });
  }
}

/** Keep the selected instance and revision with this request through transport retries. */
export async function changeParent(operation: 'adopt' | 'reassign', selection: ParentSelection,
  call: (method: string, path: string, body?: Body, expectedInstanceId?: string) => Promise<Body>): Promise<Body> {
  const { session, parent, requestId = randomUUID() } = selection;
  const path = '/sessions/' + encodeURIComponent(session);
  let { instanceId, expectedParentRevision } = selection;
  if (instanceId === undefined || expectedParentRevision === undefined) {
    if (selection.requestId !== undefined) throw new Error('A request id requires the original daemon instance and parent revision.');
    const observed = await call('GET', path + '/parent-observation', undefined, instanceId);
    if (typeof observed.instanceId !== 'string' || typeof observed.parentRevision !== 'number') {
      throw new Error('The daemon did not return a parent observation.');
    }
    if (instanceId !== undefined && instanceId !== observed.instanceId) throw new Error('The daemon instance has changed.');
    instanceId = observed.instanceId;
    expectedParentRevision ??= observed.parentRevision;
  }
  return call('POST', path + '/' + operation, { parent, instanceId, expectedParentRevision, requestId }, instanceId);
}
