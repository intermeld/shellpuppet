import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NULL_LOGGER } from '../../src/core/types.js';
import { SessionIds } from '../../src/daemon/sessionIds.js';
import { HomeIdentityError, HomeOwnershipError } from '../../src/daemon/paths.js';
import { scanIdAudit } from '../../src/daemon/sessionAudit.js';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});
// These fixtures exercise the real Windows ACL helper for each private home.
if (process.platform === 'win32') vi.setConfig({ testTimeout: 30_000 });

let home: string;
const warn = vi.fn();
const allocator = () => new SessionIds({ homePath: home, verifiedHome: () => home }, () => {}, { ...NULL_LOGGER, warn });
async function recovered() {
  const ids = allocator();
  await ids.recover();
  return ids;
}
beforeEach(() => { home = fs.mkdtempSync(join(tmpdir(), 'session-sequence-')); });
beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

it('preserves a home verification refusal during recovery and an ownership refusal before publication', async () => {
  const identityError = new HomeIdentityError('Cannot verify owner-only permissions.');
  const verifiedHome = vi.fn(() => home).mockImplementationOnce(() => { throw identityError; });
  const assertOwner = vi.fn(() => {});
  const ids = new SessionIds({ homePath: home, verifiedHome }, assertOwner);
  await expect(ids.recover()).rejects.toBe(identityError);
  await ids.recover();
  const ownershipError = new HomeOwnershipError('The daemon no longer owns the home.');
  assertOwner.mockImplementationOnce(() => { throw ownershipError; });
  expect(() => ids.next()).toThrow(ownershipError);
  expect(fs.existsSync(join(home, 'session-sequence.json'))).toBe(false);
  expect(ids.next()).toBe('s1');
});

it('recovers a partially published reservation and refuses starts while a record cannot be read', async () => {
  const ids = await recovered();
  expect(ids.next()).toBe('s1');
  const backup = join(home, 'session-sequence.backup.json');
  fs.unlinkSync(backup);
  fs.mkdirSync(backup);
  expect(() => ids.next()).toThrow();
  const successor = allocator();
  await expect(successor.recover()).rejects.toThrow(/session-sequence\.backup\.json.*ordinary/);
  fs.rmdirSync(backup);
  await successor.recover();
  expect(successor.next()).toBe('s3');
  expect(successor.earlierRunError('s1')).toContain('earlier daemon run');
});

it('finds earlier ids across log chunks, ignores unrelated text and tolerates incomplete JSON lines', async () => {
  const file = join(home, 'audit.log');
  fs.writeFileSync(join(home, 'session-sequence.json'), '1e30');
  const row = { session: 's2', meta: { fromId: 's3', toId: 's65', data: 's999' } };
  fs.writeFileSync(file, JSON.stringify(row) + '\n{\n' + JSON.stringify({ session: 's1' }).concat('\n').repeat(5000)
    + JSON.stringify({ session: 's4', callerSession: 's33' }));
  expect((await recovered()).next()).toBe('s66');
});

it('refuses to wrap beyond the largest supported session number', async () => {
  fs.writeFileSync(join(home, 'session-sequence.json'), String(Number.MAX_SAFE_INTEGER));
  const ids = await recovered();
  expect(() => ids.next()).toThrow(/exhausted/);
});

it.each(['audit.log.archived', 'audit.log-20261212'])(
  'recovers valid lines on both sides of damage in %s and reports the loss of both copies', async name => {
    const rows = '{"session":"s41"}\n{"broken"\n{"callerSession":"s85"}\n{';
    fs.writeFileSync(join(home, name), rows);
    const ids = await recovered();
    expect(ids.next()).toBe('s86');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/session-sequence\.json.*session-sequence\.backup\.json.*recovered session number 85/i));
  });

it.each(['audit.log', 'previous-sessions.json', 'restart-source.json'])(
  'warns and continues at zero when %s is the only surviving evidence', async name => {
    fs.writeFileSync(join(home, name), '');
    expect((await recovered()).next()).toBe('s1');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/both .*missing.*recovered session number 0/i));
  });

it('keeps a fresh home quiet and repairs one missing copy without reporting both lost', async () => {
  expect((await recovered()).next()).toBe('s1');
  fs.unlinkSync(join(home, 'session-sequence.json'));
  expect((await recovered()).next()).toBe('s2');
  expect(warn).not.toHaveBeenCalled();
});

it('issues s2 when both valid sequence copies have been rolled back to 1 in the D1 home', async () => {
  fs.writeFileSync(join(home, 'session-sequence.json'), '1');
  fs.writeFileSync(join(home, 'session-sequence.backup.json'), '1');
  fs.writeFileSync(join(home, 'audit.log.archived'), '{"session":"s73"}\n'.repeat(5000));
  expect((await recovered()).next()).toBe('s2');
  expect(fs.existsSync(join(home, 'session-audit-scan.json'))).toBe(false);
});

