import * as fs from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { writePrivateRecord, type VerifiedHome } from './paths.js';

const records = ['session-sequence.json', 'session-sequence.backup.json'];

function sessionNumber(id: unknown): number {
  return typeof id === 'string' && /^s[1-9][0-9]*$/.test(id) ? Number(id.slice(1)) : 0;
}

function parseRecord(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

/** Read ordinary files in the directory the owner hardened. A sharing or
 * permission error must never look like an empty history. */
function readNumber(home: VerifiedHome, name: string, read: (fd: number) => number): number {
  const file = join(home.verifiedHome(), name);
  const entry = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!entry) return 0;
  if (!entry.isFile() || entry.nlink !== 1n) throw new Error('Expected an ordinary file for ' + name);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    home.verifiedHome();
    if (opened.dev !== entry.dev || opened.ino !== entry.ino) throw new Error(name + ' changed during recovery.');
    return read(fd);
  } finally { fs.closeSync(fd); }
}

function savedSessionMax(fd: number): number {
  const rows = fields(parseRecord(fs.readFileSync(fd, 'utf8'))).sessions;
  let max = 0;
  if (Array.isArray(rows)) {
    for (const row of rows) {
      const { id, sessionId, name } = fields(row);
      max = Math.max(max, sessionNumber(id), sessionNumber(sessionId), sessionNumber(name));
    }
  }
  return max;
}

/** Legacy runs restarted at s1, so the highest id can be anywhere in a log.
 * Keep only a chunk and the current JSON line, including a final line at EOF. */
function auditMax(fd: number): number {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const decoder = new StringDecoder('utf8');
  let max = 0;
  let partial = '';
  const observe = (line: string) => {
    const { session, callerSession, meta } = fields(parseRecord(line));
    const { fromId, toId, actorId, former, parent, recipient } = fields(meta);
    max = Math.max(max, ...[session, callerSession, fromId, toId, actorId, former, parent, recipient].map(sessionNumber));
  };
  for (;;) {
    const count = fs.readSync(fd, buffer);
    if (!count) break;
    const lines = decoder.write(buffer.subarray(0, count)).split('\n');
    partial += lines[0];
    if (lines.length === 1) continue;
    observe(partial);
    for (let i = 1; i < lines.length - 1; i++) observe(lines[i]!);
    partial = lines[lines.length - 1]!;
  }
  observe(partial + decoder.end());
  return max;
}

/** Only the daemon holding the home marker may recover or issue numbers. */
export class SessionIds {
  private last?: number;
  private previous = 0;

  constructor(private readonly home: VerifiedHome, private readonly assertOwner: () => void) {}

  recover(): void {
    this.assertOwner();
    const observe = (name: string, read: (fd: number) => number) => {
      const n = readNumber(this.home, name, read);
      this.previous = Math.max(this.previous, Math.min(n, Number.MAX_SAFE_INTEGER));
      return n;
    };
    const marks = records.map(name => observe(name, fd => {
      const value = parseRecord(fs.readFileSync(fd, 'utf8'));
      return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
    }));
    observe('previous-sessions.json', savedSessionMax);
    for (const name of fs.readdirSync(this.home.verifiedHome())) {
      if (/^audit\.log(?:\.[0-9]+)?$/.test(name)) observe(name, auditMax);
    }
    for (const [i, name] of records.entries()) {
      if (marks[i] !== this.previous) this.save(name, this.previous);
    }
    this.last = this.previous;
  }

  earlierRunError(id: unknown): string | undefined {
    const n = sessionNumber(id);
    if (n > 0 && n <= this.previous) return `Session s${String(n)} belonged to an earlier daemon run and has ended.`;
  }

  next(): string {
    if (this.last === undefined) this.recover();
    const next = this.last! + 1;
    if (!Number.isSafeInteger(next)) throw new Error('The session id sequence is exhausted.');
    // Both independent copies precede the PTY, even when auditing is off or
    // a crash happens before the first audit entry for this session.
    for (const name of records) this.save(name, next);
    this.last = next;
    return 's' + String(next);
  }

  private save(name: string, value: number): void {
    writePrivateRecord(join(this.home.verifiedHome(), name), value, this.assertOwner, true);
  }
}
