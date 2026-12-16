import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfigPermissions } from '../../src/daemon/configWatcher.js';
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
    expect(failure?.message).toContain('returned an invalid identity');
    expect(() => reader.verifiedHome()).toThrow(HomeIdentityError);
  } finally { reader.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('refuses an unterminated config reread', async () => {
  const home = makeTempHome();
  fakeSpawn.mockImplementationOnce(() => childReply(valid, 0))
    .mockImplementationOnce(() => childReply('1', 0));
  const reader = new ConfigPermissions(home);
  try {
    await reader.secureHome();
    await expect(reader.read()).rejects.toThrow('Cannot verify owner-only permissions');
  } finally { reader.close(); removeTempHome(home); }
});

it.skipIf(process.platform !== 'win32')('refuses output after a positive config reread', async () => {
  const home = makeTempHome();
  fakeSpawn.mockImplementationOnce(() => childReply(valid, 0))
    .mockImplementationOnce(() => childReply('1\nextra', 0));
  const reader = new ConfigPermissions(home);
  try {
    await reader.secureHome();
    await expect(reader.read()).rejects.toThrow('Cannot verify owner-only permissions');
    expect(fakeSpawn).toHaveBeenCalledTimes(2);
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
