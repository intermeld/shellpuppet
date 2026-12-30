/**
 * `~/.shellpuppet/` layout, permission hardening and the daemon state file
 * (design §2.2, §2.3, §4.1).
 *
 * Everything honours `SHELLPUPPET_HOME` so tests (and unusual setups) can
 * isolate themselves completely from the real per-user directory.
 */

import { randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { envValue } from '../core/environment.js';

/** Restart evidence that may outlive the daemon that first verified it. */
export interface RestartHandoff {
  restartFrom?: string | null;
  /** This handoff supersedes an older independent source. */
  restartSourcePending?: boolean;
  /** Present while verification is pending. Lists possible writers, oldest first. */
  restartCandidates?: string[];
}

/** Daemon discovery record: written atomically, read by every client. */
export interface DaemonState extends RestartHandoff {
  port: number;
  token: string;
  pid: number;
  version: string;
  startedAt: string;
  /** Random identity for this daemon process, independent of pid and wall time. */
  instanceId?: string;
  /** Authenticated listener proof is required before sending client credentials. */
  clientProof?: 1;
  /** Set by the daemon entry from the client's internal start marker. */
  startedWrapped?: boolean;
}

export function shellpuppetHome(env: NodeJS.ProcessEnv = process.env): string {
  return envValue(env, 'SHELLPUPPET_HOME') ?? path.join(os.homedir(), '.shellpuppet');
}

export function daemonStatePath(home: string): string {
  return path.join(home, 'daemon.json');
}

// Windows PowerShell ships with the .NET Framework ACL APIs. Paths are data
// in the environment, including homes containing quotes or wildcard characters.
const windowsAclScript = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$aclStage = 'identity'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
function Is-Private($acl, $flags) {
  $rules = @($acl.GetAccessRules($true, $true, $sid.GetType()))
  return ($acl.AreAccessRulesProtected -and $acl.GetOwner($sid.GetType()) -eq $sid -and
    $rules.Count -eq 1 -and !$rules[0].IsInherited -and $rules[0].IdentityReference -eq $sid -and
    $rules[0].AccessControlType -eq 'Allow' -and $rules[0].FileSystemRights -eq 'FullControl' -and
    [int]$rules[0].InheritanceFlags -eq $flags -and [int]$rules[0].PropagationFlags -eq 0)
}
function Protect-Item($item, $directory) {
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Unexpected reparse point' }
  $inherit = if ($directory) { 'OICI' } else { '' }
  $desired = 'D:P(A;' + $inherit + ';FA;;;' + $sid.Value + ')'
  $flags = if ($directory) { 3 } else { 0 }
  $acl = $item.GetAccessControl()
  $section = [Security.AccessControl.AccessControlSections]::Access
  if (!(Is-Private $acl $flags)) {
    $acl.SetSecurityDescriptorSddlForm($desired, $section)
    if ($acl.GetOwner($sid.GetType()) -ne $sid) { $acl.SetOwner($sid) }
    $item.SetAccessControl($acl)
    $acl = $item.GetAccessControl()
    if (!(Is-Private $acl $flags)) {
      throw 'Owner-only ACL verification failed'
    }
  }
}
$dir = [IO.DirectoryInfo]::new($env:SP_PRIVATE_HOME)
$aclStage = 'home directory ACL'
Protect-Item $dir $true
$aclStage = 'private file ACL'
foreach ($name in ([string]$env:SP_PRIVATE_FILES).Split('|', [StringSplitOptions]::RemoveEmptyEntries)) {
  $item = [IO.FileInfo]::new([IO.Path]::Combine($dir.FullName, $name))
  if ($name -in 'audit.log','daemon.log' -and !$item.Exists) {
    $item.Open([IO.FileMode]::OpenOrCreate, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite).Dispose()
    $item.Refresh()
  }
  if ($item.Exists) { Protect-Item $item $false }
}
$aclStage = 'identity result'
[Console]::Write($sid.Value + '|' + $identity.Owner.Value)
`;

const homePermissionProblem = 'Could not verify owner-only Windows permissions in the ShellPuppet home.';

/** Keep PowerShell stderr and exception messages, which can name private paths, out of diagnostics. */
export function windowsHomeFailure(stage: string, reason: string): HomeIdentityError {
  const detail = `${stage}: ${reason}`;
  return new HomeIdentityError(`${homePermissionProblem} ${detail}.`, { cause: new Error(detail) });
}

interface WindowsHome {
  path: string;
  sid: string;
  setFileOwner: boolean;
}

let privateWindowsHome: WindowsHome | undefined;

function systemTool(...parts: string[]): string {
  return path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', ...parts);
}

/** Reserve an empty owner-only file during the same bounded home ACL check. */
const reserveWindowsLauncher = `
$acl = [Security.AccessControl.FileSecurity]::new()
$acl.SetOwner($sid)
$acl.SetSecurityDescriptorSddlForm('D:P(A;;FA;;;' + $sid.Value + ')', 'Access')
$trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
$replace = [Security.AccessControl.FileSystemRights]'Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'
function Reserve-Launcher($root, $target) {
  if ($target.IndexOf($env:SP_LAUNCH_HOME, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
    [Console]::Write('|home')
    return
  }
  # A directory grant to delete children would allow the script to be replaced despite its DACL.
  try {
    # GetAccessControl can report a missing parent as an opaque Windows error.
    # GetAttributes distinguishes a missing directory from access denied.
    if (!([IO.File]::GetAttributes($root) -band [IO.FileAttributes]::Directory)) {
      [Console]::Write('|file')
      return
    }
    $directoryAcl = [IO.Directory]::GetAccessControl($root)
    if ($directoryAcl.GetOwner($sid.GetType()).Value -notin $trusted) { [Console]::Write('|owner'); return }
    $unsafe = $directoryAcl.GetAccessRules($true, $true, $sid.GetType()) | Where-Object {
      $_.AccessControlType -eq 'Allow' -and !($_.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
        $_.IdentityReference.Value -notin $trusted -and ($_.FileSystemRights -band $replace)
    }
    if ($unsafe) { [Console]::Write('|unsafe'); return }
    $stream = [IO.FileStream]::new($target, 'CreateNew', [Security.AccessControl.FileSystemRights]::Write,
      'None', 4096, 'None', $acl)
  } catch [UnauthorizedAccessException] { [Console]::Write('|access'); return }
    catch [IO.DirectoryNotFoundException], [IO.FileNotFoundException] { [Console]::Write('|missing'); return }
  $stream.Dispose()
  [Console]::Write('|' + $target)
}
Reserve-Launcher $env:SP_SCRIPT_ROOT $env:SP_SCRIPT_PATH
`;

// Only fixed folder labels and known reasons may reach a client or the log.
const launcherRefusals = new Map([
  ['home', 'would reveal the ShellPuppet home in the launcher path'],
  ['file', 'is not a folder'],
  ['owner', 'has an untrusted owner'],
  ['unsafe', 'allows other users to replace the launcher'],
  ['access', 'denied access'],
  ['missing', 'does not exist'],
]);

export class LauncherDirectoryError extends Error {}

function windowsHomeEnv(home: string, files = ['daemon.json', 'launcher-claims.json', 'parent-observations.json', 'previous-sessions.json', 'dashboard-layout.json', 'restart-source.json', 'session-sequence.json', 'session-sequence.backup.json', 'message-sequence.json', 'message-sequence.backup.json', 'config.json', 'daemon.log', 'audit.log']) {
  return { SystemRoot: process.env['SystemRoot'] ?? 'C:\\Windows', SP_PRIVATE_HOME: path.resolve(home), SP_PRIVATE_FILES: files.join('|') };
}

function windowsHomeIdentity(home: string, identity: string, expectedLauncher?: string): WindowsHome & { launcher?: string } {
  const fields = identity.split('|');
  const sidPattern = /^S-1-(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*))+$/;
  if (fields.length !== (expectedLauncher === undefined ? 2 : 3) ||
      !sidPattern.test(fields[0]!) || !sidPattern.test(fields[1]!)) {
    throw new Error('Missing Windows identity.');
  }
  const [sid, owner, launcher] = fields;
  if (expectedLauncher !== undefined && launcher !== expectedLauncher) throw new Error('Missing Windows identity.');
  return { path: path.resolve(home), sid: sid!, setFileOwner: owner !== sid,
    ...(expectedLauncher === undefined ? {} : { launcher: expectedLauncher }) };
}

/** Accept one complete PowerShell record and no other stdout. */
export function windowsReaderLine(output: string): string {
  if (!output.endsWith('\n')) throw new Error('Invalid reader output.');
  const line = output.slice(0, output.endsWith('\r\n') ? -2 : -1);
  if (/[\r\n]/.test(line)) throw new Error('Invalid reader output.');
  return line;
}

function secureWindowsHome(home: string, deadline = Infinity, launchHome?: string,
  files?: string[]): WindowsHome & { launcher?: string } {
  const powershell = systemTool('WindowsPowerShell', 'v1.0', 'powershell.exe');
  const checkDeadline = Math.min(Date.now() + 20_000, deadline);
  try {
    const launcherName = launchHome === undefined ? undefined : 'daemon-start-' + randomUUID() + '.mjs';
    const local = process.env['LOCALAPPDATA'];
    const profile = process.env['USERPROFILE'];
    const roots: [string, string | undefined][] = launchHome === undefined ? [['', undefined]] : [
      ['%LOCALAPPDATA%', local],
      ['%USERPROFILE%', profile],
      ['%SystemRoot%\\Temp', path.win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'Temp')],
    ];
    // If LOCALAPPDATA is unset, report it once for both dependent folders.
    if (launchHome !== undefined && local) roots.unshift(['%LOCALAPPDATA%\\Temp', path.win32.join(local, 'Temp')]);
    const refused: string[] = [];
    const script = '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n' +
      windowsAclScript + (launchHome === undefined ? '' : reserveWindowsLauncher) + '[Console]::WriteLine()\n';
    for (const [label, root] of roots) {
      if (launchHome !== undefined && !root) {
        refused.push(label + ' is not set');
        continue;
      }
      const timeout = checkDeadline - Date.now();
      if (timeout <= 0) throw windowsHomeFailure('PowerShell home ACL check', 'deadline expired before starting');
      const expectedLauncher = root === undefined ? undefined : path.win32.join(root, launcherName!);
      // The target is chosen here; the reader may only confirm this exact spelling.
      if (expectedLauncher && (!path.win32.isAbsolute(expectedLauncher) ||
          !/^[A-Za-z]:\\/.test(expectedLauncher) || expectedLauncher.includes('..'))) {
        refused.push(label + ' needs an absolute local drive path without ".."');
        continue;
      }
      const identity = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64')], {
        windowsHide: true, stdio: 'pipe', timeout, encoding: 'utf8',
        env: { ...windowsHomeEnv(home, files), ...(expectedLauncher === undefined ? {} : {
            SP_LAUNCH_HOME: launchHome, SP_SCRIPT_ROOT: root, SP_SCRIPT_PATH: expectedLauncher, SP_SCRIPT_NAME: launcherName,
          }) },
      });
      try {
        const line = windowsReaderLine(identity);
        if (expectedLauncher) {
          const fields = line.split('|');
          const reason = fields.length === 3 && launcherRefusals.get(fields[2]!);
          if (reason) {
            windowsHomeIdentity(home, fields.slice(0, 2).join('|'));
            refused.push(label + ' ' + reason);
            continue;
          }
        }
        return windowsHomeIdentity(home, line, expectedLauncher);
      } catch { throw windowsHomeFailure('PowerShell home ACL check', 'returned an invalid identity'); }
    }
    throw new LauncherDirectoryError('Could not reserve the Windows daemon launcher. ' +
      refused.join('. ') + '. Make sure %LOCALAPPDATA%\\Temp is a private, writable folder outside the ShellPuppet home and try again.');
  } catch (error) {
    if (error instanceof HomeIdentityError || error instanceof LauncherDirectoryError) throw error;
    const failure = error as NodeJS.ErrnoException & { status?: number; killed?: boolean };
    const reason = failure.code === 'ETIMEDOUT' || failure.killed ? 'timed out' :
      typeof failure.status === 'number' ? `exited with code ${failure.status}` :
        'could not start or verify the ACL';
    throw windowsHomeFailure('PowerShell home ACL check', reason);
  }
}

function privateFileAclArgs(temporary: string, security: WindowsHome): string[][] {
  const args = [[temporary, '/inheritance:r', '/grant:r', '*' + security.sid + ':F', '/L', '/Q']];
  // An elevated token can create files owned by its Administrators group.
  if (security.setFileOwner) args.push([temporary, '/setowner', '*' + security.sid, '/L', '/Q']);
  return args;
}

const renameDelays = [2, 4, 8, 16, 32, 64];

/** A Windows scanner or indexer can hold a file for tens of milliseconds.
 * Short first waits let a brief hold clear quickly. Only a refused rename
 * can cost the full 126 ms per copy. Keep both copies in one turn, so
 * heartbeats, notice timers and typing can wait up to 252 ms for the pair. */
function replacePrivateFile(temporary: string, target: string, check: (retry: boolean) => void): void {
  for (let attempt = 0; ; attempt++) {
    check(attempt > 0);
    try {
      fs.renameSync(temporary, target);
      return;
    } catch (error) {
      const delay = renameDelays[attempt];
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || delay === undefined ||
          (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

function sameTemporary(temporary: string, original: fs.BigIntStats, singleLink = true): boolean {
  const entry = fs.lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
  return entry?.dev === original.dev && entry.ino === original.ino && (!singleLink || entry.nlink === 1n);
}

/** Prepare and write the private inode before linking or renaming it into place. */
function withPrivateTemp(target: string, contents: string,
  publish: (temporary: string, original?: fs.BigIntStats) => void, durable = false): void {
  const temporary = target + '.' + randomUUID() + '.tmp';
  if (process.platform === 'win32') {
    const home = fs.realpathSync.native(path.dirname(target));
    if (privateWindowsHome?.path !== home) privateWindowsHome = secureWindowsHome(home);
  }
  const fd = fs.openSync(temporary, 'wx', 0o600);
  let original: fs.BigIntStats | undefined;
  try {
    try {
      if (process.platform === 'win32') {
        original = fs.fstatSync(fd, { bigint: true });
        // The new empty file inherits only the verified home ACL. Replace
        // inheritance with an explicit grant before writing the first byte.
        for (const args of privateFileAclArgs(temporary, privateWindowsHome!)) {
          execFileSync(systemTool('icacls.exe'), args, { windowsHide: true, stdio: 'pipe', timeout: 15_000 });
        }
      }
      fs.writeFileSync(fd, contents);
      if (durable) fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    publish(temporary, original);
  } finally {
    // A successful discovery claim leaves a second link to this file.
    if (!original || sameTemporary(temporary, original, false)) fs.rmSync(temporary, { force: true });
  }
}

export function writePrivateRecord(target: string, value: unknown, beforePublish?: (retry: boolean) => void, durable = false): void {
  withPrivateTemp(target, JSON.stringify(value), (temporary, original) => {
    replacePrivateFile(temporary, target, retry => {
      beforePublish?.(retry);
      if (retry && original && !sameTemporary(temporary, original)) throw new Error('The staged private record changed.');
    });
    if (durable && process.platform !== 'win32') {
      const dir = fs.openSync(path.dirname(target), 'r');
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    }
  }, durable);
}

/** Harden an empty sequence file off the Windows terminal event loop. */
export async function prepareSequenceRecord(home: VerifiedHome, name: string) {
  const directory = home.verifiedHome();
  const target = path.join(directory, name);
  const temporary = target + '.' + randomUUID() + '.tmp';
  const security = privateWindowsHome;
  if (security?.path !== directory) throw new Error('The private home permissions are unavailable.');
  const fd = fs.openSync(temporary, 'wx', 0o600);
  const original = fs.fstatSync(fd, { bigint: true });
  let open = true;
  const matches = () => {
    home.verifiedHome();
    return sameTemporary(temporary, original);
  };
  const close = () => {
    if (open) { fs.closeSync(fd); open = false; }
  };
  const discard = () => {
    close();
    try {
      if (matches()) fs.unlinkSync(temporary);
    } catch (error) {
      // Leave the name alone if the directory can no longer be verified.
      if (!(error instanceof HomeIdentityError)) throw error;
    }
  };
  try {
    for (const args of privateFileAclArgs(temporary, security)) {
      await promisify(execFile)(systemTool('icacls.exe'), args, { windowsHide: true, timeout: 15_000 });
    }
    return { discard, write(value: unknown, beforePublish: (retry: boolean) => void) {
      if (!matches()) throw new Error('The staged private sequence record changed.');
      fs.writeFileSync(fd, JSON.stringify(value));
      fs.fsyncSync(fd);
      close();
      replacePrivateFile(temporary, target, retry => {
        beforePublish(retry);
        if (!matches()) throw new Error('The staged private sequence record changed.');
      });
    } };
  } catch (error) { discard(); throw error; }
}

export type PreparedSequenceRecord = Awaited<ReturnType<typeof prepareSequenceRecord>>;

/** Stage an owner-only record while the accepted record remains at its canonical path. */
export async function writeVerifiedRecord(home: VerifiedHome, name: string, value: () => unknown,
  verify: () => Promise<boolean>, beforePublish: () => void): Promise<boolean> {
  const target = path.join(home.verifiedHome(), name);
  const temporary = target + '.' + randomUUID() + '.tmp';
  let published = false;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      if (process.platform === 'win32') {
        // secureHome established this process's user SID before the watcher started.
        for (const args of privateFileAclArgs(temporary, privateWindowsHome!)) {
          await promisify(execFile)(systemTool('icacls.exe'), args, { windowsHide: true, timeout: 15_000 });
        }
      }
      if (!await verify()) return false;
      home.verifiedHome();
      const opened = fs.fstatSync(fd, { bigint: true });
      const named = fs.lstatSync(temporary, { bigint: true });
      if (named.dev !== opened.dev || named.ino !== opened.ino || named.nlink !== 1n) return false;
      // Include claims made or released while the permission check was pending.
      fs.writeFileSync(fd, JSON.stringify(value()));
    } finally { fs.closeSync(fd); }
    beforePublish();
    fs.renameSync(temporary, target);
    published = true;
    return true;
  } finally {
    if (!published) {
      home.verifiedHome();
      fs.rmSync(temporary, { force: true });
    }
  }
}

export function daemonLogPath(home: string): string {
  return path.join(home, 'daemon.log');
}

export function configPath(home: string): string {
  return path.join(home, 'config.json');
}

interface HomeDirectory {
  directory: string;
  stat: fs.BigIntStats;
}

function prepareHomeDirectory(home: string): HomeDirectory {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const directory = fs.realpathSync.native(home);
  const stat = fs.lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || (process.getuid && stat.uid !== BigInt(process.getuid()))) {
    throw new Error('The ShellPuppet home must be an ordinary directory owned by the current user.');
  }
  if (process.platform !== 'win32') {
    fs.chmodSync(directory, 0o700);
    const hardened = fs.lstatSync(directory, { bigint: true });
    if (stat.dev !== hardened.dev || stat.ino !== hardened.ino || (hardened.mode & 0o777n) !== 0o700n) {
      throw new Error('The ShellPuppet home changed during permission hardening.');
    }
    return { directory, stat: hardened };
  }
  return { directory, stat };
}

/** The daemon runs its initial hardening in a bounded one-shot ACL reader. */
export async function ensureWatchedHome(home: string, harden: (script: string, env: NodeJS.ProcessEnv) => Promise<string>): Promise<HomeDirectory> {
  const { directory, stat } = prepareHomeDirectory(home);
  if (process.platform !== 'win32') return { directory, stat };
  try {
    const identity = await harden(windowsAclScript, windowsHomeEnv(directory));
    try { privateWindowsHome = windowsHomeIdentity(directory, identity); }
    catch { throw windowsHomeFailure('PowerShell home ACL check', 'returned an invalid identity'); }
    return { directory, stat };
  } catch (error) {
    if (error instanceof HomeIdentityError) throw error;
    throw windowsHomeFailure('PowerShell home ACL check', 'failed before verification');
  }
}

/** Repair existing homes too, before reading a credential or publishing one. */
export function ensureHome(home: string, deadline?: number, reserveLauncher = false): string | undefined {
  const { directory } = prepareHomeDirectory(home);
  if (process.platform === 'win32') {
    const secured = secureWindowsHome(directory, deadline, reserveLauncher ? path.resolve(home) : undefined);
    privateWindowsHome = secured;
    return secured.launcher;
  }
  return undefined;
}

/** Verify cleanup's existing discovery record without creating daemon log files. */
export function ensureRemovalHome(home: string): void {
  const { directory } = prepareHomeDirectory(home);
  if (process.platform === 'win32') privateWindowsHome = secureWindowsHome(directory, Infinity, undefined, ['daemon.json']);
}

/**
 * The state file can hold a live discovery record, a credential-free restart
 * handoff for the next owner, or content that is neither (an
 * emptied, truncated or hand-edited file), kept so that only that same content
 * is ever removed; nothing; or a read that failed, which says nothing about
 * the content and so is left alone.
 */
export type DaemonStateFile =
  | { kind: 'record'; state: DaemonState }
  | { kind: 'restart-handoff'; handoff: RestartHandoff }
  | { kind: 'not-a-record'; raw: string }
  | { kind: 'missing' }
  | { kind: 'unreadable' };

export interface VerifiedHome {
  readonly homePath: string;
  verifiedHome(): string;
}

export class HomeIdentityError extends Error {}
export class HomeOwnershipError extends Error {}

export function isHomeError(error: unknown): error is HomeIdentityError | HomeOwnershipError {
  return error instanceof HomeIdentityError || error instanceof HomeOwnershipError;
}

function directoryOf(home: string | VerifiedHome): string {
  return typeof home === 'string' ? home : home.homePath;
}

/** Bind the opened record to its entry in the directory this daemon hardened. */
export function readHomeRecord(home: VerifiedHome, name: string): string {
  const file = path.join(home.homePath, name);
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      const entry = fs.statSync(path.join(home.verifiedHome(), name), { bigint: true });
      if (opened.dev !== entry.dev || opened.ino !== entry.ino) throw new Error('Private record changed during the read.');
      return fs.readFileSync(fd, 'utf8');
    } finally { fs.closeSync(fd); }
  } finally { home.verifiedHome(); }
}

export function inspectDaemonState(home: string | VerifiedHome): DaemonStateFile {
  let raw: string;
  try {
    raw = typeof home === 'string' ? fs.readFileSync(daemonStatePath(home), 'utf8') : readHomeRecord(home, 'daemon.json');
  } catch (error) {
    if (error instanceof HomeIdentityError) throw error;
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'unreadable' };
  }
  return parseDaemonState(raw);
}

export function isDaemonInstanceId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
}

/** Daemon restart writers use crypto.randomUUID(), a canonical lower-case v4 ID. */
export function isRestartInstanceId(value: unknown): value is string {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

export function hasValidRestartCandidates(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(isRestartInstanceId);
}

export function restartSourceId(value: unknown): string | null {
  return typeof value === 'object' && value !== null && 'restartFrom' in value &&
    isRestartInstanceId(value.restartFrom) ? value.restartFrom : null;
}

/** Only a real writer ID or a non-empty list of writer IDs preserves a dead record. */
export function hasRestartEvidence(record: RestartHandoff): boolean {
  return restartSourceId(record) !== null || hasValidRestartCandidates(record.restartCandidates);
}

function parseDaemonState(raw: string): DaemonStateFile {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as DaemonState).port === 'number' &&
      typeof (parsed as DaemonState).token === 'string' &&
      typeof (parsed as DaemonState).pid === 'number'
    ) {
      return { kind: 'record', state: parsed as DaemonState };
    }
    const handoff = parsed as RestartHandoff | null;
    if (handoff && (restartSourceId(handoff) !== null || (handoff.restartFrom === null &&
        hasValidRestartCandidates(handoff.restartCandidates)))) {
      return { kind: 'restart-handoff', handoff };
    }
  } catch { /* Incomplete or hand-edited discovery record. */ }
  return { kind: 'not-a-record', raw };
}

export function readDaemonState(home: string | VerifiedHome): DaemonState | null {
  const file = inspectDaemonState(home);
  return file.kind === 'record' ? file.state : null;
}

function removeDaemonState(home: string): void {
  try {
    fs.unlinkSync(daemonStatePath(home));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * Remove the state file only while it still names `record`'s daemon, so that
 * clearing a stale record cannot delete one that another daemon has just
 * claimed in its place. The caller must hold daemon-owner across this entire
 * synchronous check and unlink.
 */
export function removeDaemonStateIf(home: string | VerifiedHome, record: { pid: number; port: number; token?: string; instanceId?: string }): void {
  const current = readDaemonState(home);
  if (current !== null && !hasRestartEvidence(current) && current.pid === record.pid && current.port === record.port &&
      (record.token === undefined || current.token === record.token) &&
      (record.instanceId === undefined || current.instanceId === record.instanceId)) {
    removeDaemonState(directoryOf(home));
  }
}

/**
 * Remove a state file that holds no daemon record, only while it still holds
 * exactly the content `raw` that was judged. A claim links a complete file
 * into place, so a record claimed in the meantime stays; a writer outside
 * ShellPuppet that rewrites the file in place can still lose its write. The
 * caller must hold daemon-owner across this entire synchronous operation.
 */
export function removeDaemonStateIfNotARecord(home: string | VerifiedHome, raw: string): void {
  const current = inspectDaemonState(home);
  if (current.kind === 'not-a-record' && current.raw === raw) {
    removeDaemonState(directoryOf(home));
  }
}

/**
 * Atomically CLAIM the state file (design §2.2's crash-safe startup, extended
 * for the auto-start race). Two daemons racing must not both believe they won:
 *
 * 1. content is written to a temp file in the same directory (never partial);
 * 2. `fs.link(temp, daemon.json)` publishes it: link() fails with EEXIST if
 *    the file exists, so exactly one racer succeeds. (A plain rename() would
 *    overwrite and let the LAST writer win while both think they did.)
 *
 * Returns false when a file is already there. The caller then judges what it
 * holds: it defers to a running daemon, or clears a record whose daemon has
 * gone, or a file that holds no record, and retries.
 */
export function claimDaemonState(home: string, state: DaemonState): boolean {
  const target = daemonStatePath(home);
  let claimed = false;
  withPrivateTemp(target, JSON.stringify(state, null, 2), temporary => {
    try {
      fs.linkSync(temporary, target);
      claimed = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  });
  return claimed;
}
