import { fields, type AuditRowVisitor } from './sessionAudit.js';

/** Named archives in filename order, numbered rotations oldest first, then the active log. */
export function auditFileOrder(a: string, b: string): number {
  if (a === b) return 0;
  const activeA = a.toLowerCase() === 'audit.log', activeB = b.toLowerCase() === 'audit.log';
  if (activeA !== activeB) return activeA ? 1 : -1;
  const rotation = /^audit\.log\.(\d+)$/i;
  const left = rotation.exec(a), right = rotation.exec(b);
  if (left && right) {
    const older = BigInt(right[1]!) - BigInt(left[1]!);
    if (older) return older > 0n ? 1 : -1;
  } else if (left || right) return left ? 1 : -1;
  return a < b ? -1 : 1;
}

type Scan = (visit: AuditRowVisitor) => Promise<void>;

export async function recoverMessagePosition(scan: Scan, maximum: number) {
  let value = 0;
  let cycle = 0n;
  const observe = (id: unknown) => {
    if (typeof id !== 'string' || !/^m[1-9][0-9]*$/.test(id)) return;
    const next = Number(id.slice(1));
    if (next > maximum) return;
    if (next < value) cycle++;
    value = next;
  };
  await scan(row => {
    const meta = fields(row.meta);
    if (row.action === 'msg-send' || (row.action === 'parent-notice' && meta.outcome === 'accepted')) {
      observe(meta.messageId);
    } else if (row.action === undefined && meta.outcome === undefined) {
      // Older actionless issuance rows can contain a single id or a list.
      observe(meta.messageId);
      if (Array.isArray(meta.messageIds)) for (const id of meta.messageIds) observe(id);
    }
  });
  return { value, cycle };
}
