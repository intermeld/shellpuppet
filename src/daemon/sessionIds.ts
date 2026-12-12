import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { NULL_LOGGER, type Logger } from '../core/types.js';
import { writePrivateRecord, HomeIdentityError, type VerifiedHome } from './paths.js';
import { fields, scanSessionAudit, sessionNumber } from './sessionAudit.js';

const records = ['session-sequence.json', 'session-sequence.backup.json'];
const cacheName = 'session-audit-scan.json';
const snapshotName = 'previous-sessions.json';
const perRunState = [snapshotName, cacheName, 'restart-source.json', 'launcher-claims.json', 'parent-observations.json'];
const auditName = /^audit\.log(?:[.-].+)?$/i;
const cacheThreshold = 64n * 1024n;
const missing = Symbol('missing record');

export class SessionIdUnavailableError extends Error {}

function readFailure(name: string, error: unknown): Error {
  if (error instanceof SessionIdUnavailableError) return error;
  if (error instanceof HomeIdentityError) return new SessionIdUnavailableError(
    'The ShellPuppet home changed during session id recovery. Reconnect to the daemon that owns the private home and retry.');
  return new SessionIdUnavailableError(`${name} is unreadable. Restore read access to ${name} in the ShellPuppet home and retry. Keep the sequence copies and audit history.`, { cause: error });
}

function ordinaryEntry(file: string, name: string) {
  const entry = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1n)) {
    const repair = auditName.test(name) ? 'restore its audit history as an ordinary file at this name' :
      'restore an ordinary private copy from the surviving records';
    throw new SessionIdUnavailableError(`${name} is not an ordinary, singly linked file. Preserve the entry, move it aside and ${repair} before retrying.`);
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
        throw new SessionIdUnavailableError(`${name} changed during recovery. Finish restoring the file and retry.`);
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

function fingerprint(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs].join('/');
}

function scanChecksum(through: number, files: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify([through, files])).digest('hex');
}

/** Only the daemon holding the home marker may recover or issue numbers. */
export class SessionIds {
  private last?: number;
  private previous = 0;
  private pending?: Promise<void>;

  constructor(private readonly home: VerifiedHome, private readonly assertOwner: () => void,
    private readonly logger: Logger = NULL_LOGGER,
    private readonly boot: { newAuditPlaceholder?: boolean; previousDaemon?: boolean } = {}) {}

  private checkOwner = (): void => {
    try { this.assertOwner(); } catch (error) {
      throw new SessionIdUnavailableError('Cannot verify daemon-owner and daemon.json in the ShellPuppet home. Reconnect to the daemon that owns this home and retry.', { cause: error });
    }
  };

  get ready(): boolean { return this.last !== undefined; }

  recover(): Promise<void> {
    if (this.ready) return Promise.resolve();
    return this.pending ??= this.readHistory().finally(() => { this.pending = undefined; });
  }

