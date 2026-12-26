import * as fs from 'node:fs';
import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { join, resolve } from 'node:path';
import { configPath, ensureWatchedHome, HomeIdentityError, windowsHomeFailure, windowsReaderLine } from './paths.js';

export interface ConfigRead {
  text?: string;
  /** Recheck the same directory and file after asynchronous verification and preparation. */
  current(): boolean;
  /** Revalidate the directory after creating a private staging file. */
  recheckDirectory?: () => Promise<boolean>;
}

const permissionProblem = 'Cannot verify owner-only permissions for config.json or its directory.';
export const WINDOWS_HOME_STARTUP_TIMEOUT_MS = 30_000;
const aclStages = new Set(['identity', 'home directory ACL', 'private file ACL', 'identity result']);
const windowsPermissions = `
function Test-ConfigPermissions([bool]$includeFile) {
$ErrorActionPreference = 'Stop'
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $id.User
$items = @([IO.DirectoryInfo]::new($env:SP_HOME))
if ($includeFile) { $items += [IO.FileInfo]::new([IO.Path]::Combine($env:SP_HOME,'config.json')) }
foreach ($item in $items) {
  if (!$item.Exists) { return $false }
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
  $acl = $item.GetAccessControl()
  $rules = @($acl.GetAccessRules($true,$true,$sid.GetType()))
  if ($rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or
      $rules[0].AccessControlType -ne 'Allow' -or [int]$rules[0].PropagationFlags -ne 0 -or $rules[0].FileSystemRights -ne 'FullControl') { return $false }
  $owner = $acl.GetOwner($sid.GetType())
  if ($owner -ne $sid -and !($item -is [IO.FileInfo] -and $rules[0].IsInherited -and $owner -eq $id.Owner)) { return $false }
  if ($item -is [IO.DirectoryInfo] -and (!$acl.AreAccessRulesProtected -or [int]$rules[0].InheritanceFlags -ne 3)) { return $false }
}
return $true
}
`;

