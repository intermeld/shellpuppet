import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SessionIds } from '../../src/daemon/sessionIds.js';

let home: string;
const allocator = () => new SessionIds({ homePath: home, verifiedHome: () => home }, () => {});
beforeEach(() => { home = fs.mkdtempSync(join(tmpdir(), 'session-sequence-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

it('recovers a partially published reservation and refuses starts while a record cannot be read', () => {
  const ids = allocator();
  expect(ids.next()).toBe('s1');
  const backup = join(home, 'session-sequence.backup.json');
  fs.unlinkSync(backup);
  fs.mkdirSync(backup);
  expect(() => ids.next()).toThrow();
  const successor = allocator();
  expect(() => successor.next()).toThrow();
  fs.rmdirSync(backup);
  expect(successor.next()).toBe('s3');
  expect(successor.earlierRunError('s1')).toContain('earlier daemon run');
});

it('finds earlier ids across log chunks, ignores unrelated text and tolerates incomplete JSON lines', () => {
  const file = join(home, 'audit.log');
  fs.writeFileSync(join(home, 'session-sequence.json'), '1e30');
  const row = { session: 's2', meta: { fromId: 's3', toId: 's65', data: 's999' } };
  fs.writeFileSync(file, JSON.stringify(row) + '\n{\n' + JSON.stringify({ session: 's1' }).concat('\n').repeat(5000)
    + JSON.stringify({ session: 's4', callerSession: 's33' }));
  expect(allocator().next()).toBe('s66');
});

it('refuses to wrap beyond the largest supported session number', () => {
  fs.writeFileSync(join(home, 'session-sequence.json'), String(Number.MAX_SAFE_INTEGER));
  expect(() => allocator().next()).toThrow(/exhausted/);
});
