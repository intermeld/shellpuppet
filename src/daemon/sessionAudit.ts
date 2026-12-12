import * as fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip } from 'node:zlib';

export function sessionNumber(id: unknown): number {
  return typeof id === 'string' && /^s[1-9][0-9]*$/.test(id) ? Number(id.slice(1)) : 0;
}

export function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

/** The caller owns the verified descriptor, including during decompression. */
function* chunks(fd: number): Generator<Buffer> {
  for (;;) {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const count = fs.readSync(fd, buffer);
    if (!count) return;
    yield buffer.subarray(0, count);
  }
}

/** Legacy runs could restart at s1 halfway through an archive. Check each JSON
 * line independently, including a final line without a trailing newline. */
export async function scanSessionAudit(fd: number, name: string): Promise<number> {
  let max = 0;
  const observe = (line: string) => {
    let row: unknown;
    try { row = JSON.parse(line); } catch { return; }
    const { session, callerSession, meta } = fields(row);
    const { fromId, toId, actorId, former, parent, recipient } = fields(meta);
    max = Math.max(max, ...[session, callerSession, fromId, toId, actorId, former, parent, recipient].map(sessionNumber));
  };
  const consume = async (source: AsyncIterable<Buffer> | Iterable<Buffer>) => {
    const decoder = new StringDecoder('utf8');
    let partial = '';
    for await (const chunk of source) {
      const lines = decoder.write(chunk).split('\n');
      partial += lines[0];
      if (lines.length === 1) continue;
      observe(partial);
      for (let i = 1; i < lines.length - 1; i++) observe(lines[i]!);
      partial = lines[lines.length - 1]!;
    }
    observe(partial + decoder.end());
  };

  const header = Buffer.alloc(6);
  const length = fs.readSync(fd, header, 0, header.length, 0);
  const magic = header.toString('hex', 0, length);
  if (magic.startsWith('1f8b')) {
    await pipeline(Readable.from(chunks(fd)), createGunzip(), consume);
  } else {
    // bzip2, xz, ZIP, Zstandard and 7-Zip containers need extraction first.
    if (['425a68', 'fd377a585a00', '504b0304', '28b52ffd', '377abcaf271c'].some(prefix => magic.startsWith(prefix))) {
      throw new Error(`Extract the audit history from ${name} before recovery.`);
    }
    await consume(chunks(fd));
  }
  return max;
}
