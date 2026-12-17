import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unfinishedFiles } from './ci-test-progress.mjs';

test('reports unfinished files and cases after interleaved progress and a partial write', () => {
  const timestamp = '2026-12-17T12:00:00.000Z';
  const entries = [
    { event: 'START', fileId: 'a', name: '[unit] test/core/keys.test.ts', timestamp },
    { event: 'START', fileId: 'b', name: '[integration] test/integration/pty.test.ts', timestamp },
    { event: 'test-start', fileId: 'b', testId: '1', name: 'opens' },
    { event: 'test-start', fileId: 'b', testId: '2', name: 'closes' },
    { event: 'test-finish', fileId: 'b', testId: '1' },
    { event: 'FINISH', fileId: 'a' },
    { event: 'START', fileId: 'c', name: '[integration] test/integration/capture.test.ts', timestamp },
  ];
  const journal = `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n{"event":"FIN`;

  assert.deepEqual(unfinishedFiles(journal), [
    { name: '[integration] test/integration/pty.test.ts', timestamp, tests: new Map([['2', 'closes']]) },
    { name: '[integration] test/integration/capture.test.ts', timestamp, tests: new Map() },
  ]);
});

test('reports no unfinished files after a completed run or before the first event', () => {
  const journal = '{"event":"START","fileId":"a"}\n{"event":"FINISH","fileId":"a"}\n';
  assert.deepEqual(unfinishedFiles(journal), []);
  assert.deepEqual(unfinishedFiles(''), []);
});
