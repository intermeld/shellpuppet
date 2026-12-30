import { randomInt, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { createServer } from 'node:net';
import { PassThrough } from 'node:stream';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { NULL_LOGGER } from '../../src/core/types.js';
import { ensureDaemon } from '../../src/client/http.js';
import { AlreadyRunningError, Daemon } from '../../src/daemon/server.js';
import { SessionIds } from '../../src/daemon/sessionIds.js';
import { ConfigPermissions, ConfigWatcher } from '../../src/daemon/configWatcher.js';
import { ensureHome, ensureRemovalHome, HomeIdentityError } from '../../src/daemon/paths.js';
import { makeTempHome, removeTempHome } from '../integration/helpers.js';

const { fakeSpawn, fakeExecFileSync } = vi.hoisted(() => ({ fakeSpawn: vi.fn(), fakeExecFileSync: vi.fn() }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (...args: unknown[]) => fakeSpawn(...args) as ReturnType<typeof actual.spawn>,
    execFileSync: (...args: unknown[]) => fakeExecFileSync(...args) as string };
});

vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomInt: vi.fn(actual.randomInt) };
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

function requestId(worker: ReturnType<typeof pendingChild>): string {
  const line = String(worker.child.stdin.read());
  expect(line).toMatch(/^[0-9]+\|1\n$/);
  return line.split('|')[0]!;
}

