import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

// Exercise startup, fallback and cleanup through the actual monitor. No
// privileged command runs. The synthetic tracer cannot observe real signals.
function trace(missing = '', timing = '') {
  const directory = mkdtempSync(join(tmpdir(), 'capture-probes-'));
  try {
    const program = `
      source scripts/ci-macos-capture-trace.sh
      node() { command node --import ./test/fixtures/ci-macos-tracer.mjs "$@"; }
      # Release the combined tracer during the fifth sleep. Resume polling
      # once the filter has either written ready or paused while draining.
      polls=0
      sleep() {
        if [[ -n "$TRACER_TIMING" && "\${FUNCNAME[1]}" == start_dtrace ]] && (( ++polls <= 5 )); then
          if (( polls < 5 )); then return 0; fi
          : > "$RUNNER_TEMP/last-interval"
          for _ in {1..50}; do
            if [[ -s "$signals" || -f "$RUNNER_TEMP/draining" ]]; then return 0; fi
            command sleep 0.05
          done
          exit 3
        fi
        command sleep 0.3
      }
      find_tracer() { printf '%s\\n' "$1"; }
      sudo() { return 1; }
      calibrate() { echo "Calibrating $1" >> "$status"; [[ "$1" == DTrace ]]; }
      (main start) && main finish success
    `;
    const result = spawnSync('bash', ['-c', program], {
      env: { ...process.env, RUNNER_TEMP: directory.replaceAll('\\', '/'), MISSING_PROBE: missing, TRACER_TIMING: timing },
      encoding: 'utf8', timeout: 15_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const commands = readFileSync(join(directory, 'commands.jsonl'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as string[]);
    const status = readFileSync(join(directory, 'vitest-macos-capture-trace-status.log'), 'utf8');
    const signals = readFileSync(join(directory, 'vitest-macos-capture-dtrace-signals.log'), 'utf8');
    return { commands, status, signals };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function boundedDTrace(args: string[]) {
  expect(args.slice(0, -1)).toEqual(['-n', '/usr/sbin/dtrace', '-q', '-n']);
  const program = args.at(-1)!;
  expect(program).toContain('dtrace:::BEGIN { started = timestamp;');
  expect(program).toContain('profile:::tick-1sec /timestamp - started >= 1500000000000/ { exit(0); }');
  expect(program).toContain('proc:::signal-send');
}

it.each(['profile:::tick-1sec', 'proc:::signal-send'])('refuses to run DTrace without %s', missing => {
  const { commands, status } = trace(missing);
  expect(commands.at(-1)).toEqual(['-n', '-T', '1500', '/usr/bin/eslogger', 'signal']);
  expect(status).not.toContain('Calibrating DTrace');
  expect(status).toContain('wait4 probes unavailable');
  for (const args of commands.slice(0, -1)) boundedDTrace(args);
}, 20_000);

it('calibrates a live DTrace session that becomes ready in the last polling interval', () => {
  const { commands, status, signals } = trace('', 'late-ready');
  expect(signals.trim()).toBe('ready');
  expect(status).toContain('Calibrating DTrace');
  expect(status).toContain('wait4 probes enabled');
  expect(commands).toHaveLength(1);
  boundedDTrace(commands[0]!);
}, 20_000);

it.each(['immediate', 'late-close'])('waits for filter exit before trying signal-only DTrace (%s)', timing => {
  const { commands, status } = trace('wait4', timing === 'immediate' ? '' : timing);
  expect(commands).toHaveLength(2);
  for (const args of commands) boundedDTrace(args);
  expect(commands[0]!.at(-1)).toContain('syscall::wait4');
  expect(commands[1]!.at(-1)).not.toContain('wait4');
  expect(status).toContain('wait4 probes unavailable');
  expect(status).toMatch(/System tracer and filter have exited\.[\s\S]*Calibrating DTrace/);
}, 20_000);

it('does not retry DTrace if the filter drains a ready record during cleanup', () => {
  const { commands, status, signals } = trace('', 'ready-on-stop');
  expect(signals.trim()).toBe('ready');
  expect(commands).toHaveLength(2);
  expect(commands[1]).toContain('/usr/bin/eslogger');
  expect(status).not.toContain('Calibrating DTrace');
}, 20_000);

it('traces every Chrome for Testing wait4 without WNOHANG and pairs returns even for selector zero', () => {
  const { commands, status } = trace();
  expect(commands).toHaveLength(1);
  boundedDTrace(commands[0]!);
  const program = commands[0]!.at(-1)!;
  expect(program).toContain('syscall::wait4:entry, syscall::wait4_nocancel:entry');
  expect(program).toContain('syscall::wait4:return, syscall::wait4_nocancel:return');
  expect(program).toContain('/execname == "Google Chrome for Testing" && (arg2 & 1) == 0/');
  expect(program).toMatch(/self->waiting = 1;\s+self->child = \(int\)arg0;/);
  expect(program).toMatch(/:return\s+\/self->waiting\//);
  expect(program).toContain('self->waiting = 0;');
  expect(status).toContain('wait4 probes enabled');
}, 20_000);
