import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NULL_LOGGER } from '../../src/core/types.js';
import { MessageIds } from '../../src/daemon/messageIds.js';
import { ensureHome, HomeOwnershipError, writePrivateRecord } from '../../src/daemon/paths.js';
import { SessionIds } from '../../src/daemon/sessionIds.js';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

const windows = process.platform === 'win32';
const waits = [2, 4, 8, 16, 32, 64];
const rename = vi.mocked(fs.renameSync);
const fault = (code: string) => Object.assign(new Error(code), { code });
let home: string;
beforeEach(() => {
  // The daemon hands on the full path, also where TEMP is a short Windows name.
  home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'private-record-')));
  if (windows) ensureHome(home);
}, 30_000);
afterEach(() => {
  rename.mockReset();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

it('publishes the same private file on the last Windows rename attempt', () => {
  const target = join(home, 'previous-sessions.json');
  const save = () => writePrivateRecord(target, { version: 1 });
  for (const code of ['EPERM', 'EACCES', 'EBUSY', 'EPERM', 'EACCES', 'EBUSY']) {
    rename.mockImplementationOnce(() => { throw fault(code); });
  }
  if (!windows) {
    expect(save).toThrow('EPERM');
    expect(rename).toHaveBeenCalledTimes(1);
    return;
  }
  const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
  save();
  expect(wait.mock.calls.map(args => args[3])).toEqual(waits);
  expect(rename).toHaveBeenCalledTimes(7);
  expect(new Set(rename.mock.calls.map(([from]) => from)).size).toBe(1);
  expect(fs.readFileSync(target, 'utf8')).toBe('{"version":1}');
});

it('stops at the last refusal and reports space and volume errors immediately', async () => {
  const ids = new SessionIds({ homePath: home, verifiedHome: () => home }, () => {});
  await ids.recover();
  const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
  for (const code of ['ENOSPC', 'EDQUOT', 'EROFS', 'EBUSY']) {
    wait.mockClear();
    rename.mockClear().mockImplementation(() => { throw fault(code); });
    expect(() => ids.next()).toThrow(code === 'EBUSY' ? /Cannot write session-sequence\.json.*release any file lock and retry/ :
      code === 'EROFS' ? /volume is read-only/ : /volume is full/);
    const expected = windows && code === 'EBUSY' ? waits : [];
    expect(wait.mock.calls.map(args => args[3])).toEqual(expected);
    expect(rename).toHaveBeenCalledTimes(expected.length + 1);
    expect(fs.readdirSync(home).filter(name => name.includes('sequence'))).toEqual([]);
  }
  rename.mockReset();
  expect(ids.next()).toBe('s1');
});

it.runIf(windows).each(['session', 'message'])('checks ownership again before retrying a %s reservation', async kind => {
  const directory = { homePath: home, verifiedHome: () => home };
  const lost = new HomeOwnershipError('The daemon no longer owns the home.');
  const owner = vi.fn(() => {});
  const ids = kind === 'session' ? new SessionIds(directory, owner) : new MessageIds(directory, owner, NULL_LOGGER, {});
  await ids.recover();
  if (ids instanceof MessageIds) await ids.prepare();
  rename.mockImplementationOnce(() => {
    owner.mockImplementation(() => { throw lost; });
    throw fault('EPERM');
  });
  try {
    expect(() => ids.next(() => new Set<string>())).toThrow(lost);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(home).filter(name => name.includes('sequence'))).toEqual([]);
  } finally { if (ids instanceof MessageIds) await ids.close(); }
});

it.runIf(windows)('preserves a read-only counter and a substituted temporary file during a retry', async () => {
  const ids = new SessionIds({ homePath: home, verifiedHome: () => home }, () => {});
  await ids.recover();
  expect(ids.next()).toBe('s1');
  const primary = join(home, 'session-sequence.json');
  rename.mockImplementationOnce(() => {
    fs.chmodSync(primary, 0o400);
    throw fault('EACCES');
  });
  try { expect(() => ids.next()).toThrow(/session-sequence.json is read-only/); }
  finally { fs.chmodSync(primary, 0o600); }

  let replacement = '';
  rename.mockImplementationOnce(from => {
    replacement = String(from);
    fs.renameSync(from, join(home, 'original'));
    fs.writeFileSync(from, '99');
    throw fault('EBUSY');
  });
  expect(() => ids.next()).toThrow(/Cannot write session-sequence.json/);
  expect(fs.readFileSync(replacement, 'utf8')).toBe('99');
  expect(fs.readFileSync(primary, 'utf8')).toBe('1');
  expect(ids.next()).toBe('s2');
});
