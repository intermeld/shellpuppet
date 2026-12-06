import { randomUUID } from 'node:crypto';

type Body = Record<string, unknown>;

export interface ParentSelection {
  session: string;
  instanceId?: string;
  expectedParentRevision?: number;
  requestId?: string;
  parent?: string;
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
