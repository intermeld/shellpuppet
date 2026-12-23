import { createHmac, timingSafeEqual } from 'node:crypto';

export const CLIENT_PROOF_VERSION = 1;

export function clientProof(token: string, nonce: string, port: number, instanceId: string): Buffer {
  return createHmac('sha256', token).update('shellpuppet-client-proof-v1\0')
    .update(nonce).update('\0').update(String(port)).update('\0').update(instanceId).digest();
}

export function validClientNonce(value: string | null): value is string {
  return value !== null && /^[a-f0-9]{64}$/.test(value);
}

export function matchesClientProof(expected: Buffer, supplied: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(supplied)) return false;
  return timingSafeEqual(expected, Buffer.from(supplied, 'hex'));
}