const powershell = () => join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const argsFor = (script: string) => ['-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from(windowsPermissions + script, 'utf16le').toString('base64')];
const aclEnv = (home: string) => ({ SystemRoot: process.env['SystemRoot'], SP_HOME: home });

function namesDirectory(spelling: string, expected: fs.BigIntStats): boolean {
  try {
    const named = fs.statSync(spelling, { bigint: true });
    return named.dev === expected.dev && named.ino === expected.ino;
  } catch { return false; }
}

function validAclReplyPrefix(fragment: string, pending: Iterable<string>, completed: Set<string>): boolean {
  if (!fragment) return true;
  for (const id of pending) {
    if (completed.has(id)) continue;
    if (`${id}|0\r`.startsWith(fragment) || `${id}|1\r`.startsWith(fragment)) return true;
  }
  return false;
}

/** Keep startup verification one-shot and reuse a bounded, validated ACL reader for rereads. */
export class ConfigPermissions {
  private child?: ChildProcessWithoutNullStreams;
  private reply?: (line?: string, failure?: HomeIdentityError) => void;
  private secured?: { directory: string; spelling: string; stat: fs.BigIntStats };
  private aclReader?: ChildProcessWithoutNullStreams;
  private awaitingBootCheck = false;
  private aclOutput = '';
  private aclSequence?: number;
  private readonly aclReplies = new Map<string, {
    resolve(value: string): void; reject(error: HomeIdentityError): void; timer: NodeJS.Timeout;
  }>();

  constructor(private readonly home: string) {}

  /** Only daemon boot starts the reader early. A lost reader must fail this read. */
  async readBoot(): Promise<{ home: string; read: ConfigRead | undefined }> {
    this.awaitingBootCheck = process.platform === 'win32';
    try {
      const home = await this.secureHome();
      const read = await this.read().catch(() => undefined);
      return { home, read };
    } finally {
      // A snapshot refusal can prevent the first request altogether.
      if (this.awaitingBootCheck) {
        this.awaitingBootCheck = false;
        this.close();
      }
    }
  }

  async secureHome(): Promise<string> {
    this.secured = undefined;
    try {
      const spelling = resolve(this.home);
      const secured = await ensureWatchedHome(this.home, (script, env) => {
        this.close();
        const directory = env['SP_PRIVATE_HOME']!;
        this.startReader(directory, script, env);
        const reply = this.waitForReply(WINDOWS_HOME_STARTUP_TIMEOUT_MS, 'PowerShell home ACL check');
        if (this.awaitingBootCheck) {
          // Only start PowerShell. Its first ReadLine waits for check() after verification.
          try { this.startAclReader(directory); }
          catch { this.stopAclReader(windowsHomeFailure('PowerShell reader', 'could not start')); }
        }
        return reply;
      });
      // Normalising a path can collapse ".." across a symbolic link.
      // Use that spelling only if it reaches the directory we actually hardened.
      const useSpelling = spelling === secured.directory || namesDirectory(spelling, secured.stat);
      this.secured = { ...secured, spelling: useSpelling ? spelling : secured.directory };
      return this.verifiedHome();
    } catch (error) { this.secured = undefined; this.close(); throw error; }
  }

  verifiedHome(): string {
    if (!this.secured) throw new HomeIdentityError(permissionProblem);
    const { directory, spelling, stat } = this.secured;
    let current;
    try { current = fileStat(directory); }
    catch (error) { throw new HomeIdentityError(permissionProblem, { cause: error }); }
    if (!current?.isDirectory() || stat.dev !== current.dev || stat.ino !== current.ino) throw new HomeIdentityError(permissionProblem);
    if (spelling !== directory && !namesDirectory(spelling, stat)) throw new HomeIdentityError(permissionProblem);
    return directory;
  }

  /** The caller's absolute spelling, while it still names the secured directory. */
  get homePath(): string {
    this.verifiedHome();
    return this.secured!.spelling;
  }

  /** Inspect the opened file and its entry under the directory we hardened. */
  async read(): Promise<ConfigRead> {
    const { secured } = this;
    if (!secured) throw new Error(permissionProblem);
    const home = secured.directory;
    const file = configPath(home);
    const dir = fileStat(home);
    if (!dir?.isDirectory() || dir.dev !== secured.stat.dev || dir.ino !== secured.stat.ino) throw new Error(permissionProblem);
    const before = fileStat(file);
    const uid = process.getuid?.();
    if ((before && (!before.isFile() || before.nlink !== 1n)) ||
        (uid !== undefined && (dir.uid !== BigInt(uid) || (dir.mode & 0o077n) !== 0n ||
          (before && (before.uid !== BigInt(uid) || (before.mode & 0o022n) !== 0n))))) throw new Error(permissionProblem);
    let verifiedDir = dir;
    const current = () => same(verifiedDir, fileStat(home)) && same(before, fileStat(file));
    const recheckDirectory = async () => {
      const directory = fileStat(home);
      if (!directory || directory.dev !== dir.dev || directory.ino !== dir.ino ||
        directory.mode !== dir.mode || directory.uid !== dir.uid || directory.gid !== dir.gid ||
        !same(before, fileStat(file))) return false;
      if (process.platform === 'win32') await this.check(before !== undefined);
      verifiedDir = directory;
      return current();
    };
    // Permissions can change without changing the bytes. Verify them on every reread.
    if (process.platform === 'win32') {
      try {
        await this.check(before !== undefined);
      } catch { throw new Error(permissionProblem); }
    }
    if (!current()) throw new Error('config.json changed during the read.');
    if (!before) return { current, recheckDirectory };
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    const fd = fs.openSync(file, flags);
    try {
      if (!same(before, fs.fstatSync(fd, { bigint: true }))) throw new Error('config.json changed during the read.');
      const bytes = fs.readFileSync(fd);
      if (!current() || !same(before, fs.fstatSync(fd, { bigint: true }))) throw new Error('config.json changed during the read.');
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch { throw new Error('config.json is not valid UTF-8.'); }
      return { text, current, recheckDirectory };
    } finally { fs.closeSync(fd); }
  }

  private startReader(directory: string, hardening?: string, env?: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    // Each request owns a reader so that exit status and all stdout precede acceptance.
    const startup = hardening === undefined ? '' : `try {
${hardening}
[Console]::WriteLine()
[Console]::Out.Flush()
} catch {
  $stage = if ($aclStage -in @('identity', 'home directory ACL', 'private file ACL', 'identity result')) {
    $aclStage
  } else { 'PowerShell home ACL check' }
  [Console]::WriteLine('ACL_ERROR|' + $stage)
  [Console]::Out.Flush()
  exit 1
}
`;
    const script = startup + (hardening === undefined ? `
$line = [Console]::ReadLine()
if ($null -ne $line) {
  try { $ok = Test-ConfigPermissions ($line -eq '1') } catch { $ok = $false }
  [Console]::WriteLine([int]$ok)
  [Console]::Out.Flush()
}` : '');
    const child = this.child = spawn(powershell(), argsFor(script), { windowsHide: true, env: { ...aclEnv(directory), ...env }, stdio: 'pipe' });
    child.stderr.resume();
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
      if (output.length > 16_384 && this.child === child) {
        this.close(windowsHomeFailure('PowerShell reader', 'returned an invalid identity'));
      }
    });
    const lost = (reason: string) => {
      if (this.child === child) this.close(windowsHomeFailure('PowerShell reader', reason));
    };
    child.on('error', error => {
      const code = (error as NodeJS.ErrnoException).code;
      lost(code && /^[A-Z0-9_]+$/.test(code) ? `could not start (${code})` : 'could not start');
    });
    child.stdin.on('error', () => lost('input stream failed'));
    child.stdout.on('error', () => lost('output stream failed'));
    child.stderr.on('error', () => lost('output stream failed'));
    child.once('close', (code, signal) => {
      if (this.child !== child) return;
      this.child = undefined;
      if (code !== 0) {
        // The hardener's explicit stage report is fixed, with no exception text.
        try {
          const line = windowsReaderLine(output);
          if (line.startsWith('ACL_ERROR|')) { this.reply?.(line); return; }
        } catch { /* An incomplete stage report cannot override the exit cause. */ }
        const cause = signal ? 'terminated by signal'
          : `exited with code ${Number.isInteger(code) ? code : 'unknown'}`;
        this.reply?.(undefined, windowsHomeFailure('PowerShell reader', cause));
        return;
      }
      try { this.reply?.(windowsReaderLine(output)); }
      catch { this.reply?.(undefined, windowsHomeFailure('PowerShell reader', 'returned an invalid identity')); }
    });
    if (hardening !== undefined) child.stdin.end();
    return child;
  }

  private waitForReply(timeout: number, stage: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(windowsHomeFailure(stage, `timed out after ${timeout / 1000} seconds`)), timeout).unref();
      this.reply = (line, failure) => {
        clearTimeout(timer);
        this.reply = undefined;
        if (failure) reject(failure);
        else if (line?.startsWith('ACL_ERROR|')) {
          const reported = line.slice('ACL_ERROR|'.length);
          reject(windowsHomeFailure(aclStages.has(reported) ? reported : 'PowerShell home ACL check', 'ACL verification failed'));
        } else if (line === undefined) reject(windowsHomeFailure(stage, 'reader closed before replying'));
        else resolve(line);
      };
    });
  }

  private startAclReader(directory: string): ChildProcessWithoutNullStreams {
    if (this.aclReader) return this.aclReader;
    // A request id prevents a late or overlapping reply from satisfying another read.
    const script = `
while ($null -ne ($line = [Console]::ReadLine())) {
  if ($line -notmatch '^([0-9]+)[|]([01])$') { exit 2 }
  $requestId = $Matches[1]
  try { $ok = Test-ConfigPermissions ($Matches[2] -eq '1') } catch { $ok = $false }
  [Console]::WriteLine($requestId + '|' + [int]$ok)
  [Console]::Out.Flush()
}`;
    const child = this.aclReader = spawn(powershell(), argsFor(script),
      { windowsHide: true, env: aclEnv(directory), stdio: 'pipe' });
    const lost = () => {
      if (this.aclReader === child) this.stopAclReader(windowsHomeFailure('PowerShell reader', 'output stream failed'));
    };
    if (this.awaitingBootCheck) {
      const early = () => { if (this.awaitingBootCheck) lost(); };
      child.once('exit', early);
      child.stdin.once('close', early);
      child.stdout.once('end', early);
      child.stdout.once('close', early);
      child.stderr.once('data', early);
      child.stderr.once('end', early);
      child.stderr.once('close', early);
    } else child.stdout.setEncoding('utf8');
    child.stderr.resume();
    child.stderr.on('error', lost);
    child.stdout.on('error', lost);
    child.stdout.on('data', (chunk: string | Buffer) => {
      if (this.aclReader !== child) return;
      // Before the request even one byte of a partial UTF-8 character is unsolicited.
      if (this.awaitingBootCheck || typeof chunk !== 'string') { lost(); return; }
      this.aclOutput += chunk;
      if (this.aclOutput.length > 16_384) {
        this.stopAclReader(windowsHomeFailure('PowerShell reader', 'returned an invalid identity'));
        return;
      }
      const lines = this.aclOutput.split('\n');
      this.aclOutput = lines.pop()!;
      const completed: { id: string; result: string }[] = [];
      const seen = new Set<string>();
      for (const raw of lines) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        const match = /^([0-9]+)\|([01])$/.exec(line);
        if (!match || !this.aclReplies.has(match[1]!) || seen.has(match[1]!)) {
          this.stopAclReader(windowsHomeFailure('PowerShell reader', 'returned an invalid identity'));
          return;
        }
        seen.add(match[1]!);
        completed.push({ id: match[1]!, result: match[2]! });
      }
      // A newline ends a reply only if every other byte already received can
      // still belong to a different pending request. Reject idle extra output.
      if (!validAclReplyPrefix(this.aclOutput, this.aclReplies.keys(), seen)) {
        this.stopAclReader(windowsHomeFailure('PowerShell reader', 'returned an invalid identity'));
        return;
      }
      for (const { id, result } of completed) {
        const pending = this.aclReplies.get(id)!;
        this.aclReplies.delete(id);
        clearTimeout(pending.timer);
        pending.resolve(result);
      }
    });
    child.on('error', error => {
      if (this.aclReader !== child) return;
      const code = (error as NodeJS.ErrnoException).code;
      this.stopAclReader(windowsHomeFailure('PowerShell reader',
        code && /^[A-Z0-9_]+$/.test(code) ? `could not start (${code})` : 'could not start'));
    });
    child.stdin.on('error', () => {
      if (this.aclReader === child) this.stopAclReader(windowsHomeFailure('PowerShell reader', 'input stream failed'));
    });
    child.once('close', (code, signal) => {
      if (this.aclReader !== child) return;
      const cause = signal ? 'terminated by signal'
        : `exited with code ${Number.isInteger(code) ? code : 'unknown'}`;
      this.stopAclReader(windowsHomeFailure('PowerShell reader', cause));
    });
    return child;
  }

  /** Cancel the configuration read without interrupting a pending home verification. */
  stopAclReader(failure?: HomeIdentityError): void {
    const child = this.aclReader;
    this.aclReader = undefined;
    this.aclSequence = undefined;
    this.aclOutput = '';
    for (const pending of this.aclReplies.values()) {
      clearTimeout(pending.timer);
      failure ??= windowsHomeFailure('PowerShell reader', 'reader closed before replying');
      pending.reject(failure);
    }
    this.aclReplies.clear();
    child?.stdin.end();
    child?.kill();
  }

  private async check(includeFile: boolean): Promise<void> {
    const directory = this.verifiedHome();
    const child = this.awaitingBootCheck ? this.aclReader : this.startAclReader(directory);
    if (!child) throw new Error(permissionProblem);
    if (this.awaitingBootCheck) {
      // A paused pipe can already hold a prefix without having emitted data.
      if (child.stdout.readableLength) {
        this.stopAclReader(windowsHomeFailure('PowerShell reader', 'returned an invalid identity'));
        throw new Error(permissionProblem);
      }
      child.stdout.setEncoding('utf8');
      this.awaitingBootCheck = false;
    }
    // Bytes still in transit from before the request must not predict its id.
    this.aclSequence ??= randomInt(2 ** 47, 2 ** 48);
    const id = String(this.aclSequence++);
    const reply = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => this.stopAclReader(windowsHomeFailure('PowerShell config ACL check',
        'timed out after 10 seconds')), 10_000).unref();
      this.aclReplies.set(id, { resolve, reject, timer });
    });
    try { child.stdin.write(`${id}|${includeFile ? '1' : '0'}\n`); }
    catch { this.stopAclReader(windowsHomeFailure('PowerShell reader', 'input stream failed')); }
    if (await reply !== '1') throw new Error(permissionProblem);
  }

  close(failure?: HomeIdentityError): void {
    this.stopAclReader(failure);
    const child = this.child;
    this.child = undefined;
    this.reply?.(undefined, failure);
    child?.stdin.end();
    child?.kill();
  }
}

