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
  write('audit.log', '{"time":"2026-01-01T00:00:00Z","meta":{"messageId":"m14","text":"m800","messageIds":["m01",3,"m4294967296"]}}\n');
  write('audit.log.archived', '{"meta":{"messageId":"m999"}}'.padEnd(1024 * 1024 + 1) +
    '\n{\n{"time":"2026-01-02T00:00:00Z","meta":{"messageIds":["m14","m26"],"fromId":"m700"}}');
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

const auditRow = (id: number, second?: number, action?: string) => JSON.stringify({
  ...(second === undefined ? {} : { time: new Date(second * 1000).toISOString() }),
  action, meta: { messageId: 'm' + String(id) },
});

it.each(['one file', 'two files'])('resumes after m1 when undated rows show m5 followed by m1 in %s', async layout => {
  if (layout === 'one file') write('audit.log', [auditRow(5), auditRow(1)].join('\n'));
  else { write('audit.log.1', auditRow(5)); write('audit.log', auditRow(1)); }
  const ids = allocator(5);
  await ids.recover();
  expect.soft(ids.next(held)).toBe('m2');
  for (const name of [primary, backup]) expect(JSON.parse(read(name))).toEqual({ cycle: '1', value: 2 });
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/recovered message number 1/i));
});

it('counts wraps by record time across overlapping audit files, keeping file order for ties', async () => {
  // Chronology is m5, m1, m4 (archive), m2 (active), m3.
  write('audit.log.1', [auditRow(4, 3), auditRow(5, 1)].join('\n'));
  write('audit.log', [auditRow(1, 2), auditRow(2, 3), auditRow(3, 4)].join('\n'));
  const ids = allocator(5);
  await ids.recover();
  expect.soft(ids.next(held)).toBe('m4');
  for (const name of [primary, backup]) expect(JSON.parse(read(name))).toEqual({ cycle: '2', value: 4 });
});

it('keeps the last issued number for a history without a wrap, including later delivery references', async () => {
  write('audit.log', [auditRow(3, 1, 'msg-send'), auditRow(4, 2, 'msg-send'),
    auditRow(3, 3, 'msg-undelivered')].join('\n'));
  const ids = allocator(5);
  await ids.recover();
  expect([read(primary), read(backup)]).toEqual(['4', '4']);
  expect(ids.next(held)).toBe('m5');
});

it('uses nudge batches when only delivery references survive', async () => {
  const batch = (messageIds: string[]) => JSON.stringify({ action: 'nudge', meta: { messageIds } });
  write('audit.log', [batch(['m4', 'm5']), batch(['m1']), auditRow(6, 1, 'msg-send')].join('\n'));
  const ids = allocator(5);
  await ids.recover();
  expect(JSON.parse(read(primary))).toEqual({ cycle: '1', value: 1 });
  expect(ids.next(held)).toBe('m2');
});

it('orders a disordered history larger than a recovery page and keeps equal-time rows together', async () => {
  const rows = Array.from({ length: 9000 }, (_, i) => auditRow(i % 5 + 1, i));
  write('audit.log', rows.reverse().concat(auditRow(1, 8999)).join('\n'));
  const ids = allocator(5);
  await ids.recover();
  for (const name of [primary, backup]) expect(JSON.parse(read(name))).toEqual({ cycle: '1800', value: 1 });
  expect(ids.next(() => new Set(['m2']))).toBe('m3');
});
