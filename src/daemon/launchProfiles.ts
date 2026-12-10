/**
 * Dashboard launch profiles (`launcher.profiles`, design §4.3 and §5.1).
 *
 * A profile is the only way the dashboard may start a process: the page names
 * a profile and, when the profile allows it, a folder. Only an `any` profile
 * may receive a path. It never supplies a command, argument or environment
 * value. This module turns
 * the configuration's entries into the small, fixed set of starts the launch
 * route is allowed to perform, and leaves out any entry it cannot read whole.
 *
 * The rules are fail-closed in the same way as `config.ts`: an entry that
 * cannot be parsed is omitted and identified by index in the log. Its siblings
 * still load. A broken launcher section never installs a deny-all policy,
 * because profiles are an addition to policy rather than the policy itself.
 *
 * `parseLauncher` is pure. `copyDaemonEnv` is pure apart from reading the
 * environment it is handed, which keeps the values out of every caller that
 * only needs the names. `resolveLaunchCommand` reads the file system to find
 * the file a launch will start, and nothing else.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { envValue } from '../core/environment.js';
import { NAME_PATTERN } from '../core/mailbox.js';
import { hasAgentShellNoColor, SESSION_MARKERS } from '../agents/index.js';
import { isEnvName, RESERVED_FEATURE_CREDENTIALS, SESSION_IDENTITY_ENV_NAMES } from '../core/types.js';
import { parseEnvNames, type ReportEnvProblem } from './envNames.js';
import { compilePolicy } from '../core/policy.js';
import type { CompiledPolicy } from '../core/policy.js';

export { RESERVED_FEATURE_CREDENTIALS };
// Every "all" profile excludes every agent's parent-session markers, whatever
// agent it starts. Matched without regard to case on Windows only.
export const ALL_PROFILE_ENV_EXCLUSIONS: ReadonlySet<string> = new Set([
  ...SESSION_MARKERS,
  'NODE_OPTIONS', // Node.js runtime
  // Gemini CLI docs/reference/commands.md; moves when a Gemini module exists.
  'GEMINI_CLI',
]);

/** The name pattern a profile and each of its folders must match. */
export const PROFILE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

const MAILBOX_CHANNEL_ARGS = {
  development: ['--dangerously-load-development-channels', 'server:shellpuppet'],
  plugin: ['--channels', 'plugin:shellpuppet@intermeld'],
} as const;

/** Check the arguments forwarded to Claude Code, including any resume arguments. */
export function mailboxChannelProblem(
  channel: keyof typeof MAILBOX_CHANNEL_ARGS, args: readonly string[], channelIndex = 0, shell = process.platform === 'win32',
): string | undefined {
  const [flag, target] = MAILBOX_CHANNEL_ARGS[channel];
  if (args[channelIndex] !== flag || args[channelIndex + 1] !== target) {
    return `mailboxChannel requires ${flag} ${target} before Claude Code arguments and the -- terminator`;
  }
  for (const arg of args.slice(channelIndex + 2)) {
    if (arg === '--') break;
    if (shell && (!arg || /[^\p{L}\p{N}_./:=+,@-]/u.test(arg))) {
      return 'mailboxChannel requires single literal shell arguments before --. Use shell: false for spaces or shell syntax';
    }
    // -c (continue) can precede another short option, as in -cp (continue and print).
    if (/^-c*[phv]/.test(arg) || ['--print', '--help', '--version', '--init-only'].includes(arg)) {
      return `mailboxChannel requires an interactive launch and cannot be used with ${arg}`;
    }
  }
}

export const LAUNCH_OPEN_MODES = ['grid', 'focus', 'window'] as const;
export type LaunchOpen = (typeof LAUNCH_OPEN_MODES)[number];

export interface LaunchFolder {
  name: string;
  /** The configured path, resolved from the user's home when it is relative. */
  path: string;
}

export interface RootFolderChoice {
  rootIndex: number;
  name: string;
}

const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const WINDOWS_SYSTEM_FOLDER_NAMES = new Set([
  '$recycle.bin', 'system volume information', '$winreagent', 'recovery', 'config.msi',
]);

/** A single path segment, safe on Windows as well as POSIX. */
export function validRootFolderName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' &&
    !/[\\/:]/.test(name) && !Array.from(name).some((char) => char.charCodeAt(0) < 32) &&
    (name === '..' || !/[. ]$/.test(name)) && !DEVICE_NAME.test(name);
}

