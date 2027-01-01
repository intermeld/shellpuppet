import { isDeepStrictEqual } from 'node:util';
import { type CompiledSignature, agentReadings } from '../core/reasoning.js';
import { dialogReadings } from '../core/dialogs.js';
import { compilePolicy, compilePolicyExpression } from '../core/policy.js';
import { DEFAULT_NUDGE_INTERVAL_MS, DEFAULT_NUDGES_PER_MINUTE, DEFAULT_VIEWER_LAUNCH_MODE,
  parseDaemonConfig, jsonErrorLocation, unknowableConfig } from './config.js';
import type { DaemonConfig, MessagingConfig } from './config.js';
import { DEFAULT_LAUNCHES_PER_MINUTE } from './launchProfiles.js';
import { ScheduleStore } from './schedules.js';
import type { ViewerLaunchMode } from './viewerLauncher.js';
import type { WatchHealth, ConfigRead } from './configWatcher.js';

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export interface ConfigCandidate {
  text?: string;
  config: DaemonConfig;
  framing: boolean;
  diagnostics: string[];
  reason?: string;
}

function advisory(problem: string): string | undefined {
  if (problem === 'messaging is enabled without allow rules: no participants may message each other') {
    return 'messaging.allow is empty. No participants may message each other.';
  }
  if (problem.startsWith('messaging member "')) return 'messaging.allow includes a launch profile name. Sessions join by role.';
  if (problem === 'launcher has no profiles list: no dashboard launch profiles are loaded (an empty list is fine)') {
    return 'launcher.profiles is absent. No dashboard launch profiles are loaded.';
  }
  return undefined;
}

function safeProblem(problem: string): string {
  // Only schema literals and parser-generated array indices can reach reload diagnostics.
  const policyField = /^policy (mode|allow|deny|maxSessions) must be /.exec(problem)?.[1];
  if (policyField) return 'policy.' + policyField + ' contains an invalid value.';
  const location = /^(messaging\.allow\[\d+\](?:\.(?:members|group|roles))?|launcher\.profiles\[\d+\]|agents\.signatures\[\d+\]|prompts\.dialogs\[\d+\]|launcher\.(?:launchesPerMinute|sessionLaunch|profiles)|agents\.passEnv|sessionEnv|envNames|idleMinutes|viewer(?:\.(?:launchMode|browserPath|profileDir))?|dashboard(?:\.fontSize)?|policy|audit(?:\.captureContent)?|daemon(?:\.(?:startWithOnlyIfEnvContains|startWith))?|launcher|messaging|schedules|prompts|agents|mcp)/.exec(problem)?.[1] ?? 'config.json';
  if (problem.startsWith('mcp.passEnv is not read')) return 'mcp.passEnv is unsupported. Use envNames or agents.passEnv.';
  if (location === 'launcher.launchesPerMinute') return 'launcher.launchesPerMinute must be an integer from 1 to 60.';
  if (location.startsWith('messaging.allow[') && problem.includes('ignoring members')) {
    return location + '.members contains an invalid participant name.';
  }
  if (problem.includes('does not compile')) return location + ' contains an invalid regular expression.';
  if (problem.includes('unknown key')) return location + ' contains an unsupported key.';
  return location + ' contains an invalid value.';
}

