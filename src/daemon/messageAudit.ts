import { fields, type AuditRowVisitor } from './sessionAudit.js';

interface Position { first: number; value: number; cycle: bigint }
const emptyPosition = (): Position => ({ first: 0, value: 0, cycle: 0n });

function append(to: Position, first: number, last = first, wraps = 0n): void {
  if (!first) return;
  if (to.value > first) to.cycle++;
  to.first ||= first;
  to.value = last;
  to.cycle += wraps;
}

// Ordered rotations take one streaming pass. For overlapping or disordered
// files retain a bounded page of the earliest timestamps and rescan if needed.
const pageSize = 4096;
class MessageAuditPage {
  private readonly inFileOrder = emptyPosition();
  private readonly byTime = new Map<number, Position>();
  private ordered = true;
  private previousTime = -Infinity;
  private cutoff = Infinity;

  add(time: number, value: number): void {
    if (time < this.previousTime) this.ordered = false;
    this.previousTime = time;
    append(this.inFileOrder, value);
    if (time > this.cutoff) return;
    let group = this.byTime.get(time);
    if (!group) {
      group = emptyPosition();
      this.byTime.set(time, group);
    }
    append(group, value);
    // Keep whole timestamp groups. A later equal-time row can still extend one.
    if (this.byTime.size === 2 * pageSize) {
      const sorted = [...this.byTime.keys()].sort((a, b) => a - b);
      this.cutoff = sorted[pageSize - 1]!;
      for (const later of sorted.slice(pageSize)) this.byTime.delete(later);
    }
  }

  finish(position: Position): number | undefined {
    if (this.ordered) {
      append(position, this.inFileOrder.first, this.inFileOrder.value, this.inFileOrder.cycle);
      return;
    }
    for (const [, group] of [...this.byTime].sort(([a], [b]) => a - b)) {
      append(position, group.first, group.value, group.cycle);
    }
    if (this.cutoff !== Infinity) return this.cutoff;
  }
}

/** At equal times read rotations oldest first, then the active log. */
export function auditFileOrder(a: string, b: string): number {
  if (a === b) return 0;
  if (a === 'audit.log') return 1;
  if (b === 'audit.log') return -1;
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
  const position = emptyPosition();
  let afterTime = -Infinity;
  let haveIssuance = false;
  for (;;) {
    let page = new MessageAuditPage();
    await scan(row => {
      // Known delivery and withdrawal actions can refer to old messages.
      // Use them as evidence only when no issuance records survive.
      const issued = row.action === 'msg-send' || row.action === undefined;
      if (haveIssuance && !issued) return;
      const { messageId, messageIds } = fields(row.meta);
      if (messageId == null && !Array.isArray(messageIds)) return;
      const timestamp = typeof row.time === 'string' ? Date.parse(row.time) : row.time;
      const time = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : -Number.MAX_VALUE;
      if (time <= afterTime) return;
      const observe = (id: unknown) => {
        if (typeof id !== 'string' || !/^m[1-9][0-9]*$/.test(id)) return;
        const value = Number(id.slice(1));
        if (value > maximum) return;
        if (issued && !haveIssuance) {
          haveIssuance = true;
          page = new MessageAuditPage();
        }
        page.add(time, value);
      };
      observe(messageId);
      if (Array.isArray(messageIds)) for (const id of messageIds) observe(id);
    });
    const next = page.finish(position);
    if (next === undefined) return position;
    afterTime = next;
  }
}
