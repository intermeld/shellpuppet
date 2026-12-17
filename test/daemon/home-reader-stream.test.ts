import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfigPermissions, ConfigWatcher } from '../../src/daemon/configWatcher.js';
import { ensureHome, ensureRemovalHome, HomeIdentityError } from '../../src/daemon/paths.js';
import { makeTempHome, removeTempHome } from '../integration/helpers.js';

const { fakeSpawn, fakeExecFileSync } = vi.hoisted(() => ({ fakeSpawn: vi.fn(), fakeExecFileSync: vi.fn() }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (...args: unknown[]) => fakeSpawn(...args) as ReturnType<typeof actual.spawn>,
    execFileSync: (...args: unknown[]) => fakeExecFileSync(...args) as string };
});

const sid = 'S-1-5-21-100';
const valid = `${sid}|${sid}\n`;

function childReply(output: string, code: number | null) {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(): void;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { child.emit('close', null); };
  setImmediate(() => {
    const finish = (part: string) => {
      child.stdout.end(part);
      setImmediate(() => child.emit('close', code));
    };
    const firstLineEnd = output.indexOf('\n') + 1;
    if (firstLineEnd > 0 && firstLineEnd < output.length) {
      child.stdout.write(output.slice(0, firstLineEnd));
      setTimeout(() => finish(output.slice(firstLineEnd)), 20);
    } else finish(output);
  });
  return child;
}

function pendingChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => { child.emit('close', null, 'SIGTERM'); });
  return {
    child,
    finish(output: string, code = 0) {
      child.stdout.end(output);
      child.emit('close', code);
    },
  };
}

afterEach(() => { fakeSpawn.mockReset(); fakeExecFileSync.mockReset(); });