function* extraProblems(raw: Record<string, unknown>): Generator<string> {
  const mcp = raw['mcp'];
  if (mcp !== undefined) {
    if (!record(mcp)) yield 'mcp must be an object.';
    else {
      if (Object.keys(mcp).some(k => k !== 'untrustedFraming')) yield 'mcp contains an unsupported key.';
      if (mcp['untrustedFraming'] !== undefined && typeof mcp['untrustedFraming'] !== 'boolean') yield 'mcp.untrustedFraming must be a boolean.';
    }
  }
  if (record(raw['audit']) && Object.keys(raw['audit']).some(k => k !== 'captureContent')) yield 'audit contains an unsupported key.';
  const launcher = raw['launcher'];
  if (record(launcher) && Array.isArray(launcher['sessionLaunch']) &&
      new Set(launcher['sessionLaunch']).size !== launcher['sessionLaunch'].length) yield 'launcher.sessionLaunch contains a duplicate name.';
  // The effective config may already have discarded a malformed list or policy.
  const policy = raw['policy'];
  if (record(policy)) {
    for (const list of ['allow', 'deny'] as const) {
      const value = policy[list];
      const sources: readonly unknown[] = Array.isArray(value) ? value : [];
      for (const [index, source] of sources.entries()) {
        if (typeof source === 'string' && !compilePolicyExpression(source)) {
          yield `policy.${list}[${String(index)}] does not compile.`;
        }
      }
    }
  }
  const dialogs = record(raw['prompts']) ? raw['prompts']['dialogs'] : undefined;
  if (Array.isArray(dialogs) && dialogs.some(d => record(d) && Object.keys(d).some(k =>
    !['name', 'title', 'choices', 'within', 'below'].includes(k)))) yield 'prompts.dialogs contains an unsupported key.';
  const signatures = record(raw['agents']) ? raw['agents']['signatures'] : undefined;
  if (Array.isArray(signatures) && signatures.some(s => record(s) && s['measured'] !== undefined &&
    typeof s['measured'] !== 'string')) yield 'agents.signatures contains an invalid measured field.';
  // No configuration field takes a literal null. Some startup parsers use ?? for defaults.
  const values: unknown[] = [raw];
  while (values.length) {
    const value = values.pop();
    if (value === null) { yield 'config.json contains an invalid null value.'; break; }
    if (typeof value === 'object' && value !== null) for (const child of Object.values(value)) values.push(child);
  }
}

export function parseConfigCandidate(text?: string): ConfigCandidate {
  let raw: unknown;
  if (text !== undefined) {
    try { raw = JSON.parse(text) as unknown; }
    catch {
      const { line, column } = jsonErrorLocation(text);
      const reason = 'Invalid JSON at line ' + String(line) + ', column ' + String(column) + '.';
      return { ...unavailableConfig(reason), text };
    }
  }
  const parsed = parseDaemonConfig(raw);
  const mcp = record(raw) ? raw['mcp'] : undefined;
  const framing = !record(mcp) || mcp['untrustedFraming'] !== false;
  const diagnostics = [...(parsed.scheduleDiagnostics ?? [])];
  let reason = parsed.scheduleDiagnostics?.[0];
  for (const [index, problem] of parsed.problems.entries()) {
    if (problem.startsWith('schedules') && parsed.scheduleDiagnostics?.length) continue;
    const note = advisory(problem);
    const messages = parsed.diagnosticsByProblem?.get(index) ?? [note ?? safeProblem(problem)];
    for (const message of messages) diagnostics.push(message);
    if (!note) reason ??= messages[0];
  }
  if (record(raw)) {
    for (const problem of extraProblems(raw)) {
      diagnostics.push(problem);
      reason ??= problem;
    }
  }
  return { config: parsed.config, diagnostics, framing, text, reason };
}

export function unavailableConfig(reason: string): ConfigCandidate {
  const problem = reason + ' Refusing all commands.';
  return { config: unknowableConfig(reason, problem).config, diagnostics: [problem], reason, framing: true };
}

function fields(candidate: ConfigCandidate, defaultViewer: ViewerLaunchMode) {
  const c = candidate.config;
  return {
    'agents.passEnv': c.agentPassEnv ?? {}, 'agents.signatures': c.agentSignatures ?? [],
    'audit.captureContent': c.audit?.captureContent ?? false, 'daemon.startWith': c.daemon?.startWith,
    'daemon.startWithOnlyIfEnvContains': c.daemon?.startWithOnlyIfEnvContains,
    'dashboard.fontSize': c.dashboard?.fontSize, envNames: c.envNames ?? [], idleMinutes: c.idleMinutes ?? 30,
    'launcher.profiles': { profiles: c.launcher?.profiles ?? [], problems: c.launcher?.problems ?? [] },
    'launcher.sessionLaunch': c.launcher?.sessionLaunch ?? [],
    'mcp.untrustedFraming': candidate.framing, 'policy.mode': c.policy?.mode ?? 'allow-all',
    'policy.valid': c.policy?.configError === undefined,
    'policy.allow': c.policy?.allow ?? [], 'policy.deny': c.policy?.deny ?? [],
    'policy.maxSessions': c.policy?.maxSessions, 'prompts.dialogs': c.dialogs ?? [], sessionEnv: c.sessionEnv ?? 'clean',
    'viewer.browserPath': c.viewer?.browserPath, 'viewer.profileDir': c.viewer?.profileDir,
    'viewer.launchMode': c.viewer?.launchMode ?? defaultViewer,
    'launcher.launchesPerMinute': c.launcher?.launchesPerMinute ?? DEFAULT_LAUNCHES_PER_MINUTE,
    'supervision.reminderMinutes': c.supervision?.reminderMinutes ?? 15,
    schedules: c.schedules ?? [], messaging: {
      claimIdleMinutes: c.messaging?.claimIdleMinutes ?? 30,
      enabled: c.messaging?.enabled === true, allow: c.messaging?.allow ?? [],
      nudgeIntervalMs: c.messaging?.nudgeIntervalMs ?? DEFAULT_NUDGE_INTERVAL_MS,
      nudgeWhenBusy: c.messaging?.nudgeWhenBusy ?? 'queue',
      nudgesPerMinute: c.messaging?.nudgesPerMinute ?? DEFAULT_NUDGES_PER_MINUTE,
      announceUnreadAgain: c.messaging?.announceUnreadAgain !== false,
    } satisfies MessagingConfig,
  };
}

