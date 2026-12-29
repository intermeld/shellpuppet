import * as fs from 'node:fs';
import { join } from 'node:path';
import { NULL_LOGGER, type Logger } from '../core/types.js';
import { writePrivateRecord, isHomeError, type PreparedSequenceRecord, type VerifiedHome } from './paths.js';
import type { AuditHistory } from './audit.js';
import { AuditScan, sameAuditFile } from './auditScan.js';
import { fields, scanIdAudit, sessionNumber, type AuditRowVisitor } from './sessionAudit.js';
import { auditFileOrder, recoverMessagePosition } from './messageAudit.js';

const snapshotName = 'previous-sessions.json';
const perRunState = [snapshotName, 'restart-source.json', 'launcher-claims.json', 'parent-observations.json'];
const auditName = /^audit\.log(?:[.-].+)?$/i;
const compressedArchive = /\.(?:gz|gzip|bz2|xz|lzma|lz4|zst|zstd|br|zip|7z|z|tgz)$/i;
const missing = Symbol('missing record');

export class IdUnavailableError extends Error {}

export interface SequenceBoot {
  newAuditPlaceholder?: boolean;
  previousDaemon?: boolean;
  /** Evidence seen by session recovery before this run could write its own records. */
  usedHomeAtStart?: boolean;
}

function readFailure(name: string, error: unknown): Error {
  if (isHomeError(error) || error instanceof IdUnavailableError) return error;
  return new IdUnavailableError(`${name} is unreadable. Restore read access to ${name} in the ShellPuppet home and retry. Keep the sequence copies and audit history.`, { cause: error });
}

function ordinaryEntry(file: string, name: string) {
  const entry = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1n)) {
    const repair = auditName.test(name) ? 'restore its audit history as an ordinary file at this name' :
      'restore an ordinary private copy from the surviving records';
    throw new IdUnavailableError(`${name} is not an ordinary, singly linked file. Preserve the entry, move it aside and ${repair} before retrying.`);
  }
  return entry;
}

/** Keep a sharing or permissions failure distinct from a missing record. */
function openRecord(home: VerifiedHome, name: string) {
  try {
    const file = join(home.verifiedHome(), name);
    const entry = ordinaryEntry(file, name);
    if (!entry) return;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      home.verifiedHome();
      if (stat.dev !== entry.dev || stat.ino !== entry.ino) {
        throw new IdUnavailableError(`${name} changed during recovery. Finish restoring the file and retry.`);
      }
      return { fd, stat };
    } catch (error) { fs.closeSync(fd); throw error; }
  } catch (error) { throw readFailure(name, error); }
}

function closeRecord(fd: number, name: string): void {
  try { fs.closeSync(fd); } catch (error) { throw readFailure(name, error); }
}

function readJson(home: VerifiedHome, name: string): unknown {
  const record = openRecord(home, name);
  if (!record) return missing;
  try {
    const text = fs.readFileSync(record.fd, 'utf8');
    try { return JSON.parse(text); } catch { return undefined; }
  } catch (error) { throw readFailure(name, error); }
  finally { closeRecord(record.fd, name); }
}

