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

function highestOnLine(line: string, kind: 'session' | 'message', maximum: number): number {
  let row: unknown;
  try { row = JSON.parse(line); } catch { return 0; }
  const { session, callerSession, meta } = fields(row);
  if (kind === 'message') {
    const { messageId, messageIds } = fields(meta);
    let highest = 0;
    const observe = (id: unknown) => {
      if (typeof id !== 'string' || !/^m[1-9][0-9]*$/.test(id)) return;
      const n = Number(id.slice(1));
      if (n <= maximum) highest = Math.max(highest, n);
    };
    observe(messageId);
    if (Array.isArray(messageIds)) for (const id of messageIds) observe(id);
    return highest;
  }
  const { fromId, toId, actorId, former, parent, recipient } = fields(meta);
  return Math.max(...[session, callerSession, fromId, toId, actorId, former, parent, recipient].map(sessionNumber));
}

/** Legacy runs could restart at s1 halfway through an archive. Check each JSON
 * line independently. The caller retains ownership of the verified descriptor. */
export async function scanIdAudit(fd: number, kind: 'session' | 'message', maximum: number) {
  const result = { highest: 0, skippedLines: 0, peakLineBytes: 0 };
  const header = Buffer.alloc(6);
  const length = fs.readSync(fd, header, 0, header.length, 0);
  const magic = header.toString('hex', 0, length);
  // A compressed archive may have been renamed without its usual suffix.
  if (!length || ['1f8b', '1f9d', '425a68', 'fd377a585a00', '504b0304', '504b0506', '504b0708',
    '28b52ffd', '04224d18', '377abcaf271c'].some(prefix => magic.startsWith(prefix))) return result;

  const chunk = Buffer.allocUnsafe(64 * 1024);
  const line = Buffer.allocUnsafe(maxLineBytes);
  let used = 0;
  let discarding = false;
  const finishLine = () => {
    if (used) result.highest = Math.max(result.highest, highestOnLine(line.toString('utf8', 0, used), kind, maximum));
    used = 0;
    discarding = false;
  };
  for (;;) {
    const { bytesRead } = await read(fd, chunk, 0, chunk.length, null);
    if (!bytesRead) break;
    const data = chunk.subarray(0, bytesRead);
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