type Fields = ReturnType<typeof fields>;
const restart = new Set(['daemon.startWith', 'daemon.startWithOnlyIfEnvContains', 'mcp.untrustedFraming']);

function differences(a: Fields, b: Fields): (keyof Fields)[] {
  return (Object.keys(a) as (keyof Fields)[]).filter(key => !isDeepStrictEqual(a[key], b[key]));
}

export interface ConfigReloadStatus {
  revision: number;
  outcome: 'applied' | 'pending' | 'unchanged' | 'rejected' | 'degraded startup';
  lastAttempt: string;
  lastAccepted: string | null;
  watcher: WatchHealth;
  reason?: string;
  needsDaemonRestart: string[];
  needsMcpRestart?: string[];
}

/** Only the daemon owning the home constructs and publishes this snapshot. */
export class ConfigReload {
  private readonly boot: Fields;
  private desired: Fields;
  private previousText?: string;
  private hadFile: boolean;
  private readFailed = false;
  private acceptedText?: string;
  private hasAccepted: boolean;
  state: {
    config: DaemonConfig;
    agents: ReturnType<typeof agentReadings>;
    dialogs: ReturnType<typeof dialogReadings>;
    policy: ReturnType<typeof compilePolicy>;
    schedules: ScheduleStore;
    launchesPerMinute: number;
    messaging: MessagingConfig;
  };
  status: ConfigReloadStatus;

  constructor(candidate: ConfigCandidate, private readonly hooks: {
    audit(action: string, sections: string[]): void;
    log(message: string, reason?: string): void;
    ownsHome(): boolean;
    saveGrants?(names: readonly string[], read: ConfigRead, audit: () => void): Promise<boolean>;
    changed(sections: string[], fields: string[], previousAgents: readonly CompiledSignature[]): void;
  }, private readonly defaultViewer: ViewerLaunchMode = DEFAULT_VIEWER_LAUNCH_MODE) {
    this.desired = this.boot = fields(candidate, this.defaultViewer);
    this.previousText = candidate.text;
    this.acceptedText = candidate.text;
    this.hasAccepted = candidate.reason === undefined;
    this.hadFile = candidate.text !== undefined || candidate.reason !== undefined;
    const schedules = new ScheduleStore();
    schedules.replace(candidate.config.schedules);
    this.state = { agents: agentReadings(candidate.config.agentSignatures ?? []), dialogs: dialogReadings(candidate.config.dialogs ?? []),
      policy: compilePolicy(candidate.config.policy), config: candidate.config, schedules, launchesPerMinute: this.boot['launcher.launchesPerMinute'], messaging: this.boot.messaging };
    const now = new Date().toISOString();
    this.status = { revision: candidate.reason ? 0 : 1, outcome: candidate.reason ? 'degraded startup' : 'unchanged',
      reason: candidate.reason, lastAttempt: now, lastAccepted: candidate.reason ? null : now,
      watcher: 'stopped', needsDaemonRestart: [], needsMcpRestart: [] };
  }

  reject(reason: string): void {
    this.readFailed = true;
    if (this.status.reason !== reason) this.hooks.log('Config rejected', reason);
    this.status = { ...this.status, outcome: 'rejected', lastAttempt: new Date().toISOString(), reason };
  }