function validMark(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function savedSessionMax(snapshot: unknown): number {
  const rows = fields(snapshot).sessions;
  let max = 0;
  if (Array.isArray(rows)) {
    for (const row of rows) {
      const { id, sessionId, name } = fields(row);
      max = Math.max(max, sessionNumber(id), sessionNumber(sessionId), sessionNumber(name));
    }
  }
  return max;
}

/** Only the daemon holding the home marker may recover or issue numbers. */
export abstract class IdSequence {
  protected cycle = 0n;
  protected last?: number;
  protected readonly records: string[];
  protected previous = 0;
  protected historyReadAt = 0;
  private pending?: Promise<void>;
  private usedHome?: boolean;

  constructor(private readonly kind: 'session' | 'message', private readonly maximum: number,
    protected readonly home: VerifiedHome, private readonly assertOwner: () => void,
    private readonly logger: Logger = NULL_LOGGER,
    private readonly boot: SequenceBoot = {}, private readonly auditHistory?: AuditHistory) {
    this.records = [kind + '-sequence.json', kind + '-sequence.backup.json'];
  }

  get ready(): boolean { return this.last !== undefined; }
  get usedHomeAtStart(): boolean | undefined { return this.usedHome; }

  recover(): Promise<void> {
    if (this.ready) return Promise.resolve();
    return this.pending ??= this.readHistory().finally(() => { this.pending = undefined; });
  }

  private async readHistory(): Promise<void> {
    this.assertOwner();
    const raw = this.records.map(name => readJson(this.home, name));
    const marks = raw.map(value => this.decode(value));
    let newest;
    for (const mark of marks) {
      if (mark && (!newest || mark.cycle > newest.cycle ||
        (mark.cycle === newest.cycle && mark.value > newest.value))) newest = mark;
    }
    this.cycle = newest?.cycle ?? 0n;
    this.previous = newest?.value ?? 0;
    if (this.kind === 'session') this.observe(savedSessionMax(readJson(this.home, snapshotName)));
    const usedHome = newest !== undefined || await this.recoverFromAudit();
    this.historyReadAt = performance.now();
    this.assertOwner();
    // A deferred scan can see this daemon's claims, sessions and audit entries.
    // Always report damaged copies or an actual recovered id, even on a retry.
    const invalidCopy = !newest && raw.some(value => value !== missing);
    this.usedHome = invalidCopy || this.previous > 0 || (this.boot.usedHomeAtStart ?? usedHome);
    if (!newest && this.usedHome) {
      const reason = invalidCopy ? 'missing or invalid' : 'missing';
      this.logger.warn(`Both ${this.records.join(' and ')} are ${reason}. Recovered ${this.kind} number ${String(this.previous)} from the surviving history.`);
    }
    for (const [i, name] of this.records.entries()) {
      const mark = marks[i];
      if ((this.previous > 0 || newest) && (mark?.value !== this.previous || mark.cycle !== this.cycle)) {
        this.save(name, this.previous, this.cycle);
      }
    }
    this.last = this.previous;
  }

  private decode(record: unknown): { cycle: bigint; value: number } | undefined {
    if (validMark(record) && record <= this.maximum) return { cycle: 0n, value: record };
    if (this.kind === 'message') {
      const { cycle, value } = fields(record);
      if (typeof cycle === 'string' && /^[1-9][0-9]*$/.test(cycle) &&
        validMark(value) && value > 0 && value <= this.maximum) return { cycle: BigInt(cycle), value };
    }
  }

  private async recoverFromAudit(): Promise<boolean> {
    let names;
    try { names = fs.readdirSync(this.home.verifiedHome()); }
    catch (error) { throw readFailure('The ShellPuppet home directory', error); }
    const other = this.kind === 'session' ? 'message' : 'session';
    let usedHome = this.boot.previousDaemon ||
      [...perRunState, other + '-sequence.json', other + '-sequence.backup.json'].some(name => names.includes(name));
    const auditFiles = names.filter(name => auditName.test(name));
    usedHome ||= auditFiles.some(name => compressedArchive.test(name));
    const plain = auditFiles.filter(name => !compressedArchive.test(name));
    const scanFile = async (name: string, visit: 'session' | AuditRowVisitor) => {
      const record = openRecord(this.home, name);
      if (!record) throw new IdUnavailableError(`${name} moved during recovery. Finish rotating the audit history and retry.`);
      const current = () => ordinaryEntry(join(this.home.verifiedHome(), name), name);
      const activeName = process.platform === 'win32' ? name.toLowerCase() : name;
      const tracking = this.auditHistory && activeName === 'audit.log'
        ? new AuditScan(record.fd, record.stat, current) : undefined;
      const untrack = tracking && this.auditHistory!.track(tracking);
      try {
        if (name !== 'audit.log' || record.stat.size > 0n || !this.boot.newAuditPlaceholder) usedHome = true;
        const { highest, skippedLines, peakLineBytes } = await scanIdAudit(record.fd, visit, record.stat.size, tracking?.observe);
        if (tracking) this.assertOwner();
        const unchanged = tracking ? tracking.unchanged() : sameAuditFile(record.stat, current());
        if (!unchanged) {
          throw new IdUnavailableError(`${name} changed during recovery. Finish writing the audit history and retry.`);
        }
        if (visit === 'session') this.observe(highest);
        if (skippedLines) this.logger.warn(`Skipped overlong lines in ${name} during ${this.kind} id recovery.`, { skippedLines, peakLineBytes });
      } catch (error) {
        throw readFailure(name, error);
      } finally { untrack?.(); closeRecord(record.fd, name); }
    };
    const scan = async (visit: 'session' | AuditRowVisitor) => {
      for (const name of plain) await scanFile(name, visit);
    };
    if (this.kind === 'message') {
      plain.sort(auditFileOrder);
      const position = await recoverMessagePosition(scan, this.maximum);
      this.previous = position.value;
      this.cycle = position.cycle;
    } else {
      await scan('session');
    }
    return usedHome;
  }

  private observe(n: number): void {
    this.previous = Math.max(this.previous, Math.min(n, this.maximum));
  }

  protected reserve(next: number, cycle = this.cycle, prepared?: Map<string, PreparedSequenceRecord>): void {
    for (const name of this.records) this.save(name, next, cycle, prepared?.get(name));
    this.cycle = cycle;
    this.last = next;
  }

  private save(name: string, value: number, cycle: bigint, prepared?: PreparedSequenceRecord): void {
    try {
      const file = join(this.home.verifiedHome(), name);
      const checkTarget = () => {
        const entry = ordinaryEntry(file, name);
        if (entry && (entry.mode & 0o222n) === 0n) {
          throw new IdUnavailableError(`${name} is read-only. Restore write access to ${name} and retry. Keep both sequence copies.`);
        }
      };
      checkTarget();
      const beforePublish = (retry: boolean) => {
        this.assertOwner();
        if (retry) checkTarget();
      };
      // Both copies can be valid after a partial write or a restore. The
      // wrap count orders them even when the newer message number is lower.
      const record = cycle === 0n ? value : { cycle: String(cycle), value };
      if (prepared) prepared.write(record, beforePublish);
      else writePrivateRecord(file, record, beforePublish, true);
    } catch (error) {
      if (isHomeError(error) || error instanceof IdUnavailableError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      let repair = `Restore write access to ${name} and its directory, and release any file lock`;
      if (code === 'ENOSPC' || code === 'EDQUOT') repair = 'The volume is full. Free space in the volume or quota';
      if (code === 'EROFS') repair = 'The volume is read-only. Restore write access to the volume';
      throw new IdUnavailableError(`Cannot write ${name} in the ShellPuppet home. ${repair} and retry. Keep both sequence copies and the audit history.`, { cause: error });
    }
  }
}
