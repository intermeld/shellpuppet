import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// Use the runner's existing output directory and test-pass selection.
export function ciTestPath(extension) {
  const { RUNNER_TEMP: temp, SP_CI_CAPTURE_PASS: pass } = process.env;
  if (temp && (pass === 'isolated' || pass === 'remaining')) return join(temp, `vitest-${pass}.${extension}`);
}

export default class CiTestProgress {
  #progressPath = ciTestPath('jsonl');

  onInit() {
    // A Windows native-worker retry starts a new Vitest process in this pass.
    if (this.#progressPath) writeFileSync(this.#progressPath, '');
  }

  onTestModuleQueued(module) {
    // This runs before the file and its setup files are imported.
    this.#reportFile('START', module);
  }

  onTestModuleEnd(module) {
    this.#reportFile('FINISH', module);
  }

  onTestCaseReady(test) {
    this.#record({ event: 'test-start', fileId: test.module.id, testId: test.id, name: test.fullName });
  }

  onTestCaseResult(test) {
    this.#record({ event: 'test-finish', fileId: test.module.id, testId: test.id });
  }

  #reportFile(event, module) {
    const timestamp = new Date().toISOString();
    const name = `[${module.project.name}] ${module.relativeModuleId}`;
    this.#record({ event, fileId: module.id, name, timestamp });
    process.stdout.write(`[vitest progress] ${timestamp} ${event} ${name}\n`);
  }

  #record(event) {
    if (this.#progressPath) appendFileSync(this.#progressPath, `${JSON.stringify(event)}\n`);
  }
}

export function unfinishedFiles(journal) {
  const active = new Map();
  const lines = journal.split('\n');
  // A runner timeout can interrupt the last write.
  lines.pop();
  for (const line of lines) {
    const { event, fileId, name, timestamp, testId } = JSON.parse(line);
    switch (event) {
      case 'START':
        active.set(fileId, { name, timestamp, tests: new Map() });
        break;
      case 'FINISH':
        active.delete(fileId);
        break;
      case 'test-start':
        active.get(fileId)?.tests.set(testId, name);
        break;
      case 'test-finish':
        active.get(fileId)?.tests.delete(testId);
        break;
    }
  }
  return [...active.values()];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const progressPath = ciTestPath('jsonl');
  let journal;
  if (progressPath) {
    try {
      journal = readFileSync(progressPath, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const files = unfinishedFiles(journal ?? '');
  if (journal === undefined) {
    process.stdout.write('The step ended before Vitest created its progress journal.\n');
  } else if (files.length === 0) {
    process.stdout.write('Vitest reported no unfinished test files.\n');
  } else {
    process.stdout.write('Vitest files still running when the step ended\n');
    for (const { name, timestamp, tests } of files) {
      process.stdout.write(`  ${name} (started ${timestamp})\n`);
      for (const test of tests.values()) process.stdout.write(`    Running test ${test}\n`);
    }
  }
}
