import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const filter = fileURLToPath(new URL('../../scripts/ci-macos-capture-filter.mjs', import.meta.url));

function filtered(mode: string, lines: string[]): string[] {
  const result = spawnSync(process.execPath, [filter, mode], {
    input: lines.join('\n') + '\n', encoding: 'utf8', timeout: 5_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe('');
  return result.stdout.trim().split(/\r?\n/);
}

it('outputs only allowlisted DTrace signal fields', () => {
  expect(filtered('dtrace', [
    'ready',
    '123\tnode\t456\t9\tGoogle Chrome',
    '0\tkernel_task\t789\t15\tChrome Helper',
    '123\t/private/path\t456\t9\t--token=private-value',
    '123\tnode\t/private/path\t9\tChrome',
    '123\tnode\t456\t9\tChrome\tprivate-extra-field',
    '    /private/path/pty.node`private-stack',
    'dtrace: error: private-command-line',
  ])).toEqual([
    'ready',
    'sender=123 name=node target=456 sig=9 targetName=Google Chrome',
    'sender=0 name=kernel_task target=789 sig=15 targetName=Chrome Helper',
    'sender=123 name=unknown target=456 sig=9 targetName=unknown',
  ]);
});

it('keeps the signed wait4 selector for a child, any child or a process group on entry and return', () => {
  expect(filtered('dtrace', [
    'wait4-entry\t123\t456\t1797855908010',
    'wait4-return\t123\t456\t1797855908012',
    'wait4-entry\t123\t0\t1797855908013',
    'wait4-return\t123\t0\t1797855908014',
    'wait4-entry\t0\t456\t1797855908013',
    'wait4-entry\t123\t-1\t1797855908015',
    'wait4-return\t123\t-1\t1797855908016',
    'wait4-entry\t123\t-989\t1797855908017',
    'wait4-return\t123\t-989\t1797855908018',
    'wait4-entry\t-1\t456\t1797855908013',
    'wait4-entry\t123\t\t1797855908013',
    'wait4-entry\t123\t-2147483649\t1797855908013',
    'wait4-entry\t123\t2147483648\t1797855908013',
    'wait4-entry\t123\t-1.5\t1797855908013',
    'wait4-entry\t123\tprivate\t1797855908013',
    'wait4-entry\t123\t456\tprivate',
    'wait4-private\t123\t456\t1797855908013',
    'wait4-return\t123\t456\t1797855908013\tprivate',
  ])).toEqual([
    'wait4-entry pid=123 child=456 atMs=1797855908010',
    'wait4-return pid=123 child=456 atMs=1797855908012',
    'wait4-entry pid=123 child=0 atMs=1797855908013',
    'wait4-return pid=123 child=0 atMs=1797855908014',
    'wait4-entry pid=123 child=-1 atMs=1797855908015',
    'wait4-return pid=123 child=-1 atMs=1797855908016',
    'wait4-entry pid=123 child=-989 atMs=1797855908017',
    'wait4-return pid=123 child=-989 atMs=1797855908018',
  ]);
});

it('extracts Endpoint Security identities without emitting executable paths or other fields', () => {
  const event = {
    time: 'private-time',
    process: { audit_token: { pid: 123 }, executable: { path: '/private/runner/node' }, args: ['private-arg'] },
    event: { signal: { sig: 9, target: { audit_token: { pid: 456, pidversion: 17 },
      executable: { path: '/private/Chrome.app/Contents/MacOS/Google Chrome' }, ppid: 999 } } },
    environment: ['SECRET=private-value'],
  };
  expect(filtered('eslogger', [JSON.stringify(event), 'malformed private JSON',
    JSON.stringify({ ...event, process: { ...event.process, executable: { path: '/private/runner/node\n' } } }),
    JSON.stringify({ ...event, event: { signal: { sig: 0, target: event.event.signal.target } } }),
  ])).toEqual([
    'sender=123 name=node target=456 sig=9 targetName=Google Chrome',
    'sender=123 name=unknown target=456 sig=9 targetName=Google Chrome',
  ]);
});

it('keeps only recognised sender and target names in both signal sources', () => {
  const signals = [
    ['AcmeCustomer42', 'Google Chrome for Testing Helper (AcmeCustomer42)'],
    ['node-client-123', 'Payroll Sync'],
    ['Runner.Worker', 'node'],
    ['Google Chrome for Testing', 'Google Chrome for Testing Helper (Renderer)'],
    ['launchd', 'Google Chrome fo'],
  ] as const;
  const expected = [
    'sender=123 name=unknown target=456 sig=15 targetName=unknown',
    'sender=123 name=unknown target=456 sig=15 targetName=unknown',
    'sender=123 name=Runner.Worker target=456 sig=15 targetName=node',
    'sender=123 name=Google Chrome for Testing target=456 sig=15 targetName=Google Chrome for Testing Helper (Renderer)',
    'sender=123 name=launchd target=456 sig=15 targetName=Google Chrome fo',
  ];
  const image = (pid: number, name: string) => ({ audit_token: { pid }, executable: { path: '/private/' + name } });
  expect.soft(filtered('dtrace', signals.map(([sender, target]) => ['123', sender, '456', '15', target].join('\t')))).toEqual(expected);
  expect(filtered('eslogger', signals.map(([sender, target]) => JSON.stringify({
    process: image(123, sender), event: { signal: { sig: 15, target: image(456, target) } },
  })))).toEqual(expected);
});

it('classifies unified logs and drops free text, paths, arguments and unrecognised records', () => {
  const timestamp = '2026-12-19 08:55:27.123456+0000';
  const entry = (name: string, message: string) => JSON.stringify({
    timestamp, processImagePath: `/private/System/${name}`, eventMessage: message,
    processID: 999, subsystem: 'private-subsystem', senderImagePath: '/private/sender',
    formatString: 'private-format', args: ['private-arg'], environment: ['SECRET=private-value'],
  });
  const secret = '/Users/private/profile --token=private-value SECRET=private-value';
  expect(filtered('os', [
    entry('kernel', `memorystatus: killing process 456 [Google Chrome] ${secret}`),
    entry('kernel', `jetsam killed pid=457 ${secret}`),
    entry('kernel', `memory pressure ${secret}`),
    entry('amfid', `AMFI: [pid 458] invalid code signature ${secret}`),
    entry('sandboxd', `Sandbox: Google Chrome(459) deny file ${secret}`),
    entry('runningboardd', `termination requested for target pid=460 ${secret}`),
    entry('ReportCrash', `termination of Chrome ${secret}`),
    entry('launchd', `Chrome command line ${secret}`),
    entry('private-program', `termination of Chrome ${secret}`),
    JSON.stringify({ timestamp: secret, processImagePath: '/kernel', eventMessage: 'memorystatus: killing process 17' }),
    JSON.stringify({ timestamp: timestamp + '\n', processImagePath: '/kernel', eventMessage: 'memorystatus: killing process 17' }),
    `malformed ${secret}`,
  ])).toEqual([
    JSON.stringify({ timestamp, process: 'kernel', kind: 'memorystatus', targetPid: 456 }),
    JSON.stringify({ timestamp, process: 'kernel', kind: 'jetsam', targetPid: 457 }),
    JSON.stringify({ timestamp, process: 'kernel', kind: 'memory-pressure', targetPid: null }),
    JSON.stringify({ timestamp, process: 'amfid', kind: 'AMFI', targetPid: 458,
      targetExecutable: null, decision: 'invalid-signature', errorCode: null }),
    JSON.stringify({ timestamp, process: 'sandboxd', kind: 'sandbox', targetPid: 459 }),
    JSON.stringify({ timestamp, process: 'runningboardd', kind: 'termination', targetPid: 460 }),
    JSON.stringify({ timestamp, process: 'ReportCrash', kind: 'termination', targetPid: null }),
  ]);
});

it('records Gatekeeper assessment stages, targets and explicit decisions without attributing parent paths', () => {
  const timestamp = '2026-12-19 16:32:09.100000+0000';
  const executable = '/private-user/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
  const entry = (eventMessage: string, process = 'syspolicyd') => JSON.stringify({
    timestamp, processImagePath: `/private/${process}`, eventMessage, processID: 999, args: ['private-argument'],
  });
  const policy = (stage: string, targetExecutable: string | null = null, targetPid: number | null = null,
    decision = 'unknown', resultCode: number | null = null, process = 'syspolicyd') => JSON.stringify({
    timestamp, process, kind: 'policy', targetPid, targetExecutable, stage, decision, resultCode,
  });
  expect(filtered('os', [
    entry(`GK process assessment: ${executable} <-- (/private/parent, /private/responsible)`),
    entry(`GK process assessment: /private/other <-- (${executable}, /private/responsible)`),
    entry('Gatekeeper assessment rooted at: <private>'),
    entry('starting work for scan for code: PST: (path: private-hash), (team: private-team), (bundle_id: com.google.chrome.for.testing)'),
    entry('looking up ticket: private-ticket, 2, 1'),
    entry('GK scan complete: <private>, 0, 0'),
    entry('GK evaluateScanResult: 0, PST: (path: private-hash), (id: private-id), (bundle_id: com.google.chrome.for.testing)'),
    entry('GK eval - was allowed: 0, show prompt: 1'),
    entry('GK eval - was allowed: 1, show prompt: 0'),
    entry('Process was already in provenance sandbox, skipping: 19053, TA(private-hash, 2)'),
    entry('AppleSystemPolicy evaluation result: 3, allowed, cache, private-metadata', 'kernel'),
    entry(`AMFI: '${executable}' is adhoc signed.`, 'kernel'),
    entry('private unrelated message'),
  ])).toEqual([
    policy('assessment-start', 'Google Chrome for Testing'),
    policy('assessment-start'),
    policy('assessment-start'),
    policy('scan-start', 'Google Chrome for Testing'),
    policy('ticket-lookup'),
    policy('scan-complete'),
    policy('evaluation', 'Google Chrome for Testing', null, 'unknown', 0),
    policy('evaluation', null, null, 'prompt'),
    policy('evaluation', null, null, 'allowed'),
    policy('provenance', null, 19053),
    policy('evaluation', null, null, 'allowed', 3, 'kernel'),
    JSON.stringify({ timestamp, process: 'kernel', kind: 'AMFI', targetPid: null,
      targetExecutable: 'Google Chrome for Testing', decision: 'adhoc', errorCode: null }),
  ]);
});

it('extracts explicitly identified signing targets and decisions without publishing paths or free text', () => {
  const timestamp = '2026-12-19 13:00:42.079000+0000';
  const chrome = '/Users/private-person/private-folder/Google Chrome.app/Contents/MacOS/Google Chrome';
  const testing = '/private-fixture/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
  const entry = (name: string, eventMessage: string) => JSON.stringify({
    timestamp, processImagePath: `/private/System/${name}`, processID: 999, eventMessage,
    args: ['private-argument'], environment: ['TOKEN=private-secret'],
  });
  const amfi = (name: string, targetPid: number | null, targetExecutable: string | null, decision: string, errorCode: number | null) =>
    JSON.stringify({ timestamp, process: name, kind: 'AMFI', targetPid, targetExecutable, decision, errorCode });
  expect(filtered('os', [
    entry('kernel', 'proc 22729: load code signature error 4 for file "Google Chrome"'),
    entry('kernel', 'check_signature[pid: 22729]: error = 1'),
    entry('kernel', 'AMFI: hook..execve() killing node (pid 22729): Attempt to execute completely unsigned code'),
    entry('kernel', `mac_vnode_check_signature: ${chrome}: code signature validation failed fatally`),
    entry('kernel', `ASP: Security policy would not allow process: 22729, ${chrome}`),
    entry('amfid', `${testing} not valid: Error Domain=AppleMobileFileIntegrityError Code=-420 "private-message"`),
    entry('kernel', 'Text page corruption detected for pid 22729'),
    entry('amfid', 'AMFI: code signature validation succeeded for a private process'),
    entry('kernel', 'proc 31: load code signature error 1 for file "private-token"'),
    entry('amfid', 'AMFI: [pid: 32] private-path private-error=private-secret'),
    entry('ReportCrash', 'target pid=22729 termination namespace CODESIGNING, code 2'),
    entry('amfid', `AMFI: comparing "${testing}" and "${chrome}"`),
  ])).toEqual([
    amfi('kernel', 22729, 'Google Chrome', 'signature-error', 4),
    amfi('kernel', 22729, null, 'signature-error', 1),
    amfi('kernel', 22729, null, 'killed', null),
    amfi('kernel', null, 'Google Chrome', 'invalid-signature', null),
    amfi('kernel', 22729, 'Google Chrome', 'denied', null),
    amfi('amfid', null, 'Google Chrome for Testing', 'invalid-signature', -420),
    amfi('kernel', 22729, null, 'invalid-page', null),
    amfi('amfid', null, null, 'valid', null),
    amfi('kernel', 31, null, 'signature-error', 1),
    amfi('amfid', 32, null, 'unknown', null),
    amfi('ReportCrash', 22729, null, 'signature-error', 2),
    amfi('amfid', null, null, 'unknown', null),
  ]);
});

it.each(['walk', 'revalidation'])('stops both owned processes after a failed %s without a privileged signal', failure => {
  const directory = mkdtempSync(join(tmpdir(), 'capture-monitor-test-'));
  try {
    const program = `
      source scripts/ci-macos-capture-trace.sh
      sleep() { command sleep 0.3; }
      sudo() { echo 'unexpected privileged kill' >> "$status"; return 1; }
      mkdir "$state"
      node test/fixtures/ci-macos-capture-monitor.mjs "$state" "$dtrace_signals" &
      owner=$!
      trap 'if [[ -d "$state" ]]; then : > "$state/stop"; fi; wait "$owner" || true' EXIT
      for _ in {1..30}; do
        [[ -f "$state/invocation" && -f "$dtrace_signals" ]] && grep -q '^ready$' "$dtrace_signals" && break
        sleep 1
      done
      grep -q '^ready$' "$dtrace_signals" || exit 2
      if [[ "$1" == walk ]]; then
        find_tracer() { return 1; }
        if remember_tracer dtrace; then exit 3; fi
      else
        find_tracer() { printf '%s\\n' "$1"; }
        remember_tracer dtrace || exit 4
        find_tracer() { return 1; }
      fi
      [[ ! -f "$state/done" && -f "$state/invocation" ]] || exit 5
      stop_trace || exit 6
      [[ ! -d "$state" ]] || exit 7
      wait "$owner" || exit 8
      trap - EXIT
    `;
    const result = spawnSync('bash', ['-c', program, 'capture-monitor-test', failure], {
      env: { ...process.env, RUNNER_TEMP: directory.replaceAll('\\', '/') }, encoding: 'utf8', timeout: 15_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const status = readFileSync(join(directory, 'vitest-macos-capture-trace-status.log'), 'utf8');
    expect(status).toContain(failure === 'walk' ? 'Could not identify the dtrace process' : 'Could not revalidate the dtrace ancestry');
    expect(status).toContain('System tracer and filter have exited');
    expect(status).not.toContain('unexpected privileged kill');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 20_000);

it('the owner deadline stops and reaps the synthetic tracer and filter without a stop request', () => {
  const directory = mkdtempSync(join(tmpdir(), 'capture-monitor-deadline-'));
  try {
    const state = join(directory, 'state');
    mkdirSync(state);
    const fixture = fileURLToPath(new URL('../fixtures/ci-macos-capture-monitor.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [fixture, state, join(directory, 'signals.log'), '200'], {
      encoding: 'utf8', timeout: 5_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(state, 'stop'))).toBe(false);
    expect(readFileSync(join(state, 'done'), 'utf8')).toBe('complete\n');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('retains the invocation handle until exit is confirmed', () => {
  const directory = mkdtempSync(join(tmpdir(), 'capture-monitor-unconfirmed-'));
  try {
    const program = `
      source scripts/ci-macos-capture-trace.sh
      sleep() { :; }
      find_tracer() { return 1; }
      sudo() { exit 2; }
      mkdir "$state"
      printf '123 dtrace\\n' > "$state/invocation"
      printf '456\\n' > "$state/target"
      if stop_trace; then exit 3; fi
      [[ -f "$state/invocation" && -f "$state/target" && -f "$state/stop" && ! -f "$state/done" ]]
    `;
    const result = spawnSync('bash', ['-c', program], {
      env: { ...process.env, RUNNER_TEMP: directory.replaceAll('\\', '/') }, encoding: 'utf8', timeout: 5_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('Tracer exit unconfirmed; retaining its handle');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