it.each(['missing copies', 'malformed copies'])('recovers s74 from the D1 archive with %s', async state => {
  if (state === 'malformed copies') {
    fs.writeFileSync(join(home, 'session-sequence.json'), '{');
    fs.writeFileSync(join(home, 'session-sequence.backup.json'), '[');
  }
  fs.writeFileSync(join(home, 'audit.log.archived'), '{"session":"s73"}\n'.repeat(5000));
  const ids = await recovered();
  expect(fs.readFileSync(join(home, 'session-sequence.json'), 'utf8')).toBe('73');
  expect(fs.readFileSync(join(home, 'session-sequence.backup.json'), 'utf8')).toBe('73');
  expect(ids.next()).toBe('s74');
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/session-sequence\.json.*session-sequence\.backup\.json.*recovered session number 73/i));
  expect(fs.existsSync(join(home, 'session-audit-scan.json'))).toBe(false);
});

it.each([['{', '12'], ['12', '3'], ['3', '12']])(
  'uses sequence copies %s and %s without opening audit files or a legacy cache', async (primary, backup) => {
    fs.writeFileSync(join(home, 'session-sequence.json'), primary);
    fs.writeFileSync(join(home, 'session-sequence.backup.json'), backup);
    const ignored = ['audit.log', 'audit.log.archived', 'audit.log-20261212', 'session-audit-scan.json'].map(name => join(home, name));
    for (const file of ignored) fs.writeFileSync(file, '{"session":"s73"}');
    vi.mocked(fs.openSync).mockClear();
    expect((await recovered()).next()).toBe('s13');
    const opened = vi.mocked(fs.openSync).mock.calls.map(([file]) => file);
    expect(opened).toContain(join(home, 'session-sequence.backup.json'));
    for (const file of ignored) expect(opened).not.toContain(file);
  });

it('ignores compressed archives including a gzip file renamed as a plain archive', async () => {
  const compressed = join(home, 'audit.log.2.gz');
  fs.writeFileSync(compressed, gzipSync('{"session":"s90"}'));
  fs.copyFileSync(compressed, join(home, 'audit.log.archived'));
  fs.writeFileSync(join(home, 'audit.log'), '{"session":"s18"}');
  vi.mocked(fs.openSync).mockClear();
  expect((await recovered()).next()).toBe('s19');
  expect(vi.mocked(fs.openSync).mock.calls.map(([file]) => file)).not.toContain(compressed);
});

it('bounds line accumulation across a large archive and counts overlong lines through EOF', async () => {
  const limit = 1024 * 1024;
  const archive = join(home, 'audit.log.large');
  const fd = fs.openSync(archive, 'w+');
  try {
    const block = Buffer.alloc(64 * 1024, ' ');
    const row = '{"session":"s73"}';
    fs.writeSync(fd, '{"session":"s42"}\n');
    fs.writeSync(fd, '{"session":"s99"}'.padEnd(limit + 1) + '\n');
    for (let i = 0; i < 256; i++) fs.writeSync(fd, block);
    fs.writeSync(fd, '\n{\n' + row.padEnd(limit) + '\n');
    for (let i = 0; i < 17; i++) fs.writeSync(fd, block);
  } finally { fs.closeSync(fd); }
  const input = fs.openSync(archive, 'r');
  try {
    expect(await scanIdAudit(input, 'session', Number.MAX_SAFE_INTEGER)).toEqual({ highest: 73, skippedLines: 3, peakLineBytes: limit });
  } finally { fs.closeSync(input); }
  expect((await recovered()).next()).toBe('s74');
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('audit.log.large'), { skippedLines: 3, peakLineBytes: limit });
});

it('retains only the longest line as a plain archive grows', async () => {
  const file = join(home, 'audit.log');
  const row = '{"session":"s49","note":"café"}';
  fs.writeFileSync(file, row + '\n');
  const scan = async () => {
    const fd = fs.openSync(file, 'r');
    try { return await scanIdAudit(fd, 'session', Number.MAX_SAFE_INTEGER); } finally { fs.closeSync(fd); }
  };
  const peakLineBytes = Buffer.byteLength(row);
  expect(await scan()).toEqual({ highest: 49, skippedLines: 0, peakLineBytes });
  const block = (row + '\n').repeat(1024);
  const fd = fs.openSync(file, 'a');
  try {
    for (let i = 0; i < 128; i++) fs.writeSync(fd, block);
    fs.writeSync(fd, '{"session":"s73"}');
  } finally { fs.closeSync(fd); }
  expect(await scan()).toEqual({ highest: 73, skippedLines: 0, peakLineBytes });
});