  async reconcile(read: ConfigRead): Promise<void> {
    if (!this.hooks.ownsHome()) return;
    if (read.text === undefined && this.hadFile) { this.reject('config.json missing, previous settings active.'); return; }
    if (read.text === this.previousText && !this.readFailed) return;
    if (this.hasAccepted && read.text === this.acceptedText) {
      // The file is as it was accepted, so a failed read or an invalid edit in
      // between changes nothing. Applying it again would drop settings an
      // embedded caller gave.
      if (!read.current()) return;
      const now = new Date().toISOString();
      this.previousText = read.text;
      this.readFailed = false;
      this.status = { ...this.status, outcome: 'unchanged', reason: undefined, lastAttempt: now, lastAccepted: now };
      return;
    }
    const candidate = parseConfigCandidate(read.text);
    if (candidate.reason) {
      this.reject(candidate.reason);
      this.previousText = read.text;
      this.readFailed = false;
      return;
    }
    const desired = fields(candidate, this.defaultViewer);
    const changed = differences(this.desired, desired);
    const pending = differences(this.boot, desired).filter(k => restart.has(k)).sort();
    const applied = changed.some(k => !restart.has(k));
    const sections = [...new Set(changed.map(k => k.split('.')[0]!))].sort();
    const state = { ...this.state, config: candidate.config,
      agents: changed.includes('agents.signatures') ? agentReadings(desired['agents.signatures'], this.state.agents) : this.state.agents,
      dialogs: changed.includes('prompts.dialogs') ? dialogReadings(desired['prompts.dialogs'], this.state.dialogs) : this.state.dialogs,
      policy: sections.includes('policy') ? compilePolicy(candidate.config.policy) : this.state.policy,
      messaging: desired.messaging,
      launchesPerMinute: desired['launcher.launchesPerMinute'],
      schedules: changed.includes('schedules') ? this.state.schedules.withSchedules(desired.schedules) : this.state.schedules };
    if (!this.hooks.ownsHome() || !read.current()) return;
    const savingGrants = changed.includes('launcher.sessionLaunch') && this.hooks.saveGrants !== undefined;
    if (sections.length) {
      const stale = new Error('Configuration changed during preparation.');
      const auditFailure = new Error('Could not append the required configuration audit record.');
      const audit = () => {
        if (!read.current() || !this.hooks.ownsHome()) throw stale;
        try { this.hooks.audit(savingGrants ? 'config-reload-attempt' : applied ? 'config-reload' : 'config-pending', sections); }
        catch { throw auditFailure; }
      };
      try {
        if (savingGrants) {
          if (!await this.hooks.saveGrants!(desired['launcher.sessionLaunch'], read, audit)) return;
        } else {
          audit();
        }
      } catch (error) {
        if (error !== stale) this.reject(error === auditFailure ? auditFailure.message : 'Could not save launcher claims.');
        return;
      }
    }
    const previousAgents = this.state.agents;
    this.state = state;
    this.desired = desired;
    const now = new Date().toISOString();
    this.status = { revision: Math.max(1, this.status.revision + Number(applied)),
      lastAttempt: now, lastAccepted: now, watcher: this.status.watcher, needsDaemonRestart: pending.filter(key => key.startsWith('daemon.')),
      needsMcpRestart: pending.filter(key => key.startsWith('mcp.')),
      outcome: applied ? 'applied' : sections.length ? 'pending' : 'unchanged' };
    this.hadFile ||= read.text !== undefined;
    this.previousText = read.text;
    this.acceptedText = read.text;
    this.hasAccepted = true;
    this.readFailed = false;
    if (sections.length) {
      if (savingGrants) {
        // The required attempt was recorded while the accepted claims were still in place.
        // Once the rename commits, an unavailable completion log cannot undo the grant.
        try { this.hooks.audit('config-reload', sections); }
        catch { this.hooks.log('Could not record completion of the audited grant change.'); }
      }
      try { this.hooks.changed(sections, changed, previousAgents); }
      catch { this.hooks.log('Could not notify every configuration subscriber.'); }
      this.hooks.log(applied ? 'Configuration applied' : 'Configuration needs a restart');
    }
  }
}