it.skipIf(process.platform !== 'win32').each([
  [`${sid}|S-1-5-21-10`, 1],
  [`${sid}|${sid}`, 0],
  [valid, 1],
  [valid, null],
  [valid + 'trailing', 0],
  [valid + 'trailing\n', 0],
])('refuses an incomplete or followed initial reply (%j, %j)', async (output, code) => {
  const home = makeTempHome();
  fakeSpawn.mockImplementation(() => childReply(output, code));
  const reader = new ConfigPermissions(home);
  try {
    const failure = await reader.secureHome().then(() => undefined, error => error as HomeIdentityError);
    expect(failure).toBeInstanceOf(HomeIdentityError);
    expect(failure?.message).toContain(code === 0 ? 'returned an invalid identity'
      : code === null ? 'exited with code unknown' : `exited with code ${code}`);
    expect(() => reader.verifiedHome()).toThrow(HomeIdentityError);
  } finally { reader.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('attributes an empty exit 7 to the process and an exit 0 malformed line to identity', async () => {
  const home = makeTempHome();
  fakeSpawn.mockImplementationOnce(() => childReply('', 7))
    .mockImplementationOnce(() => childReply(`${sid}|broken\n`, 0));
  try {
    for (const cause of ['exited with code 7', 'returned an invalid identity']) {
      const reader = new ConfigPermissions(home);
      const failure = await reader.secureHome().then(() => undefined, error => error as HomeIdentityError);
      expect(failure?.message).toContain(cause);
      expect(failure?.message).not.toContain(home);
      reader.close();
    }
  } finally { removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('attributes a reader signal without exposing output', async () => {
  const home = makeTempHome();
  const stopped = pendingChild();
  fakeSpawn.mockImplementationOnce(() => stopped.child);
  const reader = new ConfigPermissions(home);
  try {
    const failure = reader.secureHome().then(() => undefined, error => error as HomeIdentityError);
    stopped.child.stdout.write('private path in partial output');
    stopped.child.emit('close', null, 'SIGTERM');
    expect((await failure)?.message).toContain('terminated by signal');
    expect((await failure)?.message).not.toContain(home);
  } finally { reader.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32').each([2, 3])('reuses one ACL reader and matches %i overlapping replies by request id', async count => {
  const home = makeTempHome();
  const worker = pendingChild();
  fakeSpawn.mockImplementationOnce(() => childReply(valid, 0));
  fakeSpawn.mockImplementationOnce(() => worker.child);
  const reader = new ConfigPermissions(home);
  try {
    await reader.secureHome();
    const settled = Array.from({ length: count }, () => reader.read().then(
      () => 'accepted', () => 'rejected'));
    expect(fakeSpawn).toHaveBeenCalledTimes(2);
    for (let index = count; index >= 1; index--) worker.child.stdout.write(`${index}|${index === 1 ? 0 : 1}\n`);
    const result = await Promise.race([
      Promise.all(settled),
      new Promise<string[]>(resolve => setTimeout(() => resolve(['hung']), 1000)),
    ]);
    expect(result).toEqual(['rejected', ...Array.from({ length: count - 1 }, () => 'accepted')]);
  } finally { reader.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('bounds each read and replaces a stalled ACL reader', async () => {
  const home = makeTempHome();
  const stalled = pendingChild();
  const healthy = pendingChild();
  fakeSpawn.mockImplementationOnce(() => childReply(valid, 0))
    .mockImplementationOnce(() => stalled.child)
    .mockImplementationOnce(() => healthy.child);
  const reader = new ConfigPermissions(home);
  try {
    await reader.secureHome();
    vi.useFakeTimers();
    const first = reader.read().then(() => 'accepted', () => 'rejected');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await first).toBe('rejected');
    expect(stalled.child.kill).toHaveBeenCalledOnce();
    const second = reader.read().then(() => 'accepted', () => 'rejected');
    healthy.child.stdout.write('2|1\n');
    expect(await second).toBe('accepted');
    expect(healthy.child.kill).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); reader.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('refuses an unterminated config reread', async () => {
  const home = makeTempHome();
  fakeSpawn.mockImplementationOnce(() => childReply(valid, 0))
    .mockImplementationOnce(() => childReply('1|1', 0));
  const reader = new ConfigPermissions(home);
  try {
    await reader.secureHome();
    await expect(reader.read()).rejects.toThrow('Cannot verify owner-only permissions');
  } finally { reader.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('refuses a malformed config reread reply', async () => {
  const home = makeTempHome();
  fakeSpawn.mockImplementationOnce(() => childReply(valid, 0))
    .mockImplementationOnce(() => childReply('1|1|extra\n', 0));
  const reader = new ConfigPermissions(home);
  try {
    await reader.secureHome();
    await expect(reader.read()).rejects.toThrow('Cannot verify owner-only permissions');
    expect(fakeSpawn).toHaveBeenCalledTimes(2);
  } finally { reader.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('refuses a reload when malformed bytes follow a positive reply in one chunk', async () => {
  const home = makeTempHome();
  const worker = pendingChild();
  fakeSpawn.mockImplementationOnce(() => childReply(valid, 0))
    .mockImplementationOnce(() => worker.child);
  const permissions = new ConfigPermissions(home);
  try {
    await permissions.secureHome();
    const receive = vi.fn();
    const fail = vi.fn();
    const watcher = new ConfigWatcher({ watch: () => ({ on: () => {}, close: () => {} }),
      read: () => permissions.read(), receive, fail, health: () => {} });
    const reload = watcher.request();
    worker.child.stdout.write('1|1\njunk');
    await reload;
    expect(receive).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith('Cannot verify owner-only permissions for config.json or its directory.');
    expect(worker.child.kill).toHaveBeenCalledOnce();
  } finally { permissions.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('allows a partial reply only for another pending request', async () => {
  const home = makeTempHome();
  const worker = pendingChild();
  fakeSpawn.mockImplementationOnce(() => childReply(valid, 0))
    .mockImplementationOnce(() => worker.child);
  const permissions = new ConfigPermissions(home);
  try {
    await permissions.secureHome();
    const first = permissions.read();
    const second = permissions.read();
    worker.child.stdout.write('1|1\n2|');
    await first;
    expect(worker.child.kill).not.toHaveBeenCalled();
    worker.child.stdout.write('1\n');
    await second;
    expect(fakeSpawn).toHaveBeenCalledTimes(2);
  } finally { permissions.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('rejects pending reads after later unsolicited output and never reuses their ids', async () => {
  const home = makeTempHome();
  const worker = pendingChild();
  const replacement = pendingChild();
  fakeSpawn.mockImplementationOnce(() => childReply(valid, 0))
    .mockImplementationOnce(() => worker.child)
    .mockImplementationOnce(() => replacement.child);
  const permissions = new ConfigPermissions(home);
  try {
    await permissions.secureHome();
    const first = permissions.read();
    worker.child.stdout.write('1|1\n');
    await first;
    const second = permissions.read().then(() => 'accepted', () => 'rejected');
    worker.child.stdout.write('junk');
    expect(await second).toBe('rejected');
    expect(worker.child.kill).toHaveBeenCalledOnce();
    const third = permissions.read();
    worker.child.stdout.write('2|1\n'); // Output from a stopped reader cannot satisfy the new request.
    replacement.child.stdout.write('3|1\n');
    await third;
    expect(fakeSpawn).toHaveBeenCalledTimes(3);
  } finally { permissions.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('stops an idle reader on delayed extra output after a positive reply', async () => {
  const home = makeTempHome();
  const worker = pendingChild();
  const replacement = pendingChild();
  fakeSpawn.mockImplementationOnce(() => childReply(valid, 0))
    .mockImplementationOnce(() => worker.child)
    .mockImplementationOnce(() => replacement.child);
  const permissions = new ConfigPermissions(home);
  try {
    await permissions.secureHome();
    const first = permissions.read();
    worker.child.stdout.write('1|1\n');
    await first;
    worker.child.stdout.write('extra');
    expect(worker.child.kill).toHaveBeenCalledOnce();
    const second = permissions.read();
    replacement.child.stdout.write('2|1\n');
    await second;
    expect(fakeSpawn).toHaveBeenCalledTimes(3);
  } finally { permissions.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('reports a failed ACL reader exit and starts a fresh reader', async () => {
  const home = makeTempHome();
  const failed = pendingChild();
  const replacement = pendingChild();
  fakeSpawn.mockImplementationOnce(() => childReply(valid, 0))
    .mockImplementationOnce(() => failed.child)
    .mockImplementationOnce(() => replacement.child);
  const reader = new ConfigPermissions(home);
  try {
    await reader.secureHome();
    const first = reader['check'](true).then(() => 'accepted', error => (error as Error).message);
    failed.child.emit('close', 7);
    expect(await first).toContain('exited with code 7');
    const second = reader.read().then(() => 'accepted', () => 'rejected');
    replacement.child.stdout.write('2|1\n');
    expect(await second).toBe('accepted');
    expect(fakeSpawn).toHaveBeenCalledTimes(3);
  } finally { reader.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32').each([
  (name: string) => `\\${name}`,
  (name: string) => `C:\\different\\${name}`,
  (name: string) => `C:${name}`,
  (name: string) => `\\\\server\\share\\${name}`,
  (name: string) => `\\\\?\\C:\\Temp\\${name}`,
  (name: string) => `C:\\Temp\\..\\${name}`,
])('refuses a launcher path other than the reserved path (%#)', replyPath => {
  const home = makeTempHome();
  // The reserved-path protocol emits a terminator; the old basename protocol did not.
  fakeExecFileSync.mockImplementation((_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) =>
    `${sid}|${sid}|${replyPath(options.env['SP_SCRIPT_NAME']!)}${options.env['SP_SCRIPT_PATH'] ? '\n' : ''}`);
  try {
    expect(() => ensureHome(home, Date.now() + 20_000, true)).toThrow('returned an invalid identity');
  } finally { removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('uses the caller selected launcher path', () => {
  const home = makeTempHome();
  fakeExecFileSync.mockImplementation((_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) =>
    `${sid}|${sid}|${options.env['SP_SCRIPT_PATH']}\r\n`);
  try {
    const launcher = ensureHome(home, Date.now() + 20_000, true);
    expect(launcher).toBe(path.win32.join(process.env['LOCALAPPDATA']!, 'Temp', path.win32.basename(launcher!)));
  } finally { removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('refuses incomplete synchronous and cleanup replies', () => {
  const home = makeTempHome();
  fakeExecFileSync.mockReturnValue(`${sid}|${sid}`);
  try {
    expect(() => ensureHome(home)).toThrow('returned an invalid identity');
    expect(() => ensureRemovalHome(home)).toThrow('returned an invalid identity');
  } finally { removeTempHome(home); }
});
