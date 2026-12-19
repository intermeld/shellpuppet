import { spawnSync } from 'node:child_process';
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
    JSON.stringify({ timestamp, process: 'amfid', kind: 'AMFI', targetPid: 458 }),
    JSON.stringify({ timestamp, process: 'sandboxd', kind: 'sandbox', targetPid: 459 }),
    JSON.stringify({ timestamp, process: 'runningboardd', kind: 'termination', targetPid: 460 }),
    JSON.stringify({ timestamp, process: 'ReportCrash', kind: 'termination', targetPid: null }),
  ]);
});
