import { createHash, type Hash } from 'node:crypto';
import { readSync, type BigIntStats } from 'node:fs';

function sameIdentity(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink &&
    a.mode === b.mode && a.uid === b.uid && a.gid === b.gid;
}

export function sameAuditFile(a: BigIntStats, b: BigIntStats | undefined): boolean {
  return b !== undefined && sameIdentity(a, b) && a.size === b.size &&
    a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}

/** Verify the active file against its opening bytes and this auditor's appends. */
export class AuditScan {
  private readonly scanned = createHash('sha256');
  private scannedSize = 0n;
  private expected: BigIntStats;
  private content?: { opening: Buffer; full: Hash };
  private invalid = false;

  constructor(private readonly fd: number, opening: BigIntStats,
    private readonly current: () => BigIntStats | undefined) {
    this.expected = opening;
  }

  observe = (chunk: Buffer): void => {
    this.scanned.update(chunk);
    this.scannedSize += BigInt(chunk.length);
  };

  invalidate(): void { this.invalid = true; }

  beforeAppend(): void {
    if (this.invalid) return;
    try {
      if (!sameAuditFile(this.expected, this.current())) { this.invalidate(); return; }
      if (!this.content) {
        // Capture the unread opening bytes before the first own append can
        // change the timestamps. Positional reads leave the scanner's cursor alone.
        const full = this.scanned.copy();
        if (!this.hashRange(full, this.scannedSize) || !sameAuditFile(this.expected, this.current())) {
          this.invalidate(); return;
        }
        this.content = { opening: full.copy().digest(), full };
      }
    } catch { this.invalidate(); }
  }

  afterAppend(row: Buffer): void {
    if (this.invalid) return;
    try {
      const current = this.current();
      if (!current || !sameIdentity(this.expected, current) ||
          current.size !== this.expected.size + BigInt(row.length)) {
        this.invalidate(); return;
      }
      this.content!.full.update(row);
      this.expected = current;
    } catch { this.invalidate(); }
  }

  unchanged(): boolean {
    if (!sameAuditFile(this.expected, this.current()) || this.invalid) return false;
    if (!this.content) return true;
    if (!this.scanned.digest().equals(this.content.opening)) return false;
    // Check the bytes even if an external rewrite shared a timestamp update
    // with an own append. No own append can interleave with this final pass.
    const actual = createHash('sha256');
    return this.hashRange(actual, 0n) && actual.digest().equals(this.content.full.digest()) &&
      sameAuditFile(this.expected, this.current());
  }

  private hashRange(hash: Hash, offset: bigint): boolean {
    if (offset >= this.expected.size) return offset === this.expected.size;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const chunkSize = BigInt(buffer.length);
    while (offset < this.expected.size) {
      const remaining = this.expected.size - offset;
      const length = remaining < chunkSize ? Number(remaining) : buffer.length;
      const bytes = readSync(this.fd, buffer, 0, length, offset);
      if (!bytes) return false;
      hash.update(buffer.subarray(0, bytes));
      offset += BigInt(bytes);
    }
    return true;
  }
}