/** True only for a distinct child of the resolved root. */
export function isRootFolderContained(realRoot: string, realFolder: string): boolean {
  const relative = path.relative(realRoot, realFolder);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Offer at most 500 immediate directories per root in stable name order. */
export async function listRootFolders(roots: readonly string[]): Promise<RootFolderChoice[]> {
  const byRoot = await Promise.all(roots.map(async (root, rootIndex) => {
    try {
      const names = (await fs.promises.readdir(path.resolve(root), { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') &&
          !WINDOWS_SYSTEM_FOLDER_NAMES.has(entry.name.toLowerCase()) && validRootFolderName(entry.name))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
      return names.slice(0, 500).map((name) => ({ rootIndex, name }));
    } catch { return []; /* An unavailable root offers no folders. */ }
  }));
  return byRoot.flat();
}

/** Recheck a choice at launch and resolve both sides before containment. */
export async function resolveRootFolder(
  roots: readonly string[], rootIndex: unknown, name: unknown,
): Promise<{ cwd: string } | { error: string }> {
  if (!Number.isInteger(rootIndex) || typeof rootIndex !== 'number' || rootIndex < 0 || rootIndex >= roots.length || !validRootFolderName(name)) {
    return { error: 'Invalid root folder choice.' };
  }
  const root = roots[rootIndex];
  if (root === undefined || !(await listRootFolders([root])).some((entry) => entry.name === name)) {
    return { error: 'Folder is no longer offered by this root.' };
  }
  try {
    const realRoot = await fs.promises.realpath(path.resolve(root));
    const realFolder = await fs.promises.realpath(path.join(root, name));
    if (!isRootFolderContained(realRoot, realFolder) || !(await fs.promises.stat(realFolder)).isDirectory()) {
      return { error: 'Folder is outside its root or is not a directory.' };
    }
    return { cwd: realFolder };
  } catch { return { error: 'Folder is no longer available.' }; }
}

/** A free choice must name an existing local directory by an absolute path. */
export function resolveAnyFolder(value: unknown): { cwd: string } | { error: string } {
  if (typeof value !== 'string' || value === '' || value.startsWith('\\\\') || value.startsWith('//') ||
      (process.platform === 'win32' ? !/^[a-z]:[\\/]/i.test(value) : !path.isAbsolute(value))) {
    return { error: 'Choose an absolute path on a local drive.' };
  }
  try {
    const cwd = fs.realpathSync(value);
    if (cwd.startsWith('\\\\') || cwd.startsWith('//') ||
        (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(cwd))) {
      return { error: 'Choose a folder on a local drive.' };
    }
    if (!fs.statSync(cwd).isDirectory()) return { error: 'The chosen path is not a directory.' };
    return { cwd };
  } catch { return { error: 'The chosen folder does not exist.' }; }
}

export interface LaunchProfilePolicy {
  allow?: string[];
  deny?: string[];
}

export interface LaunchProfile {
  mailboxChannel?: 'development' | 'plugin';
  /** Position of the channel flags in the prepared args for a wrapper. */
  mailboxChannelIndex?: number;
  /** Original position in launcher.profiles, before invalid entries were omitted. */
  configIndex?: number;
  resume?: string[];
  name: string;
  role?: 'chair';
  command: string;
  args: string[];
  shell?: boolean;
  /** A fixed working directory, or absent when `askCwd` is true. */
  cwd?: string;
  /** True when the profile asks the page to choose a working directory. */
  askCwd: boolean;
  folders: LaunchFolder[];
  folderRoots: string[];
  anyFolder: boolean;
  agent?: string;
  /** Names or "all": the values are read from the daemon at launch. */
  envFromDaemon: string[] | 'all';
  readyText?: string;
  readyQuiet?: number;
  label?: string;
  purpose?: string;
  policy?: LaunchProfilePolicy;
  open: LaunchOpen;
}

export interface LauncherConfig {
  sessionLaunch?: string[];
  launchesPerMinute?: number;
  profiles: LaunchProfile[];
  /** Detailed problems for the authenticated dashboard profile list. */
  problems: string[];
}

export const DEFAULT_LAUNCHES_PER_MINUTE = 8;

export function parseLaunchesPerMinute(raw: unknown): { value: number; problem?: string } {
  if (!isRecord(raw) || raw['launchesPerMinute'] === undefined) {
    return { value: DEFAULT_LAUNCHES_PER_MINUTE };
  }
  const value = raw['launchesPerMinute'];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 60) {
    return {
      value: DEFAULT_LAUNCHES_PER_MINUTE,
      problem: 'launcher.launchesPerMinute must be an integer from 1 to 60: using 8',
    };
  }
  return { value };
}

const PROFILE_KEYS = new Set([
  'mailboxChannel',
  'mailboxChannelAfter',
  'name',
  'command',
  'args',
  'shell',
  'cwd',
  'folders',
  'folderRoots',
  'agent',
  'envFromDaemon',
  'readyText',
  'readyQuiet',
  'label',
  'purpose',
  'policy',
  'open',
  'role',
  'resume',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function entryLabel(index: number, raw: unknown): string {
  const name = isRecord(raw) ? raw['name'] : undefined;
  return isNonEmptyString(name)
    ? `launcher.profiles[${String(index)}] ("${name}")`
    : `launcher.profiles[${String(index)}]`;
}

/** A sentence naming the entry and why it did not load. */
function leftOut(index: number, raw: unknown, reason: string): string {
  if (/^policy\.(allow|deny)\[\d+\] does not compile$/.test(reason)) return `launcher.profiles[${String(index)}].${reason}`;
  return `${entryLabel(index, raw)} was left out: ${reason}`;
}

/**
 * The policy a profile's own `allow` and `deny` lists compile to. A deny rule
 * may refuse a line the global mode allowed; an `allow` list, when present,
 * must also match. There is no `mode` and no `maxSessions` here: a profile
 * cannot widen either.
 */
export function compileProfilePolicy(policy: LaunchProfilePolicy, profileIndex = 0): CompiledPolicy {
  return compilePolicy({
    mode: policy.allow !== undefined ? 'allowlist' : 'denylist',
    ...(policy.allow !== undefined ? { allow: policy.allow } : {}),
    ...(policy.deny !== undefined ? { deny: policy.deny } : {}),
  }, `launcher.profiles[${String(profileIndex)}].policy`);
}

/** Why a policy object is unusable, or null. */
function profilePolicyProblem(raw: unknown): string | null {
  if (!isRecord(raw)) return 'policy must be an object with allow and deny lists';
  for (const key of Object.keys(raw)) {
    if (key !== 'allow' && key !== 'deny') {
      return `policy has an unknown key "${key}"; a profile cannot set mode or maxSessions`;
    }
  }
  for (const listName of ['allow', 'deny'] as const) {
    const list = raw[listName];
    if (list === undefined) continue;
    if (!isStringArray(list)) return `policy.${listName} must be an array of regex strings`;
    for (const [index, source] of list.entries()) {
      try {
        new RegExp(source, 'i');
      } catch {
        return `policy.${listName}[${String(index)}] does not compile`;
      }
    }
  }
  return null;
}

function parseFolders(raw: unknown): { folders: LaunchFolder[] } | { problem: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { problem: 'cwd is "ask", so folders must be a non-empty array of { name, path }' };
  }
  const folders: LaunchFolder[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    if (!isRecord(entry)) {
      return { problem: `folders[${String(index)}] must be an object with name and path` };
    }
    for (const key of Object.keys(entry)) {
      if (key !== 'name' && key !== 'path') {
        return { problem: `folders[${String(index)}] has an unknown key "${key}"` };
      }
    }
    const name = entry['name'];
    const folderPath = entry['path'];
    if (typeof name !== 'string' || !PROFILE_NAME_PATTERN.test(name)) {
      return {
        problem: `folders[${String(index)}].name must match ${PROFILE_NAME_PATTERN.source}`,
      };
    }
    if (seen.has(name)) {
      return { problem: `folders[${String(index)}].name "${name}" is used twice` };
    }
    seen.add(name);
    if (!isNonEmptyString(folderPath)) {
      return { problem: `folders[${String(index)}].path must be a non-empty string` };
    }
    folders.push({ name, path: folderPath });
  }
  return { folders };
}

/** Parse one entry. Returns the profile, or the sentence naming why not. */
export function parseLaunchProfile(
  raw: unknown,
  knownAgents: ReadonlySet<string>,
  index = 0,
  reportEnvProblem?: ReportEnvProblem,
): { profile: LaunchProfile; problem?: string } | { problem: string } {
  if (!isRecord(raw)) return { problem: 'the entry must be an object' };

  for (const key of Object.keys(raw)) {
    if (PROFILE_KEYS.has(key)) continue;
    if (key === 'envNames' || key === 'passEnv') {
      return {
        problem:
          `"${key}" is not a profile key; the variables a caller may name at start are listed in ` +
          'config "envNames", and "agents.passEnv" lists the variables an agent\'s sessions receive',
      };
    }
    return { problem: `it has an unknown key "${key}"` };
  }

  const name = raw['name'];
  if (typeof name !== 'string' || !PROFILE_NAME_PATTERN.test(name)) {
    return { problem: `name must match ${PROFILE_NAME_PATTERN.source}` };
  }
  const resume = raw['resume'];
  if (resume !== undefined && (!isStringArray(resume) || !resume.includes('{id}') ||
    resume.some(arg => arg !== '{id}' && arg.includes('{id}')))) {
    return { problem: 'resume must be an array with {id} as a whole argument wherever it appears' };
  }
  const invalidRole = raw['role'] !== undefined && raw['role'] !== 'chair';

  const command = raw['command'];
  if (!isNonEmptyString(command)) {
    return { problem: 'command must be a non-empty string' };
  }

  const args = raw['args'];
  if (args !== undefined && !isStringArray(args)) {
    return { problem: 'args must be an array of strings' };
  }

  const shell = raw['shell'];
  if (shell !== undefined && typeof shell !== 'boolean') {
    return { problem: 'shell must be true or false' };
  }

  const cwd = raw['cwd'];
  let askCwd = false;
  if (cwd !== undefined) {
    if (!isNonEmptyString(cwd)) return { problem: 'cwd must be a non-empty path or "ask"' };
    askCwd = cwd === 'ask';
  }

  let folders: LaunchFolder[] = [];
  let folderRoots: string[] = [];
  if (askCwd) {
    if (raw['folders'] !== undefined && raw['folders'] !== 'any') {
      const parsed = parseFolders(raw['folders']);
      if ('problem' in parsed) return parsed;
      folders = parsed.folders;
    }
    if (raw['folderRoots'] !== undefined) {
      if (!isStringArray(raw['folderRoots']) || raw['folderRoots'].length === 0 || raw['folderRoots'].some((entry) => entry === '')) {
        return { problem: 'folderRoots must be a non-empty array of paths' };
      }
      folderRoots = raw['folderRoots'];
    }
    if (folders.length === 0 && folderRoots.length === 0 && raw['folders'] !== 'any') return { problem: 'cwd is "ask", so folders or folderRoots must be non-empty' };
  } else if (raw['folders'] !== undefined || raw['folderRoots'] !== undefined) {
    return { problem: 'folders and folderRoots are only allowed when cwd is "ask"' };
  }

  const agent = raw['agent'];
  const mailboxChannel = raw['mailboxChannel'];
  if (mailboxChannel !== undefined &&
      (agent !== 'claude' || (mailboxChannel !== 'development' && mailboxChannel !== 'plugin'))) {
    return { problem: 'mailboxChannel requires the claude agent and must be "development" or "plugin"' };
  }
  const launchArgs = [...(args ?? [])];
  const mailboxChannelAfter = raw['mailboxChannelAfter'];
  let channelIndex = 0;
  if (mailboxChannelAfter !== undefined) {
    if (!mailboxChannel) return { problem: 'mailboxChannelAfter requires mailboxChannel' };
    if (typeof mailboxChannelAfter !== 'string') return { problem: 'mailboxChannelAfter must be a string' };
    const match = launchArgs.indexOf(mailboxChannelAfter);
    if (match === -1 || match !== launchArgs.lastIndexOf(mailboxChannelAfter)) {
      return { problem: 'mailboxChannelAfter must match exactly one argument in args' };
    }
    channelIndex = match + 1;
  }
  if (mailboxChannel) {
    launchArgs.splice(channelIndex, 0, ...MAILBOX_CHANNEL_ARGS[mailboxChannel]);
    const resumeArgs = (resume ?? []).map(arg => arg === '{id}' ? 'id' : arg);
    const problem = mailboxChannelProblem(mailboxChannel, [...launchArgs, ...resumeArgs], channelIndex, shell);
    if (problem) return { problem };
  }
  if (agent !== undefined) {
    if (typeof agent !== 'string' || !knownAgents.has(agent)) {
      return { problem: 'agent must be a built-in or configured signature name' };
    }
  }

  let envFromDaemon: string[] | 'all' = [];
  const envNames = raw['envFromDaemon'];
  if (envNames !== undefined) {
    if (envNames === 'all') {
      envFromDaemon = 'all';
    } else {
      if (Array.isArray(envNames)) {
        envFromDaemon = parseEnvNames(envNames, `launcher.profiles[${String(index)}].envFromDaemon`, reportEnvProblem);
      }
      if (!isStringArray(envNames)) return { problem: 'envFromDaemon must be "all" or an array of variable names' };
    }
  }

  const readyText = raw['readyText'];
  if (readyText !== undefined && !isNonEmptyString(readyText)) {
    return { problem: 'readyText must be a non-empty literal substring' };
  }
  const readyQuiet = raw['readyQuiet'];
  if (
    readyQuiet !== undefined &&
    (typeof readyQuiet !== 'number' || !Number.isFinite(readyQuiet) || readyQuiet < 0)
  ) {
    return { problem: 'readyQuiet must be a non-negative number of milliseconds' };
  }
  if (readyText !== undefined && readyQuiet !== undefined) {
    return { problem: 'readyText and readyQuiet cannot both be set' };
  }

  for (const key of ['label', 'purpose'] as const) {
    const value = raw[key];
    if (value !== undefined && !isNonEmptyString(value)) {
      return { problem: `${key} must be a non-empty string` };
    }
  }

  let policy: LaunchProfilePolicy | undefined;
  if (raw['policy'] !== undefined) {
    const problem = profilePolicyProblem(raw['policy']);
    if (problem !== null) return { problem };
    const source = raw['policy'] as Record<string, unknown>;
    policy = {
      ...(source['allow'] !== undefined ? { allow: source['allow'] as string[] } : {}),
      ...(source['deny'] !== undefined ? { deny: source['deny'] as string[] } : {}),
    };
  }

  const open = raw['open'] ?? 'grid';
  if (typeof open !== 'string' || !LAUNCH_OPEN_MODES.includes(open as LaunchOpen)) {
    return { problem: `open must be one of ${LAUNCH_OPEN_MODES.join(' | ')}` };
  }

  return {
    ...(invalidRole ? { problem: 'role must be "chair": ignoring role' } : {}),
    profile: {
      name,
      ...(raw['role'] === 'chair' ? { role: 'chair' as const } : {}),
      command,
      args: launchArgs,
      ...(mailboxChannel === undefined ? {} : { mailboxChannel }),
      ...(channelIndex === 0 ? {} : { mailboxChannelIndex: channelIndex }),
      ...(resume === undefined ? {} : { resume }),
      ...(typeof shell === 'boolean' ? { shell } : {}),
      ...(askCwd ? { askCwd: true } : { askCwd: false }),
      ...(askCwd || cwd === undefined ? {} : { cwd }),
      folders,
      folderRoots,
      anyFolder: raw['folders'] === 'any',
      ...(typeof agent === 'string' ? { agent } : {}),
      envFromDaemon,
      ...(typeof readyText === 'string' ? { readyText } : {}),
      ...(typeof readyQuiet === 'number' ? { readyQuiet } : {}),
      ...(typeof raw['label'] === 'string' ? { label: raw['label'] } : {}),
      ...(typeof raw['purpose'] === 'string' ? { purpose: raw['purpose'] } : {}),
      ...(policy !== undefined ? { policy } : {}),
      open: open as LaunchOpen,
    },
  };
}

/**
 * Read `launcher`. Every entry that fails is named in `problems` and left
 * out; the rest load. A launcher section that is not an object has no
 * profiles and says so, but does not touch policy.
 */
export function parseLauncher(
  raw: unknown,
  knownAgents: ReadonlySet<string>,
  recordDiagnostic?: (problemIndex: number, diagnostic: string) => void,
): { launcher: LauncherConfig; problems: string[] } {
  const problems: string[] = [];
  const profiles: LaunchProfile[] = [];

  if (!isRecord(raw)) {
    problems.push(
      'launcher must be an object with profiles (an array): no dashboard launch profiles are loaded',
    );
    return { launcher: { profiles, problems }, problems };
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'profiles' && key !== 'sessionLaunch' && key !== 'launchesPerMinute') {
      problems.push(`launcher has an unknown key "${key}": ignored (typo?)`);
    }
  }
  const allowance = parseLaunchesPerMinute(raw);
  if (allowance.problem !== undefined) problems.push(allowance.problem);
  const entries = raw['profiles'];
  if (entries === undefined) {
    if (raw['sessionLaunch'] !== undefined) problems.push('launcher.sessionLaunch requires a profiles list. No launch permission granted.');
    else if (raw['launchesPerMinute'] === undefined) problems.push('launcher has no profiles list: no dashboard launch profiles are loaded (an empty list is fine)');
    return { launcher: { profiles, problems, launchesPerMinute: allowance.value }, problems };
  }
  if (!Array.isArray(entries)) {
    problems.push(
      'launcher.profiles must be an array: no dashboard launch profiles are loaded',
    );
    return { launcher: { profiles, problems, launchesPerMinute: allowance.value }, problems };
  }

  const names = new Set<string>();
  const reportEnvProblem: ReportEnvProblem = (problem, diagnostic) => {
    recordDiagnostic?.(problems.length, diagnostic);
    problems.push(problem);
  };
  for (const [index, entry] of entries.entries()) {
    const parsed = parseLaunchProfile(entry, knownAgents, index, reportEnvProblem);
    if (!('profile' in parsed)) {
      problems.push(leftOut(index, entry, parsed.problem));
      continue;
    }
    const profile = parsed.profile;
    if (parsed.problem !== undefined) {
      problems.push(`launcher.profiles[${String(index)}] ("${profile.name}"): ${parsed.problem}`);
    }
    if (names.has(profile.name)) {
      problems.push(
        leftOut(index, entry, `the name "${profile.name}" is already used by an earlier profile`),
      );
      continue;
    }
    names.add(profile.name);

    profiles.push({ ...profile, configIndex: index });
  }

  const grants = raw['sessionLaunch'];
  let sessionLaunch: string[] | undefined;
  if (grants !== undefined) {
    if (isStringArray(grants) && grants.every(name => NAME_PATTERN.test(name) && !/^s[0-9]+$/.test(name))) {
      sessionLaunch = [...new Set(grants)];
    } else problems.push('launcher.sessionLaunch must be an array of participant names. No launch permission granted.');
  }
  return { launcher: { profiles, problems, launchesPerMinute: allowance.value, ...(sessionLaunch === undefined ? {} : { sessionLaunch }) }, problems };
}

/**
 * The daemon values selected by a profile's `envFromDaemon`: listed names or
 * every valid name for "all". Unset names, reserved credentials, ShellPuppet's
 * session variables and the all-profile exclusions are skipped. An inherited
 * NO_COLOR from an agent tool shell is skipped for "all" only. Only owned string values are copied:
 * `constructor` and `toString` are inherited functions, not variables.
 * The caller gets values to set and the names copied; neither is logged here.
 */
export function copyDaemonEnv(
  names: readonly string[] | 'all',
  source: NodeJS.ProcessEnv,
  reserved: ReadonlySet<string> = RESERVED_FEATURE_CREDENTIALS,
  omitInheritedNoColor = hasAgentShellNoColor(source),
): { env: Record<string, string>; copied: string[] } {
  const env: Record<string, string> = {};
  const copied: string[] = [];
  for (const name of names === 'all' ? Object.keys(source) : names) {
    const upperName = name.toUpperCase();
    if (names === 'all'
      && (!isEnvName(name) || ALL_PROFILE_ENV_EXCLUSIONS.has(process.platform === 'win32' ? upperName : name)
        || (omitInheritedNoColor && (process.platform === 'win32' ? upperName : name) === 'NO_COLOR'))) continue;
    if (SESSION_IDENTITY_ENV_NAMES.has(upperName)
      || upperName.startsWith('SHELLPUPPET_')
      || name === '__proto__') continue;
    if (process.platform === 'win32'
      ? [...reserved].some((entry) => entry.toUpperCase() === upperName)
      : reserved.has(name)) continue;
    const value = envValue(source, name);
    if (typeof value !== 'string') continue;
    env[name] = value;
    copied.push(name);
  }
  return { env, copied };
}

/**
 * A profile's label or purpose with `{name}` and `{folder}` replaced. Only
 * those two are placeholders; any other braces stay as written. `folder` is
 * the selected folder's name, or empty when the profile uses a fixed
 * directory.
 */
export function expandProfileText(
  text: string,
  name: string,
  folder: string | undefined,
): string {
  return text.split('{name}').join(name).split('{folder}').join(folder ?? '');
}

/**
 * The same text for the profiles list, where `{folder}` depends on a click
 * that has not happened: `{name}` is filled in and `{folder}` is left for the
 * page to show.
 */
export function describeProfileText(text: string, name: string): string {
  return text.split('{name}').join(name);
}

/**
 * Resolve a profile's `command` to the absolute executable that will be
 * spawned, so that the file policy judged is the file that runs.
 *
 * A bare name is looked for on `PATH` only. The session's folder is never
 * searched, although `cmd.exe` — the Windows default shell — does search it:
 * a program planted in a configured folder would otherwise run in place of
 * the configured one while policy and the audit still saw the bare name. A
 * relative path that names a path (`bin\tool`, `.\tool`) is taken from the
 * profile's resolved folder, which is the directory the session starts in. A
 * quoted command (`"C:\Program Files\...\tool.exe"`) is resolved unquoted.
 *
 * On Windows the search follows `PATHEXT`, so an npm `.cmd` shim still
 * resolves. What is found is not required to be a program there: the shell
 * wrap can run a batch file, and `shell: false` refuses one later with its
 * own message. On POSIX the file must be executable.
 *
 * Returns the absolute path, or the sentence a refusal should carry.
 */
export function resolveLaunchCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { file: string } | { error: string } {
  const isWindows = platform === 'win32';
  const pathApi = isWindows ? path.win32 : path.posix;
  const quoted = command.length >= 2 && command.startsWith('"') && command.endsWith('"');
  const written = quoted ? command.slice(1, -1) : command;
  if (written === '') return { error: 'the command is empty' };

  const usable = (candidate: string): boolean => {
    try {
      if (!fs.statSync(candidate).isFile()) return false;
      if (!isWindows) fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  const extensions = isWindows
    ? (envValue(env, 'PATHEXT', platform) ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((entry) => entry !== '')
    : [];
  const candidatesFor = (base: string): string[] => {
    if (!isWindows) return [base];
    const alreadyExtended = extensions.some((entry) =>
      base.toLowerCase().endsWith(entry.toLowerCase()),
    );
    return alreadyExtended
      ? [base, ...extensions.map((entry) => base + entry)]
      : [...extensions.map((entry) => base + entry), base];
  };

  const explicitPath = /[\\/]/.test(written) || (isWindows && /^[a-z]:/i.test(written));
  if (explicitPath) {
    const rooted = pathApi.isAbsolute(written) ? written : pathApi.resolve(cwd, written);
    for (const candidate of candidatesFor(rooted)) {
      if (usable(candidate)) return { file: pathApi.resolve(candidate) };
    }
    return {
      error:
        `Not an executable file: ${written}${rooted === written ? '' : ` (${rooted})`}. ` +
        'Give an absolute path, or a name on PATH.',
    };
  }

  const searchPath = envValue(env, 'PATH', platform) ?? '';
  // A semicolon stays literal through a closing quote or the end of the path.
  const searchDirs = isWindows
    ? (searchPath.match(/(?:[^;"]|"[^"]*"?)+/g) ?? []).map(dir => dir.replaceAll('"', ''))
    : searchPath.split(':');
  for (const dir of searchDirs) {
    if (dir === '') continue;
    const base = isWindows ? pathApi.resolve(cwd, dir, written) : pathApi.join(dir, written);
    for (const candidate of candidatesFor(base)) {
      if (usable(candidate)) return { file: pathApi.resolve(candidate) };
    }
  }
  return {
    error:
      `Command not found on PATH: ${written}. The session's folder is not searched; ` +
      'give an absolute path, or put the program on PATH.',
  };
}