afterEach(() => { fakeSpawn.mockReset(); fakeExecFileSync.mockReset(); vi.mocked(randomInt).mockClear(); });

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
    const ids: string[] = [];
    const settled = Array.from({ length: count }, () => {
      const read = reader.read().then(() => 'accepted', () => 'rejected');
      ids.push(requestId(worker));
      return read;
    });
    expect(fakeSpawn).toHaveBeenCalledTimes(2);
    expect(randomInt).toHaveBeenCalledOnce();
    for (let i = count - 1; i >= 0; i--) {
      expect(Number(ids[i])).toBe(Number(ids[0]) + i);
      worker.child.stdout.write(ids[i] + (i === 0 ? '|0\n' : '|1\n'));
    }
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
    expect(randomInt).toHaveBeenCalledTimes(2);
    const id = requestId(healthy);
    expect(randomInt).toHaveLastReturnedWith(Number(id));
    healthy.child.stdout.write(id + '|1\n');
    expect(await second).toBe('accepted');
    expect(healthy.child.kill).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); reader.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('refuses an unterminated config reread', async () => {
  const home = makeTempHome();
  const worker = pendingChild();
  fakeSpawn.mockImplementationOnce(() => childReply(valid, 0))
    .mockReturnValueOnce(worker.child);
  const reader = new ConfigPermissions(home);
  try {
    await reader.secureHome();
    const read = reader.read();
    worker.finish(requestId(worker) + '|1');
    await expect(read).rejects.toThrow('Cannot verify owner-only permissions');
  } finally { reader.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('refuses a malformed config reread reply', async () => {
  const home = makeTempHome();
  const worker = pendingChild();
  fakeSpawn.mockImplementationOnce(() => childReply(valid, 0))
    .mockReturnValueOnce(worker.child);
  const reader = new ConfigPermissions(home);
  try {
    await reader.secureHome();
    const read = reader.read();
    worker.finish(requestId(worker) + '|1|extra\n');
    await expect(read).rejects.toThrow('Cannot verify owner-only permissions');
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
    worker.child.stdout.write(requestId(worker) + '|1\njunk');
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
    const firstId = requestId(worker);
    const second = permissions.read();
    worker.child.stdout.write(firstId + '|1\n' + requestId(worker) + '|');
    await first;
    expect(worker.child.kill).not.toHaveBeenCalled();
    worker.child.stdout.write('1\n');
    await second;
    expect(fakeSpawn).toHaveBeenCalledTimes(2);
  } finally { permissions.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('rejects pending reads after unsolicited output and ignores the old reader', async () => {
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
    worker.child.stdout.write(requestId(worker) + '|1\n');
    await first;
    const second = permissions.read().then(() => 'accepted', () => 'rejected');
    worker.child.stdout.write('junk');
    expect(await second).toBe('rejected');
    expect(worker.child.kill).toHaveBeenCalledOnce();
    const third = permissions.read();
    const id = requestId(replacement);
    worker.child.stdout.write(id + '|0\n'); // Even a matching id on the old pipe cannot answer.
    replacement.child.stdout.write(id + '|1\n');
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
    worker.child.stdout.write(requestId(worker) + '|1\n');
    await first;
    worker.child.stdout.write('extra');
    expect(worker.child.kill).toHaveBeenCalledOnce();
    const second = permissions.read();
    replacement.child.stdout.write(requestId(replacement) + '|1\n');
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
    replacement.child.stdout.write(requestId(replacement) + '|1\n');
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

it.skipIf(process.platform !== 'win32')('explains each refused launcher folder without disclosing private paths', async () => {
  const home = makeTempHome('launcher-check-', { daemon: { startWith: [process.execPath] } });
  vi.stubEnv('LOCALAPPDATA', 'C:\\private-local');
  vi.stubEnv('USERPROFILE', 'C:\\private-profile');
  vi.stubEnv('SHELLPUPPET_DAEMON_DIRECT', undefined);
  fakeExecFileSync.mockReturnValueOnce(launcherReply('missing')).mockReturnValueOnce(launcherReply('unsafe'))
    .mockReturnValueOnce(launcherReply('owner')).mockReturnValueOnce(launcherReply('access'));
  try {
    const message = await ensureDaemon({ home }).then(() => 'started', (error: Error) => error.message);
    expect(message).toMatch(/launcher/i);
    expect(message).toContain('%LOCALAPPDATA%\\Temp does not exist');
    expect(message).toContain('%LOCALAPPDATA% allows other users to replace the launcher');
    expect(message).toContain('%USERPROFILE% has an untrusted owner');
    expect(message).toContain('%SystemRoot%\\Temp denied access');
    expect(message).toContain('private, writable');
    expect(message).not.toMatch(/private-local|private-profile|daemon-start-|SHELLPUPPET_HOME/);
    expect(fakeSpawn).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); removeTempHome(home); }
});

function launcherReply(field: string) {
  return sid + '|' + sid + '|' + field + '\r\n';
}

it.skipIf(process.platform !== 'win32')('distinguishes a missing launcher folder in the real ACL check', async () => {
  const { execFileSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const home = makeTempHome();
  // The missing folder must not contain the spelling of the home.
  vi.stubEnv('LOCALAPPDATA', path.join(path.dirname(home), randomUUID()));
  fakeExecFileSync.mockImplementationOnce(execFileSync).mockReturnValue(launcherReply('access'));
  try {
    expect(() => ensureHome(home, Date.now() + 20_000, true)).toThrow('%LOCALAPPDATA%\\Temp does not exist');
  } finally { vi.unstubAllEnvs(); removeTempHome(home); }
}, 25_000);

it.skipIf(process.platform !== 'win32')('explains when the launcher path would reveal the home', async () => {
  const { execFileSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const home = makeTempHome();
  vi.stubEnv('LOCALAPPDATA', home);
  fakeExecFileSync.mockImplementationOnce(execFileSync).mockReturnValue(launcherReply('access'));
  try {
    expect(() => ensureHome(home, Date.now() + 20_000, true))
      .toThrow('%LOCALAPPDATA%\\Temp would reveal the ShellPuppet home in the launcher path');
  } finally { vi.unstubAllEnvs(); removeTempHome(home); }
}, 25_000);

it.skipIf(process.platform !== 'win32')('distinguishes a file from a missing launcher folder', async () => {
  const { execFileSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const home = makeTempHome();
  const local = makeTempHome();
  vi.stubEnv('LOCALAPPDATA', local);
  fakeExecFileSync.mockImplementationOnce(execFileSync).mockReturnValue(launcherReply('access'));
  try {
    fs.writeFileSync(path.join(local, 'Temp'), '');
    expect(() => ensureHome(home, Date.now() + 20_000, true)).toThrow('%LOCALAPPDATA%\\Temp is not a folder');
  } finally { vi.unstubAllEnvs(); removeTempHome(local); removeTempHome(home); }
}, 25_000);

it.skipIf(process.platform !== 'win32')('reports unset launcher variables once each and still tries Windows Temp', () => {
  const home = makeTempHome();
  vi.stubEnv('LOCALAPPDATA', undefined);
  vi.stubEnv('USERPROFILE', undefined);
  fakeExecFileSync.mockReturnValue(launcherReply('access'));
  try {
    expect(() => ensureHome(home, Date.now() + 20_000, true))
      .toThrow('launcher. %LOCALAPPDATA% is not set. %USERPROFILE% is not set. %SystemRoot%\\Temp denied access.');
    expect(fakeExecFileSync).toHaveBeenCalledOnce();
  } finally { vi.unstubAllEnvs(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('continues past a refused launcher folder to a verified fallback', () => {
  const home = makeTempHome();
  vi.stubEnv('LOCALAPPDATA', 'C:\\private-local');
  fakeExecFileSync.mockReturnValueOnce(launcherReply('unsafe'))
    .mockImplementationOnce((_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) =>
      launcherReply(options.env['SP_SCRIPT_PATH']!));
  try {
    const launcher = ensureHome(home, Date.now() + 20_000, true);
    expect(path.win32.dirname(launcher!)).toBe('C:\\private-local');
    expect(fakeExecFileSync).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllEnvs(); removeTempHome(home); }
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

function bootChildren() {
  const hardener = pendingChild();
  const worker = pendingChild();
  fakeSpawn.mockReturnValueOnce(hardener.child).mockReturnValueOnce(worker.child);
  return { hardener, worker };
}

const windows = it.skipIf(process.platform !== 'win32');
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

windows('keeps the waiting reader idle until a successful close, home verification and the file snapshot', async () => {
  const home = makeTempHome();
  const file = path.join(home, 'config.json');
  fs.unlinkSync(file);
  const { hardener, worker } = bootChildren();
  const daemon = new Daemon({ home, logger: NULL_LOGGER });
  const listen = vi.spyOn(daemon['server'], 'listen').mockImplementation(() => { throw new Error('port lost'); });
  const reading = vi.spyOn(ConfigPermissions.prototype, 'read');
  try {
    const start = daemon.start();
    const refused = expect(start).rejects.toThrow('port lost');
    expect(fakeSpawn).toHaveBeenCalledTimes(2);
    hardener.child.stdout.write(valid);
    await turn();
    expect(reading).not.toHaveBeenCalled();
    expect(randomInt).not.toHaveBeenCalled();
    expect(worker.child.stdin.readableLength).toBe(0);
    expect(listen).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(home, 'daemon.json'))).toBe(false);

    // A file created after the identity line must still be part of the first request.
    fs.writeFileSync(file, '{}');
    hardener.finish('');
    await turn();
    expect(reading).toHaveBeenCalledOnce();
    const id = requestId(worker);
    expect(listen).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(home, 'daemon.json'))).toBe(false);
    expect(randomInt).toHaveBeenCalledOnce();
    expect(randomInt).toHaveReturnedWith(Number(id));
    worker.child.stdout.write(id + '|1\r\n');
    await refused;
    expect(listen).toHaveBeenCalledOnce();
    expect(worker.child.kill).toHaveBeenCalledOnce();
    expect(fakeSpawn).toHaveBeenCalledTimes(2);
  } finally { reading.mockRestore(); listen.mockRestore(); await daemon.stop(); removeTempHome(home); }
});

windows.each(['exit', 'signal', 'extra', 'partial', 'oversize', 'input fault', 'output fault'])(
  'stops both children and never listens after a hardener failure (%s)', async kind => {
    const home = makeTempHome();
    const { hardener, worker } = bootChildren();
    const daemon = new Daemon({ home, logger: NULL_LOGGER });
    const listen = vi.spyOn(daemon['server'], 'listen').mockImplementation(() => { throw new Error('unexpected listen'); });
    try {
      const failure = daemon.start().then(() => undefined, error => error as HomeIdentityError);
      hardener.child.stdout.write(kind === 'partial' ? sid : valid);
      if (kind === 'exit') hardener.finish('', 7);
      if (kind === 'signal') hardener.child.emit('close', null, 'SIGTERM');
      if (kind === 'extra') hardener.finish(home);
      if (kind === 'partial') hardener.finish('');
      if (kind === 'oversize') hardener.child.stdout.write('x'.repeat(16385));
      if (kind === 'input fault') hardener.child.stdin.emit('error', new Error(home));
      if (kind === 'output fault') hardener.child.stdout.emit('error', new Error(home));
      const error = await failure;
      expect(error).toBeInstanceOf(HomeIdentityError);
      expect(error?.message).toContain(kind === 'exit' ? 'exited with code 7'
        : kind === 'signal' ? 'terminated by signal' : kind.includes('fault') ? 'stream failed' : 'returned an invalid identity');
      expect(error?.message).not.toContain(home);
      expect(worker.child.kill).toHaveBeenCalledOnce();
      expect(worker.child.stdin.readableLength).toBe(0);
      expect(listen).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(home, 'daemon.json'))).toBe(false);
    } finally { listen.mockRestore(); await daemon.stop(); removeTempHome(home); }
  },
);

windows.each(['exit', 'close', 'signal', 'spawn', 'error', 'stdin', 'stdout', 'eof', 'stderr', 'stderr end', 'stderr close', 'reply', 'prefix', 'byte'])(
  'rejects the boot configuration without replacing a lost waiting worker (%s)', async kind => {
    const home = makeTempHome();
    const hardener = pendingChild();
    const worker = pendingChild();
    fakeSpawn.mockReturnValueOnce(hardener.child).mockImplementationOnce(() => {
      if (kind === 'spawn') throw new Error(home);
      return worker.child;
    });
    const permissions = new ConfigPermissions(home);
    try {
      const boot = permissions.readBoot();
      if (kind === 'exit') worker.child.emit('exit', 0);
      if (kind === 'close') worker.child.emit('close', 7);
      if (kind === 'signal') worker.child.emit('exit', null, 'SIGTERM');
      if (kind === 'error') worker.child.emit('error', new Error(home));
      if (kind === 'stdin') worker.child.stdin.emit('error', new Error(home));
      if (kind === 'stdout') worker.child.stdout.emit('error', new Error(home));
      if (kind === 'eof') worker.child.stdout.end();
      if (kind === 'stderr') worker.child.stderr.write(home);
      if (kind === 'stderr end') worker.child.stderr.end();
      if (kind === 'stderr close') worker.child.stderr.emit('close');
      if (kind === 'reply') worker.child.stdout.write('1|1\n');
      if (kind === 'prefix') worker.child.stdout.write('1|');
      if (kind === 'byte') worker.child.stdout.write(Buffer.from([0xe2]));
      await turn();
      hardener.finish(valid);
      expect((await boot).read).toBeUndefined();
      expect(worker.child.stdin.readableLength).toBe(0);
      expect(fakeSpawn).toHaveBeenCalledTimes(2);
      if (kind !== 'spawn') expect(worker.child.kill).toHaveBeenCalledOnce();

      // Only a subsequent independent read can launch a replacement.
      const next = pendingChild();
      fakeSpawn.mockReturnValueOnce(next.child);
      const reread = permissions.read();
      const id = requestId(next);
      worker.child.stdout.write(id + '|1\n');
      next.child.stdout.write(id + '|0\n');
      await expect(reread).rejects.toThrow('Cannot verify owner-only permissions for config.json or its directory.');
      expect(fakeSpawn).toHaveBeenCalledTimes(3);
    } finally { permissions.close(); removeTempHome(home); }
  },
);

windows.each(['whole reply', 'first byte', 'newline', 'genuine reply'])(
  'checks paused stdout across the first request (%s)', async kind => {
    const home = makeTempHome();
    const { hardener, worker } = bootChildren();
    const permissions = new ConfigPermissions(home);
    try {
      const boot = permissions.readBoot();
      worker.child.stdout.pause();
      if (kind === 'whole reply') worker.child.stdout.write('1|1\n');
      if (kind === 'first byte') worker.child.stdout.write('1');
      if (kind === 'newline') worker.child.stdout.write('\n');
      hardener.finish(valid);
      await turn();
      if (kind === 'first byte') worker.child.stdout.write('|1\n');
      if (kind === 'genuine reply') worker.child.stdout.write(requestId(worker) + '|1\n');
      worker.child.stdout.resume();
      const { read } = await boot;
      if (kind === 'genuine reply') {
        expect(read?.current()).toBe(true);
        expect(worker.child.kill).not.toHaveBeenCalled();
      } else {
        expect(read).toBeUndefined();
        expect(worker.child.kill).toHaveBeenCalledOnce();
        expect(worker.child.stdin.readableLength).toBe(0);
      }
      expect(fakeSpawn).toHaveBeenCalledTimes(2);
    } finally { permissions.close(); removeTempHome(home); }
  },
);

windows.each(['before', 'during'])('uses the same safe boot refusal for a reader failure %s its request', async when => {
  const home = makeTempHome();
  const { hardener, worker } = bootChildren();
  const pending = Daemon.standalone(home, false);
  if (when === 'before') worker.child.stderr.write(home);
  hardener.finish(valid);
  await turn();
  if (when === 'during') worker.child.emit('close', 7);
  const { daemon } = await pending;
  try {
    const reason = 'Could not verify permissions or read config.json.';
    expect(daemon['preparedBoot']?.candidate).toMatchObject({
      reason, config: { policy: { mode: 'allowlist', allow: [], configError: reason }, sessionEnv: 'clean' },
      diagnostics: [reason + ' Refusing all commands.'],
    });
    expect(fakeSpawn).toHaveBeenCalledTimes(2);
    expect(worker.child.kill).toHaveBeenCalledOnce();
  } finally { await daemon.stop(); removeTempHome(home); }
});

windows('refuses a second start while the home check is pending and after it fails', async () => {
  const home = makeTempHome();
  const { hardener, worker } = bootChildren();
  const daemon = new Daemon({ home, logger: NULL_LOGGER });
  try {
    const first = expect(daemon.start()).rejects.toThrow('exited with code 7');
    const permissions = daemon['configPermissions'];
    expect(daemon['readingBootConfig']).toBe(true);
    await expect(daemon.start()).rejects.toThrow('A daemon instance can only be started once.');
    expect(daemon['configPermissions']).toBe(permissions);
    expect(daemon['readingBootConfig']).toBe(true);
    expect(hardener.child.kill).not.toHaveBeenCalled();
    expect(worker.child.kill).not.toHaveBeenCalled();
    expect(worker.child.stdin.readableLength).toBe(0);

    hardener.finish('', 7);
    await first;
    await expect(daemon.start()).rejects.toThrow('A daemon instance can only be started once.');
    expect(daemon['configPermissions']).toBe(permissions);
    expect(daemon['readingBootConfig']).toBe(false);
    expect(fakeSpawn).toHaveBeenCalledTimes(2);
    expect(worker.child.kill).toHaveBeenCalledOnce();
    expect(fs.existsSync(path.join(home, 'daemon.json'))).toBe(false);
  } finally { await daemon.stop(); removeTempHome(home); }
});

windows.each(['between', 'configuration'])('cancels a pending daemon start during %s without leaving a worker', async phase => {
  const home = makeTempHome();
  const { hardener, worker } = bootChildren();
  const daemon = new Daemon({ home, logger: NULL_LOGGER });
  const listen = vi.spyOn(daemon['server'], 'listen').mockImplementation(() => { throw new Error('unexpected listen'); });
  try {
    const start = daemon.start();
    const failure = expect(start).rejects.toThrow('Daemon stopped during startup');
    hardener.finish(valid);
    if (phase === 'configuration') await turn();
    await daemon.stop();
    await failure;
    expect(worker.child.kill).toHaveBeenCalledOnce();
    expect(fakeSpawn).toHaveBeenCalledTimes(2);
    expect(listen).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(home, 'daemon.json'))).toBe(false);
  } finally { listen.mockRestore(); await daemon.stop(); removeTempHome(home); }
});

windows.each(['missing', 'empty object', 'incumbent'])(
  'finishes stop while the home helper is held open with daemon.json %s', async kind => {
    const home = makeTempHome();
    const file = path.join(home, 'daemon.json');
    const live = kind === 'incumbent';
    const record = live ? JSON.stringify({ pid: 123, port: 4321, token: 'incumbent' }) : '{}';
    if (kind !== 'missing') fs.writeFileSync(file, record);
    const { hardener, worker } = bootChildren();
    const daemon = new Daemon({ home, logger: NULL_LOGGER });
    const incumbent = vi.fn(() => Promise.resolve(true));
    daemon['incumbentRunning'] = incumbent;
    const listen = vi.spyOn(daemon['server'], 'listen').mockImplementation(() => { throw new Error('unexpected listen'); });
    try {
      const start = daemon.start();
      const failure = live ? expect(start).rejects.toBeInstanceOf(AlreadyRunningError)
        : expect(start).rejects.toThrow('Daemon stopped during startup');
      hardener.child.stdout.write(valid);
      const close = vi.spyOn(daemon['server'], 'close');
      const stop = daemon.stop();
      expect(daemon.stop()).toBe(stop);
      await stop;
      expect(close).not.toHaveBeenCalled();
      expect(incumbent).not.toHaveBeenCalled();
      expect(hardener.child.kill).not.toHaveBeenCalled();
      expect(worker.child.kill).toHaveBeenCalledOnce();
      const snapshot = () => fs.readdirSync(home).map(name => {
        const stat = fs.statSync(path.join(home, name), { bigint: true });
        return [name, stat.ino, stat.ctimeNs, stat.size];
      });
      const stopped = snapshot();
      hardener.finish('');
      await failure;
      expect(incumbent).toHaveBeenCalledTimes(live ? 1 : 0);
      expect(listen).not.toHaveBeenCalled();
      expect(daemon['publishedState']).toBeNull();
      expect(worker.child.stdin.readableLength).toBe(0);
      expect(fakeSpawn).toHaveBeenCalledTimes(2);
      expect(snapshot()).toEqual(stopped);
      if (kind === 'missing') expect(fs.existsSync(file)).toBe(false);
      else expect(fs.readFileSync(file, 'utf8')).toBe(record);
    } finally { listen.mockRestore(); await daemon.stop(); removeTempHome(home); }
  },
);

windows('discards its own staging marker before stop returns while discovery cleanup still holds the home', async () => {
  const home = makeTempHome();
  const { hardener, worker } = bootChildren();
  const daemon = new Daemon({ home, logger: NULL_LOGGER });
  const owner = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      owner.once('error', reject);
      owner.listen(0, '127.0.0.1', resolve);
    });
    const address = owner.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback port.');
    const directory = path.join(home, 'daemon-owner');
    const marker = path.join(directory, [process.pid, address.port, randomUUID(), 'removal'].join('.'));
    fs.mkdirSync(directory);
    fs.writeFileSync(marker, '');
    const staging = path.join(home, 'daemon-owner.' + daemon['instanceId']);
    const failure = expect(daemon.start()).rejects.toThrow('Daemon stopped during startup');
    hardener.finish(valid);
    await turn();
    worker.child.stdout.write(requestId(worker) + '|1\n');
    await vi.waitFor(() => expect(fs.existsSync(staging)).toBe(true));
    await daemon.stop();
    expect(fs.existsSync(staging)).toBe(false);
    expect(fs.existsSync(marker)).toBe(true);
    await new Promise<void>(resolve => owner.close(() => resolve()));
    await failure;
    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.existsSync(staging)).toBe(false);
    expect(fs.existsSync(path.join(home, 'daemon.json'))).toBe(false);
    expect(daemon['server'].listening).toBe(false);
  } finally { owner.close(); await daemon.stop(); removeTempHome(home); }
});

windows.each(['publication', 'session recovery'])('does not resume startup after stop during %s', async phase => {
  const home = makeTempHome();
  const { hardener, worker } = bootChildren();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const hold = vi.fn(() => gate);
  const recover = vi.spyOn(SessionIds.prototype, 'recover');
  const watch = vi.spyOn(ConfigWatcher.prototype, 'start');
  if (phase === 'session recovery') recover.mockImplementationOnce(hold);
  const daemon = new Daemon({ home, logger: NULL_LOGGER, afterPublish: phase === 'publication' ? hold : undefined });
  try {
    const failure = expect(daemon.start()).rejects.toThrow('Daemon stopped during startup');
    hardener.finish(valid);
    await turn();
    worker.child.stdout.write(requestId(worker) + '|1\n');
    await vi.waitFor(() => expect(hold).toHaveBeenCalledOnce());
    await daemon.stop();
    expect(daemon['server'].listening).toBe(false);
    const stopped = fs.readdirSync(home);
    release();
    await failure;
    expect(recover).toHaveBeenCalledTimes(phase === 'publication' ? 0 : 1);
    expect(watch).not.toHaveBeenCalled();
    expect(fs.readdirSync(home)).toEqual(stopped);
    expect(fs.existsSync(path.join(home, 'daemon.json'))).toBe(false);
  } finally {
    release();
    watch.mockRestore();
    recover.mockRestore();
    await daemon.stop();
    removeTempHome(home);
  }
});

windows.each(['home', 'configuration', 'late success'])('counts the two deadlines independently (%s)', async phase => {
  const home = makeTempHome();
  const { hardener, worker } = bootChildren();
  const permissions = new ConfigPermissions(home);
  vi.useFakeTimers();
  try {
    const boot = permissions.readBoot();
    if (phase === 'home') {
      const timeout = expect(boot).rejects.toThrow('PowerShell home ACL check: timed out after 30 seconds');
      await vi.advanceTimersByTimeAsync(30_000);
      await timeout;
      expect(hardener.child.kill).toHaveBeenCalledOnce();
      expect(worker.child.kill).toHaveBeenCalledOnce();
      expect(worker.child.stdin.readableLength).toBe(0);
    } else {
      await vi.advanceTimersByTimeAsync(29_500);
      expect(worker.child.stdin.readableLength).toBe(0);
      hardener.finish(valid);
      await vi.advanceTimersByTimeAsync(0);
      const id = requestId(worker);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(worker.child.kill).not.toHaveBeenCalled();
      if (phase === 'late success') {
        worker.child.stdout.write(id + '|1\n');
        expect((await boot).read?.current()).toBe(true);
      } else {
        await vi.advanceTimersByTimeAsync(1);
        expect((await boot).read).toBeUndefined();
        expect(worker.child.kill).toHaveBeenCalledOnce();
      }
    }
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); permissions.close(); removeTempHome(home); }
});

windows.each(['oversize', 'extra', 'partial', 'duplicate', 'write'])('refuses a bad first request or response (%s)', async kind => {
  const home = makeTempHome();
  const { hardener, worker } = bootChildren();
  if (kind === 'write') vi.spyOn(worker.child.stdin, 'write').mockImplementation(() => { throw new Error(home); });
  const permissions = new ConfigPermissions(home);
  try {
    const boot = permissions.readBoot();
    hardener.finish(valid);
    await turn();
    if (kind !== 'write') {
      const reply = requestId(worker) + '|1';
      if (kind === 'oversize') worker.child.stdout.write(reply + '\n' + 'x'.repeat(16384));
      if (kind === 'extra') worker.child.stdout.write(reply + '\n' + home);
      if (kind === 'duplicate') worker.child.stdout.write(reply + '\n' + reply + '\n');
      if (kind === 'partial') worker.finish(reply);
    }
    expect((await boot).read).toBeUndefined();
    expect(worker.child.kill).toHaveBeenCalledOnce();
    expect(fakeSpawn).toHaveBeenCalledTimes(2);
  } finally { permissions.close(); removeTempHome(home); }
});

windows('discards an unused worker when the configuration snapshot refuses a hard link', async () => {
  const home = makeTempHome();
  const { hardener, worker } = bootChildren();
  const permissions = new ConfigPermissions(home);
  try {
    fs.linkSync(path.join(home, 'config.json'), path.join(home, 'second'));
    const boot = permissions.readBoot();
    hardener.finish(valid);
    expect((await boot).read).toBeUndefined();
    expect(worker.child.stdin.readableLength).toBe(0);
    expect(worker.child.kill).toHaveBeenCalledOnce();
  } finally { permissions.close(); removeTempHome(home); }
});

for (const when of ['before', 'after']) {
  windows.each(['home', 'alias', 'file', 'mode'])(`rejects a changed %s ${when} the first ACL request`, async kind => {
    const root = makeTempHome();
    const original = path.join(root, 'original');
    const alias = path.join(root, 'alias');
    const file = path.join(original, 'config.json');
    fs.mkdirSync(original);
    fs.writeFileSync(file, '{}');
    fs.symlinkSync(original, alias, 'junction');
    const { hardener, worker } = bootChildren();
    const write = vi.spyOn(worker.child.stdin, 'write');
    const swap = vi.fn(() => {
      expect(write).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
      if (kind === 'home') {
        fs.renameSync(original, path.join(root, 'old'));
        fs.mkdirSync(original);
        fs.writeFileSync(file, '{}');
      } else if (kind === 'alias') {
        fs.unlinkSync(alias);
        fs.mkdirSync(path.join(root, 'other'));
        fs.symlinkSync(path.join(root, 'other'), alias, 'junction');
      } else if (kind === 'file') {
        fs.renameSync(file, file + '.old');
        fs.writeFileSync(file, '{}');
      } else fs.chmodSync(file, 0o400);
    });
    // The id is drawn after the snapshots, immediately before the first write.
    if (when === 'before') vi.mocked(randomInt).mockImplementationOnce(() => {
      swap();
      return 200_000_000_000_000;
    });
    const pending = Daemon.standalone(alias, false);
    try {
      expect(fakeSpawn).toHaveBeenCalledTimes(2);
      expect(worker.child.stdin.readableLength).toBe(0);
      expect(swap).not.toHaveBeenCalled();
      hardener.finish(valid);
      await turn();
      const id = requestId(worker);
      if (when === 'after') swap();
      expect(swap).toHaveBeenCalledOnce();
      worker.child.stdout.write(id + '|1\n');
      if (kind === 'home' || kind === 'alias') {
        await expect(pending).rejects.toBeInstanceOf(HomeIdentityError);
      } else {
        const { daemon } = await pending;
        try { expect(daemon['preparedBoot']?.candidate.reason).toBe('Could not verify permissions or read config.json.'); }
        finally { await daemon.stop(); }
      }
      expect(worker.child.kill).toHaveBeenCalledOnce();
    } finally {
      if (kind === 'mode') fs.chmodSync(file, 0o600);
      removeTempHome(root);
    }
  });
}