function fileStat(file: string): fs.BigIntStats | undefined {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

function same(a: fs.BigIntStats | undefined, b: fs.BigIntStats | undefined): boolean {
  if (!a || !b) return a === b;
  return a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs &&
    a.size === b.size && a.mode === b.mode && a.uid === b.uid;
}

interface Watch { on(event: 'error', listener: () => void): unknown; close(): void }
export type WatchHealth = 'watching' | 'polling' | 'stopped';

export class ConfigWatcher {
  private watch?: Watch;
  private timer?: NodeJS.Timeout;
  private poll?: NodeJS.Timeout;
  private burst?: number;
  private stopped = false;
  private dirty = false;
  private running?: Promise<void>;
  private retryAt = 0;
  private retryMs = 1000;

  constructor(private readonly options: {
    watch(notify: (filename: string | null) => void): Watch;
    read(): Promise<ConfigRead>;
    receive(read: ConfigRead): void | Promise<void>;
    fail(reason: string): void;
    health(state: WatchHealth): void;
  }) {}

  private attach(): void {
    if (this.watch || Date.now() < this.retryAt) return;
    const failed = () => {
      if (this.stopped) return;
      this.watch?.close();
      this.watch = undefined;
      this.retryAt = Date.now() + this.retryMs;
      this.retryMs = Math.min(30_000, 2 * this.retryMs);
      this.options.health('polling');
    };
    try {
      this.watch = this.options.watch(name => {
        if (this.stopped || (name !== null && name !== 'config.json')) return;
        this.burst ??= Date.now();
        clearTimeout(this.timer);
        this.timer = setTimeout(() => { this.burst = undefined; void this.request(); },
          Math.max(0, Math.min(100, this.burst + 500 - Date.now()))).unref();
      });
      this.watch.on('error', failed);
      this.options.health('watching');
      this.retryMs = 1000;
    } catch { failed(); }
  }

  start(): Promise<void> {
    this.attach();
    this.poll = setInterval(() => { this.attach(); if (!this.running) void this.request(); }, 2000).unref();
    return this.request();
  }

  request(): Promise<void> {
    this.dirty = true;
    this.running ??= this.drain().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async drain(): Promise<void> {
    let retriedReplacement = false;
    while (this.dirty && !this.stopped) {
      this.dirty = false;
      try {
        const candidate = await this.options.read();
        if (this.stopped || this.dirty) continue;
        if (!candidate.current()) throw new Error('config.json changed during the read.');
        await this.options.receive(candidate);
      } catch (error) {
        if (this.stopped) return;
        const message = error instanceof Error ? error.message : '';
        if (message === 'config.json changed during the read.' && !retriedReplacement) {
          retriedReplacement = true;
          this.dirty = true;
          continue;
        }
        this.options.fail([permissionProblem, 'config.json changed during the read.', 'config.json is not valid UTF-8.'].includes(message)
          ? message : 'Could not read config.json.');
      }
    }
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.poll);
    clearTimeout(this.timer);
    this.watch?.close();
    this.options.health('stopped');
  }
}
