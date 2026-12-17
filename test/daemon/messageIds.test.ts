import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NULL_LOGGER } from '../../src/core/types.js';
import { ConfigPermissions } from '../../src/daemon/configWatcher.js';
import { MessageIds } from '../../src/daemon/messageIds.js';
import { HomeIdentityError, HomeOwnershipError } from '../../src/daemon/paths.js';
import * as audit from '../../src/daemon/sessionAudit.js';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, lstatSync: vi.fn(actual.lstatSync) };
});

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

it('preserves a home verification failure during recovery and an ownership refusal before publication', async () => {
  const identity = new HomeIdentityError('Cannot verify owner-only permissions.');
  const verifiedHome = vi.fn(() => home).mockImplementationOnce(() => { throw identity; });
  const assertOwner = vi.fn(() => {});
  const ids = new MessageIds({ homePath: home, verifiedHome }, assertOwner, NULL_LOGGER, {});
  await expect(ids.recover()).rejects.toBe(identity);
  await ids.recover();
  const refusal = new HomeOwnershipError('This daemon no longer owns the discovery record.');
  assertOwner.mockImplementationOnce(() => { throw refusal; });
  expect(() => ids.next(held)).toThrow(refusal);
  for (const name of [primary, backup]) expect(existsSync(join(home, name))).toBe(false);
  expect(ids.next(held)).toBe('m1');
});

it.runIf(process.platform === 'win32')('refuses admission when preparing a counter file fails home verification', async () => {
  const identity = new HomeIdentityError('Cannot verify owner-only permissions.');
  const verifiedHome = vi.fn(() => home);
  const ids = new MessageIds({ homePath: home, verifiedHome }, () => {}, NULL_LOGGER, {});
  await ids.recover();
  verifiedHome.mockImplementation(() => { throw identity; });
  const send = vi.fn();
  await expect(ids.admit(send)).rejects.toBe(identity);
  expect(send).not.toHaveBeenCalled();
});

it('shares a single recovery between the first sends and refuses synchronous allocation until it finishes', async () => {
  write('audit.log', '{"action":"msg-send","meta":{"messageId":"m27"}}\n');
  const ids = allocator();
  const scans = vi.spyOn(audit, 'scanIdAudit');
  const issued: string[] = [];
  const send = () => { issued.push(ids.next(held)); };
  try {
    const pending = Promise.all([ids.admit(send), ids.admit(send)]);
    expect(() => ids.next(held)).toThrow(/recovery is pending/i);
    expect(issued).toEqual([]);
    await pending;
    expect(scans).toHaveBeenCalledTimes(1);
    expect(issued).toEqual(['m28', 'm29']);
    for (const name of [primary, backup]) expect(read(name)).toBe('29');
  } finally { scans.mockRestore(); await ids.close(); }
});

it('refuses a send if audit verification overruns its deadline before the timer can run', async () => {
  write('audit.log', '{"action":"msg-send","meta":{"messageId":"m27"}}\n');
  const ids = allocator();
  let time = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => time);
  const scan = audit.scanIdAudit;
  const scans = vi.spyOn(audit, 'scanIdAudit').mockImplementation(async (...args) => {
    const result = await scan(...args);
    time = 2_001;
    return result;
  });
  const send = vi.fn(() => ids.next(held));
  try {
    await expect(ids.admit(send)).rejects.toThrow(/recovery is pending/i);
    expect(send).not.toHaveBeenCalled();
    await ids.admit(send);
    expect(send).toHaveReturnedWith('m28');
  } finally { clock.mockRestore(); scans.mockRestore(); await ids.close(); }
});