  private async readHistory(): Promise<void> {
    this.checkOwner();
    let names;
    try { names = fs.readdirSync(this.home.verifiedHome()); }
    catch (error) { throw readFailure('The ShellPuppet home directory', error); }
    const marks = records.map(name => readJson(this.home, name));
    const valid = marks.filter(validMark);
    const highestCopy = Math.max(-1, ...valid);
    this.observe(highestCopy);
    this.observe(savedSessionMax(readJson(this.home, snapshotName)));

    // A cache can only skip work already covered by a surviving sequence
    // copy. It is never evidence for issuing an id, even if both copies vanish.
    let covered: Record<string, unknown> = {};
    if (highestCopy >= 0 && names.includes(cacheName)) {
      try {
        const cache = fields(readJson(this.home, cacheName));
        const files = fields(cache.files);
        if (validMark(cache.through) && highestCopy >= cache.through && cache.checksum === scanChecksum(cache.through, files)) {
          covered = files;
        }
      } catch (error) { this.logger.warn('Ignoring the unreadable session audit scan cache.', { error: String(error) }); }
    }
    const checked: Record<string, string> = {};
    const audits = names.filter(name => auditName.test(name));
    let usedHome = this.boot.previousDaemon || perRunState.some(name => names.includes(name));
    let scannedLargeFile = false;
    for (const name of audits) {
      const record = openRecord(this.home, name);
      if (!record) throw new SessionIdUnavailableError(`${name} moved during recovery. Finish rotating the audit history and retry.`);
      try {
        if (name !== 'audit.log' || record.stat.size > 0n || !this.boot.newAuditPlaceholder) usedHome = true;
        const stamp = fingerprint(record.stat);
        if (record.stat.size >= cacheThreshold) checked[name] = stamp;
        if (checked[name] && covered[name] === stamp) continue;
        this.observe(await scanSessionAudit(record.fd, name));
        if (fingerprint(fs.fstatSync(record.fd, { bigint: true })) !== stamp) {
          throw new SessionIdUnavailableError(`${name} changed during recovery. Finish writing the audit history and retry.`);
        }
        if (checked[name]) scannedLargeFile = true;
      } catch (error) {
        if (error instanceof SessionIdUnavailableError) throw error;
        throw new SessionIdUnavailableError(`${name} is unreadable. Restore read access or extract an intact copy of its audit history as JSON lines in ${name}.archived. Preserve the original outside the audit filenames and retry.`, { cause: error });
      } finally { closeRecord(record.fd, name); }
    }
    this.checkOwner();
    if (usedHome && marks.every(value => value === missing)) {
      this.logger.warn(`Both ${records.join(' and ')} are missing. Recovered session number ${String(this.previous)} from the surviving history.`);
    }
    for (const [i, name] of records.entries()) {
      if (marks[i] !== this.previous && (this.previous > 0 || valid.length)) this.save(name, this.previous);
    }
    if (scannedLargeFile) {
      const cache = { through: this.previous, files: checked, checksum: scanChecksum(this.previous, checked) };
      try { writePrivateRecord(join(this.home.verifiedHome(), cacheName), cache, this.checkOwner); }
      catch (error) { this.logger.warn('Could not save the session audit scan cache. The next recovery will rescan the history.', { error: String(error) }); }
    }
    this.last = this.previous;
  }

  private observe(n: number): void {
    this.previous = Math.max(this.previous, Math.min(n, Number.MAX_SAFE_INTEGER));
  }

  earlierRunError(id: unknown): string | undefined {
    const n = sessionNumber(id);
    if (n > 0 && n <= this.previous) return `Session s${String(n)} belonged to an earlier daemon run and has ended.`;
  }

  next(): string {
    if (this.last === undefined) throw new SessionIdUnavailableError('Session id recovery is pending. Retry the session start.');
    const next = this.last + 1;
    if (!Number.isSafeInteger(next)) throw new SessionIdUnavailableError(
      'The session id sequence is exhausted. Preserve this home and its history. Use a separate ShellPuppet home for new sessions.');
    for (const name of records) this.save(name, next);
    this.last = next;
    return 's' + String(next);
  }

  private save(name: string, value: number): void {
    try {
      const file = join(this.home.verifiedHome(), name);
      const entry = ordinaryEntry(file, name);
      if (entry && (entry.mode & 0o222n) === 0n) {
        throw new SessionIdUnavailableError(`${name} is read-only. Restore write access to ${name} and retry. Keep both sequence copies.`);
      }
      writePrivateRecord(file, value, this.checkOwner, true);
    } catch (error) {
      if (error instanceof SessionIdUnavailableError) throw error;
      if (error instanceof HomeIdentityError) throw readFailure(name, error);
      const code = (error as NodeJS.ErrnoException).code;
      let repair = `Restore write access to ${name} and its directory, and release any file lock`;
      if (code === 'ENOSPC' || code === 'EDQUOT') repair = 'The volume is full. Free space in the volume or quota';
      if (code === 'EROFS') repair = 'The volume is read-only. Restore write access to the volume';
      throw new SessionIdUnavailableError(`Cannot write ${name} in the ShellPuppet home. ${repair} and retry. Keep both sequence copies and the audit history.`, { cause: error });
    }
  }
}
