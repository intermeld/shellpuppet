import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NULL_LOGGER } from '../../src/core/types.js';
import { SessionIds } from '../../src/daemon/sessionIds.js';
import { scanSessionAudit } from '../../src/daemon/sessionAudit.js';

vi.mock('../../src/daemon/sessionAudit.js', { spy: true });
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

it.each(['audit.log.archived', 'audit.log-20261212', 'audit.log.1.gz'])(
  'recovers valid lines on both sides of damage in %s and reports the loss of both copies', async name => {
    const rows = '{"session":"s41"}\n{"broken"\n{"callerSession":"s85"}\n{';
    fs.writeFileSync(join(home, name), name.endsWith('.gz') ? gzipSync(rows) : rows);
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

it('skips a covered archive, scans an edited one and checks the full history when both copies are lost', async () => {
  expect((await recovered()).next()).toBe('s1');
  const archive = join(home, 'audit.log.archived');
  fs.writeFileSync(archive, '{"session":"s21"}\n'.repeat(5000));
  fs.writeFileSync(join(home, 'audit.log.2'), '{"session":"s17"}\n'.repeat(5000));
  expect((await recovered()).next()).toBe('s22');
  vi.mocked(scanSessionAudit).mockClear();
  expect((await recovered()).next()).toBe('s23');
  expect(scanSessionAudit).not.toHaveBeenCalledWith(expect.anything(), 'audit.log.archived');
  expect(scanSessionAudit).not.toHaveBeenCalledWith(expect.anything(), 'audit.log.2');
  fs.appendFileSync(archive, '{"session":"s99"}');
  expect((await recovered()).earlierRunError('s99')).toContain('earlier daemon run');
  expect(scanSessionAudit).toHaveBeenCalledWith(expect.anything(), 'audit.log.archived');
  expect(scanSessionAudit).not.toHaveBeenCalledWith(expect.anything(), 'audit.log.2');
  vi.mocked(scanSessionAudit).mockClear();
  fs.unlinkSync(join(home, 'session-sequence.json'));
  fs.unlinkSync(join(home, 'session-sequence.backup.json'));
  expect((await recovered()).next()).toBe('s100');
  expect(scanSessionAudit).toHaveBeenCalledWith(expect.anything(), 'audit.log.archived');
  expect(scanSessionAudit).toHaveBeenCalledWith(expect.anything(), 'audit.log.2');
});

it('rescans an archive when a damaged cache appears to cover a rolled back sequence copy', async () => {
  expect((await recovered()).next()).toBe('s1');
  fs.writeFileSync(join(home, 'audit.log.old'), '{"session":"s87"}\n'.repeat(5000));
  expect((await recovered()).earlierRunError('s87')).toContain('earlier daemon run');
  const file = join(home, 'session-audit-scan.json');
  const damaged = fs.readFileSync(file, 'utf8').replace('"through":87', '"through":1');
  fs.writeFileSync(file, damaged);
  fs.writeFileSync(join(home, 'session-sequence.json'), '1');
  fs.unlinkSync(join(home, 'session-sequence.backup.json'));
  expect((await recovered()).next()).toBe('s88');
});
