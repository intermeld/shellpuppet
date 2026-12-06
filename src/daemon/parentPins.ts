import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readHomeRecord, type VerifiedHome } from './paths.js';

export const parentPinsFile = 'parent-observations.json';
export const maxParentReceipts = 1024;
export const parentRetryMs = 60 * 60_000;

export interface ParentPin {
  key: string;
  instanceId: string;
  revision: number;
  expiresAt: number;
}

export function parentRequestKey(requestId: string): string {
  return createHash('sha256').update(requestId).digest('hex');
}

/** One daemon writes the private selection record. All adapter processes can recover the
 * original selection before contacting a daemon. No receipt, proof or parent graph is stored. */
export function readParentPins(home: string | VerifiedHome): ParentPin[] {
  let raw: string;
  try {
    raw = typeof home === 'string' ? readFileSync(join(home, parentPinsFile), 'utf8') : readHomeRecord(home, parentPinsFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const pins: unknown = JSON.parse(raw);
  if (!Array.isArray(pins) || pins.length > maxParentReceipts || !pins.every((p: Partial<ParentPin> | null) =>
    p && typeof p.key === 'string' && /^[a-f0-9]{64}$/.test(p.key) &&
    typeof p.instanceId === 'string' && p.instanceId.length > 0 && Number.isSafeInteger(p.revision) && Number.isFinite(p.expiresAt))) {
    throw new Error('Invalid parent observation record.');
  }
  return pins as ParentPin[];
}
