import { randomUUID } from 'node:crypto';
import { parentRequestKey, readParentPins } from '../daemon/parentPins.js';
import { shellpuppetHome } from '../daemon/paths.js';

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
  call: (method: string, path: string, body?: Body, expectedInstanceId?: string) => Promise<Body>,
  home = shellpuppetHome()): Promise<Body> {
  const { session, parent, requestId = randomUUID() } = selection;
  const path = '/sessions/' + encodeURIComponent(session);
  let { instanceId, expectedParentRevision } = selection;
  if (instanceId === undefined || expectedParentRevision === undefined) {
    const key = parentRequestKey(requestId);
    const pin = selection.requestId === undefined ? undefined : readParentPins(home).find(p => p.key === key);
    if (pin && pin.expiresAt <= Date.now()) throw new Error('The parent change retry period has ended. Choose a new request id.');
    const observed = pin ? { instanceId: pin.instanceId, parentRevision: pin.revision } :
      await call('GET', path + '/parent-observation?requestId=' + encodeURIComponent(requestId), undefined, instanceId);
    if (typeof observed.instanceId !== 'string' || typeof observed.parentRevision !== 'number') {
      throw new Error('The daemon did not return a parent observation.');
    }
    if (instanceId !== undefined && instanceId !== observed.instanceId) throw new Error('The daemon instance has changed.');
    instanceId = observed.instanceId;
    expectedParentRevision ??= observed.parentRevision;
  }
  return call('POST', path + '/' + operation, { parent, instanceId, expectedParentRevision, requestId }, instanceId);
}
