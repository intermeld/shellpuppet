import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { DiscoveryCleanupError } from './homeOwner.js';

export const CLEANUP_REPORT = 'SHELLPUPPET_CLEANUP_REPORT';

/** The private Windows launcher retains its start ID even if the wrapper filters the environment. */
export function cleanupReportId(attempt: string = randomUUID()): string {
  return createHash('sha256').update('cleanup-report/' + attempt).digest('hex');
}

/** The client retains the open file. A late report can only reach this launch. */
export function openCleanupReport(home: string, id: string) {
  const file = join(home, 'daemon-start.' + id);
  const fd = fs.openSync(file, 'wx+', 0o600);
  const bytes = Buffer.alloc(8);
  return {
    read(): DiscoveryCleanupError | undefined {
      if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return undefined;
      const pid = bytes.readUInt32BE();
      const port = bytes.readUInt32BE(4);
      return pid > 0 && port > 0 && port <= 65_535 ? new DiscoveryCleanupError(home, pid, port) : undefined;
    },
    close(): void {
      fs.closeSync(fd);
      // A wrapper or custom entry may have exited before opening this file.
      fs.rmSync(file, { force: true });
    },
  };
}

/** Take the client's existing file in the hardened home. Unlink it immediately
 * so that either process can exit while the other still holds its handle. */
export function takeCleanupReport(home: string, id: string | undefined): number | undefined {
  if (!id || !/^[a-f0-9]{64}$/.test(id)) return undefined;
  const file = join(home, 'daemon-start.' + id);
  let fd: number | undefined;
  try {
    const entry = fs.lstatSync(file, { bigint: true });
    if (!entry.isFile()) return undefined;
    fd = fs.openSync(file, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const opened = fs.fstatSync(fd, { bigint: true });
    if (opened.dev !== entry.dev || opened.ino !== entry.ino || opened.nlink !== 1n || opened.size !== 0n) {
      throw new Error('Invalid start report file.');
    }
    fs.unlinkSync(file);
    return fd;
  } catch {
    if (fd !== undefined) fs.closeSync(fd);
    return undefined;
  }
}

export function reportCleanupError(fd: number | undefined, error: unknown): void {
  if (fd === undefined || !(error instanceof DiscoveryCleanupError)) return;
  const bytes = Buffer.alloc(8);
  bytes.writeUInt32BE(error.pid);
  bytes.writeUInt32BE(error.port, 4);
  fs.writeSync(fd, bytes, 0, bytes.length, 0);
}
