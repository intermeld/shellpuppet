import * as fs from 'node:fs';
import { promisify } from 'node:util';

const read = promisify(fs.read);
const maxLineBytes = 1024 * 1024;

export function sessionNumber(id: unknown): number {
  return typeof id === 'string' && /^s[1-9][0-9]*$/.test(id) ? Number(id.slice(1)) : 0;
}

export function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function highestSessionNumber(row: Record<string, unknown>): number {
  const { session, callerSession, meta } = row;
  const { fromId, toId, actorId, former, parent, recipient } = fields(meta);
  return Math.max(...[session, callerSession, fromId, toId, actorId, former, parent, recipient].map(sessionNumber));
}

export type AuditRowVisitor = (row: Record<string, unknown>) => void;

/** Reduce session ids locally or visit each row for message recovery across
 * files. The caller owns the verified descriptor and checks for changes after
 * reading up to the file's opening size. */
export async function scanIdAudit(fd: number, visit: 'session' | AuditRowVisitor, size?: bigint,
  observe?: (bytes: Buffer) => void) {
  const result = { highest: 0, skippedLines: 0, peakLineBytes: 0 };
  const chunk = Buffer.allocUnsafe(64 * 1024);
  const chunkLength = BigInt(chunk.length);
  const line = Buffer.allocUnsafe(maxLineBytes);
  let used = 0;
  let discarding = false;
  const finishLine = () => {
    if (used) {
      let row: unknown;
      try { row = JSON.parse(line.toString('utf8', 0, used)); } catch { /* Skip damaged records. */ }
      if (row) {
        if (visit === 'session') result.highest = Math.max(result.highest, highestSessionNumber(fields(row)));
        else visit(fields(row));
      }
    }
    used = 0;
    discarding = false;
  };
  let remaining = size;
  let offset = 0n;
  let compressed: boolean | undefined;
  while (remaining !== 0n) {
    const length = remaining !== undefined && remaining < chunkLength ? Number(remaining) : chunk.length;
    const { bytesRead } = await read(fd, chunk, 0, length, offset);
    if (!bytesRead) break;
    offset += BigInt(bytesRead);
    if (remaining !== undefined) remaining -= BigInt(bytesRead);
    const data = chunk.subarray(0, bytesRead);
    observe?.(data);
    if (compressed === undefined) {
      // A compressed archive may have been renamed without its usual suffix.
      const magic = data.toString('hex', 0, 6);
      compressed = ['1f8b', '1f9d', '425a68', 'fd377a585a00', '504b0304', '504b0506', '504b0708',
        '28b52ffd', '04224d18', '377abcaf271c'].some(prefix => magic.startsWith(prefix));
      if (compressed && !observe) return result;
    }
    if (compressed) continue;
    let start = 0;
    while (start < data.length) {
      const newline = data.indexOf(0x0a, start);
      const end = newline === -1 ? data.length : newline;
      if (!discarding) {
        if (used + end - start <= maxLineBytes) {
          used += data.copy(line, used, start, end);
          result.peakLineBytes = Math.max(result.peakLineBytes, used);
        } else {
          result.skippedLines++;
          discarding = true;
          used = 0;
        }
      }
      if (newline === -1) break;
      finishLine();
      start = newline + 1;
    }
  }
  finishLine();
  return result;
}