it('treats an unreadable home directory as a verification failure when reserving an id', async () => {
  const permissions = new ConfigPermissions(home);
  try {
    await permissions.secureHome();
    const ids = new MessageIds(permissions, () => {}, NULL_LOGGER, {});
    await ids.recover();
    vi.mocked(lstatSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('Cannot inspect the home directory.'), { code: 'EACCES' });
    });
    expect(() => ids.next(held)).toThrow(HomeIdentityError);
    expect(existsSync(join(home, primary))).toBe(false);
    expect(ids.next(held)).toBe('m1');
  } finally { permissions.close(); }
});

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
  write('audit.log.archived', '{"meta":{"messageId":"m999"}}'.padEnd(1024 * 1024 + 1) +
    '\n{\n{"meta":{"messageId":"m14","text":"m800","messageIds":["m01",3,"m4294967296"]}}\n');
  write('audit.log', '{"meta":{"messageIds":["m14","m26"],"fromId":"m700"}}');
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

it('counts decreases in numbered rotation and line order across clock changes', async () => {
  write('audit.log.1', auditRow(1, 3, 'msg-send'));
  write('audit.log.10', auditRow(5, 5, 'msg-send'));
  write('audit.log.2', auditRow(3, 4, 'msg-send'));
  write('audit.log', [auditRow(4, 2, 'msg-send'), auditRow(2, 1, 'msg-send')].join('\n'));
  const ids = allocator(5);
  await ids.recover();
  for (const name of [primary, backup]) expect(JSON.parse(read(name))).toEqual({ cycle: '3', value: 2 });
  expect(ids.next(held)).toBe('m3');
});

it('keeps the last issued number for a history without a wrap, including later delivery references', async () => {
  write('audit.log', [auditRow(3, 1, 'msg-send'), auditRow(4, 2, 'msg-send'),
    auditRow(3, 3, 'msg-undelivered')].join('\n'));
  const ids = allocator(5);
  await ids.recover();
  expect([read(primary), read(backup)]).toEqual(['4', '4']);
  expect(ids.next(held)).toBe('m5');
});

const notice = (id: number, outcome: string) => JSON.stringify({
  action: 'parent-notice', meta: { messageId: 'm' + String(id), outcome },
});

it('recovers an accepted parent notice as the first issuance after a wrap', async () => {
  write('audit.log', [auditRow(5, 1, 'msg-send'), notice(1, 'accepted')].join('\n'));
  const ids = allocator(5);
  await ids.recover();
  expect.soft(ids.next(held)).toBe('m2');
  for (const name of [primary, backup]) expect(JSON.parse(read(name))).toEqual({ cycle: '1', value: 2 });
});

it('keeps the last accepted notice when an older notice is withdrawn', async () => {
  write('audit.log', [notice(4, 'accepted'), notice(5, 'accepted'), notice(4, 'withdrawn')].join('\n'));
  const ids = allocator(5);
  await ids.recover();
  expect.soft([read(primary), read(backup)]).toEqual(['5', '5']);
  expect(ids.next(held)).toBe('m1');
});

it('starts at m1 when only references and invalid issuances survive', async () => {
  const batch = (messageIds: string[]) => JSON.stringify({ action: 'nudge', meta: { messageIds } });
  write('audit.log', [batch(['m4', 'm5']), notice(3, 'withdrawn'), auditRow(2, 1, 'msg-read'),
    notice(4, 'refused'), auditRow(6, 1, 'msg-send')].join('\n'));
  const ids = allocator(5);
  await ids.recover();
  expect(ids.next(held)).toBe('m1');
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/recovered message number 0/i));
});

it('scans 50,000 reverse-timestamp sends once and resumes after the last appended id', async () => {
  const rows = Array.from({ length: 50_000 }, (_, i) => auditRow(i % 5 + 1, 50_000 - i, 'msg-send'));
  write('audit.log', rows.join('\n'));
  const ids = allocator(5);
  const scans = vi.spyOn(audit, 'scanIdAudit');
  try {
    await ids.recover();
    expect(scans).toHaveBeenCalledTimes(1);
  } finally { scans.mockRestore(); }
  for (const name of [primary, backup]) expect(JSON.parse(read(name))).toEqual({ cycle: '9999', value: 5 });
  expect(ids.next(() => new Set(['m1']))).toBe('m2');
});
