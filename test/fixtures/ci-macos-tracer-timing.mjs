// Synchronise the combined tracer and its filter with the controller's last
// sleep. Only the synthetic tracer runs with node -e.
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';

async function waitFor(file) {
  const path = join(process.env.RUNNER_TEMP, file);
  for (let i = 0; i < 500; i++) {
    if (existsSync(path)) return;
    await sleep(10);
  }
  throw new Error(`Missing controller event: ${file}`);
}

async function drain() {
  writeFileSync(join(process.env.RUNNER_TEMP, 'draining'), '');
  await waitFor('vitest-macos-capture-tracer/stop');
}

if (!process.argv[1]) {
  await waitFor('last-interval');
} else if (process.env.TRACER_TIMING === 'late-close') {
  // Keep the real filter alive after the rejected tracer closes its pipe.
  process.stdin.once('end', drain);
} else if (process.env.TRACER_TIMING === 'ready-on-stop') {
  // Leave the ready record in the pipe until cleanup starts.
  await once(process.stdin, 'readable');
  await drain();
}
