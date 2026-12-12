import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NULL_LOGGER } from '../../src/core/types.js';
import { MessageIds } from '../../src/daemon/messageIds.js';

const primary = 'message-sequence.json';
const backup = 'message-sequence.backup.json';
let home: string;
const held = () => new Set<string>();
const warn = vi.fn();
const allocator = (limit?: number) => new MessageIds({ homePath: home, verifiedHome: () => home },
  () => {}, { ...NULL_LOGGER, warn }, {}, limit);
const write = (name: string, content: string) => writeFileSync(join(home, name), content);
const read = (name: string) => readFileSync(join(home, name), 'utf8');
beforeEach(() => { warn.mockClear(); home = mkdtempSync(join(tmpdir(), 'message-ids-')); });
afterEach(() => rmSync(home, { recursive: true, force: true }));
if (process.platform === 'win32') vi.setConfig({ testTimeout: 30_000 });

it('repairs either copy without consulting damaged audit history, including a partial wrap', async () => {
  mkdirSync(join(home, 'audit.log.1'));
  write(primary, '4294967295');
  let ids = allocator();
  await ids.recover();
  expect(read(backup)).toBe('4294967295');
  chmodSync(join(home, backup), 0o400);
  try { expect(() => ids.next(held)).toThrow(/message-sequence.backup.json.*read-only.*restore write access/i); }
  finally { chmodSync(join(home, backup), 0o600); }
  expect(JSON.parse(read(primary))).toEqual({ cycle: '1', value: 1 });
  ids = allocator();
  await ids.recover();
  expect(read(backup)).toBe(read(primary));
  expect(ids.next(held)).toBe('m2');
  unlinkSync(join(home, primary));
  ids = allocator();
  await ids.recover();
  expect(JSON.parse(read(primary))).toEqual({ cycle: '1', value: 2 });
  expect(ids.next(held)).toBe('m3');
  write(primary, '4294967295');
  ids = allocator();
  await ids.recover();
  expect(read(primary)).toBe(read(backup));
  expect(ids.next(held)).toBe('m4');
  expect(warn).not.toHaveBeenCalled();
});

it('recovers only supported message ids from bounded plain audit rows when both copies are lost', async () => {
  write(primary, '4294967296');
  write(backup, '{');
  write('audit.log.2.gz', '{"meta":{"messageId":"m900"}}');
  write('audit.log', '{"meta":{"messageId":"m14","text":"m800","messageIds":["m01",3,"m4294967296"]}}\n');
  write('audit.log.archived', '{"meta":{"messageId":"m999"}}'.padEnd(1024 * 1024 + 1) +
    '\n{\n{"meta":{"messageIds":["m26","m3"],"fromId":"m700"}}');
  const ids = allocator();
  await ids.recover();
  expect([read(primary), read(backup)]).toEqual(['26', '26']);
  expect(ids.next(held)).toBe('m27');
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/audit\.log\.archived/), expect.objectContaining({ skippedLines: 1 }));
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/message-sequence\.json.*message-sequence\.backup\.json.*26/));
});

it('reports unreadable evidence and retries recovery after the history is restored', async () => {
  const archive = join(home, 'audit.log.1');
  mkdirSync(archive);
  const ids = allocator();
  await expect(ids.recover()).rejects.toThrow(/audit\.log\.1.*ordinary file/i);
  rmSync(archive, { recursive: true });
  write('audit.log.1', '{"meta":{"messageId":"m37"}}');
  await ids.recover();
  expect(ids.next(held)).toBe('m38');
});
