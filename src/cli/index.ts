#!/usr/bin/env node
/**
 * ShellPuppet CLI: a thin, one-shot client over the daemon HTTP API
 * (design §2.4). Every invocation makes its request(s), prints and EXITS:
 * it never spawns anything it stays attached to. That one property is why the
 * CLI can never hang a calling shell (the inherited-stdio hang, §2.2).
 *
 * stdout carries results; warnings and errors go to stderr. Exit codes:
 * 0 success · 1 the operation failed · 2 the request itself was wrong, whether
 * this CLI caught it or the daemon refused it with a 400 · 3 wait did not
 * match, or find found nothing.
 */

import { writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { DaemonGoneError, daemonStartMode, discoverDaemon, ensureDaemon, request, waitForPendingDaemon, withDaemonStartLock } from '../client/http.js';
import type { DaemonConnection } from '../client/http.js';
import { preparedInput, unconfirmedVerification } from '../client/input.js';
import { changeParent, ParentAuditError, throwIfParentAuditFailed } from '../client/parentTransfer.js';
import type { ListedSchedule } from '../daemon/schedules.js';
import { assertNodeVersion, packageVersion } from '../daemon/meta.js';
import { NO_MATCHES } from '../core/find.js';
import { claimRecoveryCommand } from '../core/mailbox.js';
import { visibleMessageText } from '../core/messageText.js';
import { resultRefusal } from '../core/reasoning.js';
import { hasRestartEvidence, inspectDaemonState, readDaemonState, removeDaemonStateIf, shellpuppetHome } from '../daemon/paths.js';
import { withRemovalOwner } from '../daemon/homeOwner.js';
import { clearRestartHold, readRestartHold, writeRestartHold } from '../daemon/restartHold.js';
import { DAEMON_STOP_TIMEOUT_MS, observedProcessExit, readLinuxProcessIdentity } from '../daemon/liveness.js';
import { planPassedEnv } from '../mcp/config.js';
import type { ConfigReloadStatus } from '../daemon/configReload.js';
import { isEnvNamesProblem, readDaemonConfig } from '../daemon/config.js';
import { agentNameFor } from '../core/reasoning.js';
import { knownKeys } from '../core/keys.js';
import { listedReadiness, listedState, sessionEndLine, stallLine, startReadyLine, unchangedLabel, unchangedMinutes, waitingLabel, SESSION_IDENTITY_ENV_NAMES, SESSION_IDENTITY_ENV_RULE } from '../core/types.js';
import type { StallState, StartReadyResult } from '../core/types.js';
import { installDesktopShortcut, uninstallDesktopShortcut, userShortcutOptions } from './desktopShortcut.js';
import type { Logger, SessionSummary } from '../core/types.js';

const LAYOUT_USAGE = `shellpuppet dashboard layout [--operation ID | --saved] [--json]

Show the live dashboard windows, their sessions in order and the window for new sessions.
The live layout is always printed as JSON.

  --operation ID  Include the outcome of an open or close operation.
  --saved         Read the saved layout without starting the daemon.
                  Use this option separately from --operation.
  --json          With --saved, include private resume IDs, folders and agent identities.`;

const USAGE = `ShellPuppet: drive a real terminal session; humans watch and type via the viewer.

Usage:
  shellpuppet previous [--json]                       Read sessions saved before a daemon restart
  shellpuppet adopt <session>                         Adopt an unparented live session
  shellpuppet reassign <child> --parent <session>     Move your child to another live session
      Both accept --instance ID --expected-parent-revision N --request-id ID --json
      Supplying --request-id requires both --instance and --expected-parent-revision.
  shellpuppet schedule list [--json]                  List scheduled prompts and their last outcomes
  shellpuppet launch <profile> [--name NAME] [--folder NAME] [--root-index N] [--folder-path PATH] [--resume-id ID] [--parent SESSION] [--parent-instance ID]
  shellpuppet start [options] <command> [args...]   Launch a program in a new session
      --label <s> --purpose <s> --cols <n> --rows <n> --cwd <dir>
      --ready-text <s> --ready-quiet <ms> --no-shell --hold --agent <name>
      --wait-ready --ready-timeout <ms> --parent SESSION --parent-instance ID
      Pass --wait-ready when starting an agent CLI to delegate work to. It uses
      its known ready signals, or your --ready-text/--ready-quiet override.
      Returns for readiness, a question needing an answer, exit or timeout.
      --ready-timeout defaults to 30000 ms, capped at 300000. A longer wait
      needs a longer caller budget, including startup overhead. If the caller
      gives up, it may lose the answer; the session still exists in list.
      Readiness is tracked for up to five minutes from start. Unknown programs
      need an explicit condition. Without --wait-ready, start returns without waiting.
      --env-name <NAME> (repeatable) --no-viewer
      --no-viewer opens no dashboard or viewer window, for a short scripted session nobody
      needs to watch; viewer-url still gives a link to it.
      --cwd sets the folder the session starts in; it defaults to THIS shell's
      working directory, and a relative --cwd is taken from there.
      A session that runs as an agent CLI receives, from THIS shell's
      environment, the variables listed for that agent in agents.passEnv in
      config.json, with no flag. --env-name copies another variable, for a
      program that is not an agent CLI: only names listed in envNames in
      config.json pass, and any other name refuses the start. Values are
      never printed or logged.
      --agent names the agent CLI the session runs (claude, codex, muse, qoder...)
      when it is reached through a shell or a launcher script, so that
      --hide-reasoning and result can read its screen.
      --cols/--rows say where to START; the human's viewer reshapes the grid to
      its window unless --hold keeps it, which is for runs you compare against
      a known width.
      --purpose says what the session is FOR; it titles the viewer window.
      --no-shell starts the command without a shell; on Windows it must then
      be an .exe or .com, so start a script through the shell. A command with
      a path separator is resolved from the session's working directory, and
      a file name containing ':' is refused as an alternate data stream.
      On Windows, the default uses cmd.exe /d /s /c. Arguments are joined as
      shell text: quote spaces for cmd.exe, for example pass the one argument
      'mcp_servers.x.command="C:/Program Files/nodejs/node.exe"' from Git Bash.
      cmd.exe also expands %NAME% and interprets ^ & | < >. Use --no-shell
      with an .exe or .com when each argument must arrive literally.
      Options go BEFORE the command; everything after the command is passed
      to the daemon unchanged (so its own --flags survive).
  shellpuppet list [--waiting] [--hide-reasoning] [--unchanged-for MINUTES]
      List sessions. --waiting shows prompts and unsent text. --unchanged-for
      selects live sessions whose text has stayed unchanged for at least MINUTES.
  shellpuppet snap <id> [--last <n>] [--hide-reasoning] [--wider COLSxROWS] [--wider-timeout <ms>]
                                                    Print the rendered screen
      --wider temporarily enlarges the grid, waits 250 ms of quiet (at most
      1500 ms by default), reads, then restores its size and controller.
      --wider-timeout sets the redraw cap from 250 to 30000 ms.
      --hide-reasoning leaves out an agent CLI's reasoning, each block as one
      "[reasoning hidden: N lines]" line; a session whose agent has no
      signature is refused (exit 2), never printed unfiltered.
  shellpuppet result <id> [--hide-reasoning]        Print the agent's latest answer
      The answer that ends the latest turn, and its turn summary: never its
      reasoning. --hide-reasoning is accepted but changes nothing: result
      always leaves reasoning out. Exits 3, with the reason on stderr, while
      the agent is still working or when no answer is recognised.
  shellpuppet type <id> <text> [--enter|--no-enter] [--verify]
      Built-in agents submit by default on direct launch. Through a launcher,
      name the agent with --agent at start and type while its box has focus.
      A shell prompt or a configured programme name alone gets text only.
      If warned of waiting text, check the box before retyping.
      --no-enter types only. --enter requests Enter explicitly.
      In an agent's box, submission waits for the draft and a quiet screen,
      then checks again before Enter. If the draft is absent, Enter is withheld.
      --verify re-reads the screen.
  shellpuppet key <id> <name>                       Press a key
      ${knownKeys().join(', ').replace(/(.{1,68},) (?=.{10})/g, '$1\n      ')}
  shellpuppet wait <id> [--text <s>|--regex <r>|--quiet <ms>|--prompt|--stalled]
                        [--timeout <ms>] [--debounce <ms>] [--match-after-input true|false]
                        [--hide-reasoning]
                                                    Wait for a condition, print the screen
                        --prompt waits until the session asks a permission question
                        (the one you just answered does not count until it has been
                        seen to go; --match-after-input false accepts any prompt)
                        --stalled waits for a supported idle provider error, with
                        fixed reason and since metadata; combine with --prompt
                        --match-after-input true ignores text/regex matches at or
                        before the echo of what you last typed
                        --debounce waits for the condition to hold on every poll
                        for this many ms; a missed poll restarts it, while other
                        output such as a ticking timer does not; a match on the
                        final screen settles at once if the program exits
  shellpuppet wait [--prompt] [--stalled] [id ...] [--now] [--timeout <ms>] [--hide-reasoning]
                                                    Wait for any listed session's prompt or stall,
                                                    or every live session if no ids are given;
                                                    --now polls once without waiting
  shellpuppet find <id> <pattern> [--hide-reasoning]
                                                    Regex-search the screen, with line numbers
      Prints each matching line as <row>: <text>. Nothing matching prints
      "No matches." on stderr, never the pattern, and exits 3 (with --json
      too, after printing the empty result).
  shellpuppet screenshot <id> [--out <f>] [--hide-reasoning]
                             [--width <n>] [--height <n>] [--timeout <ms>]
                                                    Photograph the viewer as a browser draws it
      Defaults to shellpuppet-<id>.png at 1400x900, with 45 s for the whole
      capture (--timeout, 1000 to 120000, for a slow or a hurried machine).
      Needs a Chromium-family browser; it cannot type into the session or
      change its size.
  shellpuppet viewer-url <id> [--read-only]         Mint a fresh viewer link (single use)
      Links work once and expire after a few minutes; mint another whenever
      the human needs one. --read-only grants watching without typing, and the
      daemon enforces it rather than the page.
  shellpuppet dashboard                             Open the dashboard in its own window
  shellpuppet dashboard layout [--operation ID | --saved] [--json]
  shellpuppet dashboard open|close|add|remove|reorder|designate [WINDOW] [SESSION]
      Changes accept --instance ID --revision N and --operation-id ID. Add and reorder accept --before SESSION.
      One window for every session, in ShellPuppet's isolated browser profile.
      Prints whether a window opened, never the link.
  shellpuppet desktop [--install|--uninstall]       Start ShellPuppet and open its dashboard
      Reuses a connected dashboard. --install adds or updates a per-user shortcut;
      --uninstall removes that shortcut. Neither option starts the daemon.
  shellpuppet resize <id> <cols> <rows> [--hold]    Set screen geometry
      While a pane fits the grid to a person's window, use snap --wider,
      find or result to read it. Pass --hold to keep a fixed size.
  shellpuppet kill <id>                             Kill the session and its process tree
  shellpuppet daemon prepare-restart [--cancel]      Keep places for two hours from now, renew or cancel
  shellpuppet daemon status|start|stop|restart      Manage the shared daemon
      stop/restart: --reopen-dashboards records a request to reopen saved dashboards at the next start.
      start/restart: --direct starts without daemon.startWith.
      stop/restart: --force to kill live sessions. status and stop never
      start a daemon: one that has gone is reported as not running.
      stop: --hold [seconds] prevents auto-start for 120 s by default (1 to 600).
  shellpuppet mcp                                   Run the MCP stdio server (long-running)
  shellpuppet messages unread [--json]             Owner-only unread messages by age, without text
  shellpuppet msg send <to> <text|->                Send a message; - reads standard input
  shellpuppet msg inbox|outbox|directory|wait      Read messages and live names
  shellpuppet msg claim <name> [--replace]          Claim a name, or recover it after losing the code
  shellpuppet msg claim --replace --name=<name>    Recover a name beginning with a hyphen
  shellpuppet msg release|log                      Release an outside claim or inspect the log
  shellpuppet inbox                                Alias for msg inbox
  shellpuppet --version | --help

Any verb accepts --json for the raw API response.

Exit codes: 0 ok · 1 the operation failed · 2 the request itself was wrong,
whether this CLI caught it (an unknown verb, a missing id or a flag without
its value) or the daemon refused it with a 400 (an unparsable --regex, a grid
outside the bounds) · 3 the wait did not match, or find found nothing, so
scripts can branch on either; result exits 3 when there is no answer yet.
Waiting for text you just typed matches its own echo, so pass
--match-after-input true, wait for output-only text or use --quiet.`;

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
  /** Every value of each repeatable flag, in the order given. */
  lists: Map<string, string[]>;
}

/** Flags that take a value and may be given more than once. */
const REPEAT_FLAGS = new Set(['env-name']);

/** Flags that take a value; everything else `--x` is boolean. */
const VALUE_FLAGS = new Set([
  'label',
  'agent',
  // Omitting a value-taking flag here does not fail loudly: the flag silently
  // becomes boolean `true` and its VALUE becomes the first positional, i.e.
  // the command to run, so `--purpose "Fix the failing login test"` would
  // send that whole string to cmd.exe as a program name.
  'purpose',
  'cols',
  'rows',
  'cwd',
  'ready-text',
  'ready-quiet',
  'ready-timeout',
  'unchanged-for',
  'last',
  'wider',
  'wider-timeout',
  'text',
  'regex',
  'quiet',
  'timeout',
  'debounce',
  'match-after-input',
  'out',
  'width',
  'height',
  'from',
  'limit',
  'participant',
  'folder', 'folder-path', 'root-index', 'resume-id', 'name', 'parent', 'parent-instance',
  'instance', 'expected-parent-revision', 'request-id', 'mark-read',
  'revision', 'operation', 'operation-id', 'before', 'replace-previous', 'previous-instance', 'previous-session',
]);

/**
 * Stopping at the first positional argument keeps `start` from eating the target command's
 * own flags: `shellpuppet start [options] <command> [args...]`. Once the
 * command appears, everything after it (including `--version`, `--help`,
 * anything) belongs to the command verbatim: `start goose --version` hands
 * `--version` to Goose.
 */
function parseArgs(argv: string[], verb?: string): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  const lists = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (verb === 'msg' && positionals[0] === 'claim' && arg.startsWith('--name=')) {
      if (flags.has('name')) fail(2, 'Supply one claim name.');
      flags.set('name', arg.slice('--name='.length));
      continue;
    }
    if (arg === '--' && verb === 'msg' && positionals[0] === 'claim') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--') || (verb === 'start' && positionals.length > 0)) {
      positionals.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (REPEAT_FLAGS.has(name)) {
      const value = argv[++i];
      if (value === undefined) fail(2, `--${name} needs a value.`);
      lists.set(name, [...(lists.get(name) ?? []), value]);
    } else if (name === 'hold' && argv[0] === 'stop' && argv[i + 1] !== undefined && !argv[i + 1]?.startsWith('--')) {
      flags.set(name, argv[++i] ?? '');
    } else if (VALUE_FLAGS.has(name)) {
      const value = argv[++i];
      if (value === undefined) fail(2, `--${name} needs a value.`);
      flags.set(name, value);
    } else {
      flags.set(name, true);
    }
  }
  return { positionals, flags, lists };
}

function fail(code: number, message: string): never {
  console.error(message);
  process.exit(code);
}

function intFlag(parsed: ParsedArgs, name: string): number | undefined {
  const raw = parsed.flags.get(name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value)) fail(2, `--${name} must be an integer.`);
  return value;
}

const stderrLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: (message) => console.error(`warning: ${message}`),
  error: (message) => console.error(`error: ${message}`),
};

function surfaceWarnings(connection: DaemonConnection): void {
  for (const warning of connection.warnings) console.error(`warning: ${warning}`);
}

type Body = Record<string, unknown>;

async function call(
  connection: DaemonConnection,
  method: string,
  path: string,
  body?: unknown,
  options: { autoStart?: boolean; submitMode?: 'auto' | 'on' | 'off'; expectedInstanceId?: string } = {},
): Promise<Body> {
  const response = await request(connection, method, path, body, {
    logger: stderrLogger,
    actor: 'cli',
    ...options,
  });
  const payload = response.body as Body;
  if (response.status >= 400) {
    throwIfParentAuditFailed(method, path, response.status, payload);
    const message = typeof payload['error'] === 'string' ? payload['error'] : 'request failed';
    // A 400 is the daemon refusing THIS caller's own input: an unparsable
    // `--regex`, a grid outside the bounds, a `cwd` that is not one. That is
    // the same kind of mistake as a flag this CLI rejects itself, so it gets
    // the same exit code, and a script can tell "I asked wrongly" from "it
    // did not work" without reading the message. Everything else, meaning
    // 401, 403, 404, 409, 5xx and any transport failure, is the operation
    // failing and stays 1.
    const hint = typeof payload['hint'] === 'string' ? `\n${payload['hint']}` : '';
    fail(response.status === 400 ? 2 : 1, `error (${String(response.status)}): ${message}${hint}`);
  }
  return payload;
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function reportEndWithoutCode(result: Body): void {
  const line = sessionEndLine(result);
  if (line) console.error(line);
}

function printableMessages(payload: Body): Body {
  const sanitise = (entry: unknown): unknown => {
    if (typeof entry !== 'object' || entry === null) return entry;
    const message = entry as Body;
    return typeof message['text'] === 'string'
      ? { ...message, text: visibleMessageText(message['text']) } : entry;
  };
  return {
    ...payload,
    ...(Array.isArray(payload['messages'])
      ? { messages: payload['messages'].map(sanitise) } : {}),
    ...(Object.hasOwn(payload, 'message') ? { message: sanitise(payload['message']) } : {}),
  };
}

function scheduleResult(last: ListedSchedule['lastOutcome']): string {
  if (!last) return '-';
  let reason = last.reason;
  if (last.outcome === 'skipped') {
    if (reason === 'not-painted') reason += ' (the session has not displayed anything yet)';
    if (reason === 'input-box-not-found') reason += ' (the agent’s input box could not be recognised)';
  }
  return [last.outcome, last.route, reason, last.at].filter(Boolean).join(' ');
}

async function main(): Promise<void> {
  assertNodeVersion();
  const argv = process.argv.slice(2);
  const verb = argv[0];
  const parsed = parseArgs(argv.slice(1), verb);
  const wantJson = parsed.flags.get('json') === true;

  // `--help` and `-h` as the FIRST argument are answered here, with `help` and
  // `--version`, before any daemon contact: the unknown-verb branch runs
  // AFTER ensureDaemon(), and asking for help must not start a daemon.
  if (
    verb === undefined ||
    verb === 'help' ||
    verb === '--help' ||
    verb === '-h' ||
    parsed.flags.get('help') === true
  ) {
    const layout = verb === 'dashboard' && parsed.positionals[0] === 'layout';
    console.log(layout ? LAYOUT_USAGE : USAGE);
    process.exit(verb === undefined ? 2 : 0);
  }
  if (verb === '--version' || verb === 'version') {
    console.log(packageVersion());
    process.exit(0);
  }

  const unchangedFor = parsed.flags.get('unchanged-for');
  if (unchangedFor !== undefined && (verb !== 'list' || typeof unchangedFor !== 'string' ||
      unchangedMinutes(unchangedFor) === undefined)) {
    fail(2, 'list --unchanged-for needs a positive whole number of minutes.');
  }

  if (verb === 'mcp') {
    // The one long-running verb: importing the MCP entry starts a stdio MCP
    // server that owns the process until its client disconnects. Nothing may
    // touch stdout before the transport does.
    await import('../mcp/index.js');
    return;
  }

  if (verb === 'daemon') {
    await daemonVerb(parsed, wantJson);
    process.exit(0);
  }
  if (verb === 'dashboard' && parsed.positionals[0] === 'layout' && parsed.flags.has('saved')) {
    if (parsed.positionals.length !== 1 || parsed.flags.has('operation')) fail(2, '--saved reads the saved layout only.');
    const { ConfigPermissions } = await import('../daemon/configWatcher.js');
    const { readSavedDashboardLayout, publicSavedDashboardLayout } = await import('../daemon/dashboardLayout.js');
    const permissions = new ConfigPermissions(shellpuppetHome());
    try {
      await permissions.secureHome();
      const saved = readSavedDashboardLayout(permissions);
      for (const place of [...saved.windows.flatMap(window => window.entries), ...saved.parked]) {
        delete place.labelExplicit;
        delete place.labelGenerated;
      }
      printJson(wantJson ? saved : publicSavedDashboardLayout(saved));
    } finally { permissions.close(); }
    return;
  }
  if (verb === 'desktop' && (parsed.flags.has('install') || parsed.flags.has('uninstall'))) {
    if (parsed.flags.has('install') && parsed.flags.has('uninstall')) fail(2, 'Choose --install or --uninstall.');
    if (parsed.positionals.length > 0) fail(2, 'desktop takes no positional arguments.');
    const options = userShortcutOptions();
    console.log(parsed.flags.has('install') ? installDesktopShortcut(options) : uninstallDesktopShortcut(options));
    process.exit(0);
  }

  const connection = await ensureDaemon({ logger: stderrLogger });
  surfaceWarnings(connection);

  if (verb === 'messages') {
    if (parsed.positionals.length !== 1 || parsed.positionals[0] !== 'unread' || parsed.lists.size > 0 ||
      [...parsed.flags.keys()].some((key) => key !== 'json')) {
      fail(2, 'Usage: shellpuppet messages unread [--json]');
    }
    const payload = await call(connection, 'GET', '/messages/unread-age');
    if (wantJson) printJson(payload);
    else {
      const rows = payload['messages'] as Array<{ id: string; from: { name: string };
        to: { name: string }; state: string; ageMs: number }>;
      if (rows.length === 0) console.log('No unread messages.');
      else {
        console.log('Age (s)\tState\tID\tFrom\tTo');
        for (const row of rows) console.log([
          String(Math.floor(row.ageMs / 1000)), row.state, row.id, row.from.name, row.to.name,
        ].join('\t'));
      }
    }
    return;
  }

  if (verb === 'msg' || verb === 'inbox') {
    const sub = verb === 'inbox' ? 'inbox' : parsed.positionals[0];
    const params = new URLSearchParams();
    if (parsed.flags.has('limit')) params.set('limit', String(parsed.flags.get('limit')));
    if (parsed.flags.has('from')) params.set('from', String(parsed.flags.get('from')));
    if (parsed.flags.has('timeout')) params.set('timeoutMs', String(parsed.flags.get('timeout')));
    if (parsed.flags.has('mark-read')) params.set('markRead', String(parsed.flags.get('mark-read')));
    if (parsed.flags.has('participant')) params.set('participant', String(parsed.flags.get('participant')));
    let payload: Body;
    if (sub === 'send') {
      const to = parsed.positionals[1] ?? fail(2, 'msg send needs a recipient.');
      const input = parsed.positionals[2] ?? fail(2, 'msg send needs text or -.');
      payload = await call(connection, 'POST', '/messages', { to, text: input === '-' ? readFileSync(0, 'utf8') : input });
    } else if (sub === 'claim') {
      const named = parsed.flags.get('name');
      if (named !== undefined && parsed.positionals[1] !== undefined) fail(2, 'Supply one claim name.');
      const name = typeof named === 'string' ? named : parsed.positionals[1] ?? fail(2, 'msg claim needs a name.');
      const replace = parsed.flags.get('replace') === true;
      payload = await call(connection, 'POST', '/messages/claims', { name, ...(replace ? { replace } : {}) });
      if (!wantJson) {
        const claim = `${String(payload['claimId'])}:${String(payload['secret'])}`;
        console.log(`SHELLPUPPET_CLAIM=${claim}`);
        console.log(`PowerShell: $env:SHELLPUPPET_CLAIM='${claim}'`);
        console.log(`POSIX shell: export SHELLPUPPET_CLAIM='${claim}'`);
        console.log(`If you lose this code, run shellpuppet ${claimRecoveryCommand(name)} to obtain a new one.`);
        return;
      }
    } else if (sub === 'release') {
      const match = process.env['SHELLPUPPET_CLAIM']?.match(/^(claim_[a-f0-9]{32}):.+$/);
      if (match === undefined || match === null) fail(2, 'Set SHELLPUPPET_CLAIM before release.');
      payload = await call(connection, 'DELETE', `/messages/claims/${match[1]}`);
    } else if (['inbox', 'outbox', 'directory', 'wait', 'log'].includes(sub ?? '')) {
      payload = await call(connection, 'GET', `/messages/${sub}?${params.toString()}`);
    } else {
      fail(2, 'msg needs send, inbox, outbox, directory, wait, claim, release or log.');
    }
    printJson(['inbox', 'outbox', 'wait', 'log'].includes(sub ?? '') ? printableMessages(payload) : payload);
    return;
  }

  switch (verb) {
    case 'schedule': {
      if (parsed.positionals.length !== 1 || parsed.positionals[0] !== 'list' || parsed.lists.size ||
        [...parsed.flags.keys()].some(key => key !== 'json')) fail(2, 'Usage: shellpuppet schedule list [--json]');
      const payload = await call(connection, 'GET', '/schedules');
      if (wantJson) printJson(payload);
      else {
        const schedules = payload['schedules'] as ListedSchedule[];
        if (!schedules.length) console.log('No schedules configured.');
        else {
          console.log('Name\tSession\tCron (UTC)\tWhen busy\tEnabled\tNext run (UTC)\tLast outcome');
          for (const row of schedules) {
            console.log([row.name, row.session, row.cron, row.whenBusy, row.enabled, row.nextRunUtc ?? '-',
              scheduleResult(row.lastOutcome)].join('\t'));
          }
        }
      }
      return;
    }
    case 'previous':
      printJson(await call(connection, 'GET', '/launcher/previous'));
      return;
    case 'launch': {
      if (parsed.positionals.length !== 1 || parsed.lists.size || [...parsed.flags.keys()].some(key =>
        !['json', 'name', 'folder', 'folder-path', 'root-index', 'resume-id', 'parent', 'parent-instance', 'previous-session', 'previous-instance'].includes(key))) {
        fail(2, 'launch requires one profile and accepts only profile launch options.');
      }
      const payload = await call(connection, 'POST', '/launcher/launch', { profile: parsed.positionals[0],
        name: parsed.flags.get('name'), folder: parsed.flags.get('folder'), folderPath: parsed.flags.get('folder-path'),
        rootIndex: intFlag(parsed, 'root-index'), resumeId: parsed.flags.get('resume-id'), parent: parsed.flags.get('parent'),
        previousSessionId: parsed.flags.get('previous-session'), previousInstanceId: parsed.flags.get('previous-instance') },
        { expectedInstanceId: parsed.flags.has('parent-instance') ? String(parsed.flags.get('parent-instance')) : undefined });
      if (wantJson) printJson(payload);
      else console.log(`Started session ${String(payload['id'])} from profile ${String(payload['profile'])}.`);
      return;
    }
    case 'start': {
      const command = parsed.positionals[0];
      if (command === undefined) fail(2, 'start needs a command. See --help.');
      const body: Body = {
        command,
        args: parsed.positionals.slice(1),
        ...(parsed.flags.has('parent') ? { parent: parsed.flags.get('parent') } : {}),
        ...(parsed.flags.has('label') ? { label: String(parsed.flags.get('label')) } : {}),
        ...(parsed.flags.has('purpose') ? { purpose: String(parsed.flags.get('purpose')) } : {}),
        ...(parsed.flags.has('agent') ? { agent: String(parsed.flags.get('agent')) } : {}),
        ...(intFlag(parsed, 'cols') !== undefined ? { cols: intFlag(parsed, 'cols') } : {}),
        ...(intFlag(parsed, 'rows') !== undefined ? { rows: intFlag(parsed, 'rows') } : {}),
        // This shell's working directory, or --cwd taken from it: the daemon
        // runs elsewhere, so a folder is always sent, and always absolute.
        cwd: resolve(parsed.flags.has('cwd') ? String(parsed.flags.get('cwd')) : '.'),
        ...(parsed.flags.has('ready-text')
          ? { readyText: String(parsed.flags.get('ready-text')) }
          : {}),
        ...(parsed.flags.get('wait-ready') === true ? { waitReady: true } : {}),
        ...(intFlag(parsed, 'ready-timeout') !== undefined ? { readyTimeout: intFlag(parsed, 'ready-timeout') } : {}),
        ...(intFlag(parsed, 'ready-quiet') !== undefined
          ? { readyQuiet: intFlag(parsed, 'ready-quiet') }
          : {}),
        ...(parsed.flags.get('no-shell') === true ? { shell: false } : {}),
        ...(parsed.flags.get('hold') === true ? { hold: true } : {}),
        ...(parsed.flags.get('no-viewer') === true ? { openViewer: false } : {}),
      };
      // The same lists and the same rules as terminal_start. The CLI reads
      // config.json on every run, so a change to a list needs no restart here.
      const daemonConfig = readDaemonConfig(shellpuppetHome());
      const agent = agentNameFor(
        parsed.flags.has('agent') ? String(parsed.flags.get('agent')) : undefined,
        command,
        daemonConfig.config.agentSignatures ?? [],
      );
      const envNames = parsed.lists.get('env-name') ?? [];
      const reserved = envNames.filter((name) => SESSION_IDENTITY_ENV_NAMES.has(name.toUpperCase()));
      if (reserved.length > 0) fail(2, `Not started: ${SESSION_IDENTITY_ENV_RULE} ${reserved.join(', ')}.`);
      if (envNames.length > 0) {
        for (const problem of daemonConfig.problems.filter(isEnvNamesProblem)) console.error(`warning: ${problem}`);
      }
      const plan = planPassedEnv({
        agent,
        requested: envNames,
        agentLists: daemonConfig.config.agentPassEnv ?? {},
        adHoc: daemonConfig.config.envNames ?? [],
        environment: process.env,
        source: "this shell's environment",
      });
      if (plan.refusedForAgent.length > 0) {
        const names = plan.refusedForAgent;
        fail(
          2,
          `Not started: this session runs as ${String(agent)}, whose variables come from ` +
            `agents.passEnv.${String(agent)} in ~/.shellpuppet/config.json, and ` +
            `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} not on it. List ` +
            `${names.length === 1 ? 'it' : 'them'} there, or start without --env-name.`,
        );
      }
      if (plan.refused.length > 0) {
        const names = plan.refused;
        fail(
          2,
          `Not started: ${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} not listed in ` +
            `envNames in ~/.shellpuppet/config.json, the variables you allow to be passed into a ` +
            `session. Add ${names.length === 1 ? 'it' : 'them'} to that list, or start without ` +
            `${names.length === 1 ? 'it' : 'them'}.`,
        );
      }
      if (agent !== null) {
        for (const problem of daemonConfig.problems.filter((p) => p.startsWith('agents'))) {
          console.error(`warning: ${problem}`);
        }
      }
      if (Object.keys(plan.env).length > 0) body['env'] = plan.env;
      for (const note of plan.notes) console.error(note);
      const result = await call(connection, 'POST', '/sessions', body,
        { expectedInstanceId: parsed.flags.has('parent-instance') ? String(parsed.flags.get('parent-instance')) : undefined });
      if (wantJson) printJson(result);
      else {
        console.log(`${String(result['id'])}  ${String(result['label'])}`);
        const viewer = result['viewer'] as { opened?: boolean; mode?: string; reason?: string } | undefined;
        if (viewer?.mode === 'dashboard' && viewer.opened === true) {
          console.log('viewer: opened in the dashboard');
        } else if (viewer?.mode === 'dashboard' && viewer.reason === 'a dashboard is connected') {
          console.log('viewer: session is in the connected dashboard');
        } else if (viewer?.mode === 'dashboard' && viewer.reason === 'a dashboard window is opening') {
          console.log(`viewer: dashboard window launch is in progress (if it does not show the session, run shellpuppet viewer-url ${String(result['id'])} for a link)`);
        } else if (viewer?.opened === true) {
          const how = viewer.reason !== undefined ? `, ${viewer.reason}` : '';
          console.log(`viewer: window opened${how} (viewer-url ${String(result['id'])} mints a link)`);
        } else if (typeof result['viewerUrl'] === 'string') {
          const why = viewer?.reason !== undefined ? ` (${viewer.reason})` : '';
          console.log(`viewer: no window opened${why}; link: ${result['viewerUrl']}`);
        } else {
          console.log(`viewer: no window opened (--no-viewer); viewer-url ${String(result['id'])} mints a link`);
        }
        const readyWait = result['readyWait'] as StartReadyResult | undefined;
        if (readyWait !== undefined) {
          console.log(startReadyLine(readyWait, result['exitCode'] as number | null, result['readyReason'], result));
          if (readyWait.prompt !== undefined) console.log(JSON.stringify(readyWait.prompt, null, 2));
        } else if (result['ready'] !== true) {
          console.log('ready: false. First paint is not readiness; wait before typing.');
        }
      }
      break;
    }

    case 'adopt':
    case 'reassign': {
      const session = parsed.positionals[0];
      const parent = parsed.flags.get('parent');
      const allowed = ['instance', 'expected-parent-revision', 'request-id', 'json'];
      if (verb === 'reassign') allowed.push('parent');
      if (!session || parsed.positionals.length !== 1 || parsed.lists.size ||
          [...parsed.flags.keys()].some(key => !allowed.includes(key)) || (verb === 'reassign' && typeof parent !== 'string')) {
        fail(2, verb === 'adopt' ? 'Usage: shellpuppet adopt <session>' : 'Usage: shellpuppet reassign <child> --parent <session>');
      }
      try {
        const result = await changeParent(verb, { session, parent: parent as string | undefined,
          instanceId: parsed.flags.get('instance') as string | undefined, expectedParentRevision: intFlag(parsed, 'expected-parent-revision'),
          requestId: parsed.flags.get('request-id') as string | undefined },
        (method, path, body, expectedInstanceId) => call(connection, method, path, body, { expectedInstanceId }));
        if (wantJson) printJson(result);
        else console.log(session + '  parent:' + String(result.parent) + '  revision:' + String(result.beforeRevision) + ' -> ' + String(result.parentRevision) +
          '  instance:' + String(result.instanceId) + '  request:' + String(result.requestId));
      } catch (error) {
        if (!(error instanceof ParentAuditError)) throw error;
        const { requestId, instanceId, expectedParentRevision } = error.retry;
        const hint = `Retry the same command with --request-id ${requestId} --instance ${instanceId} --expected-parent-revision ${String(expectedParentRevision)}`;
        if (wantJson) printJson(error.result(hint));
        else console.error(`error (503): ${error.message}\n${hint}`);
        process.exitCode = 1;
        return;
      }
      break;
    }
    case 'list': {
      const query = new URLSearchParams();
      if (parsed.flags.get('hide-reasoning') === true) query.set('hideReasoning', '1');
      if (parsed.flags.get('waiting') === true) query.set('waitingOnly', '1');
      if (unchangedFor !== undefined) query.set('unchangedForMinutes', unchangedFor);
      const result = await call(connection, 'GET', `/sessions${query.size > 0 ? `?${query.toString()}` : ''}`);
      if (wantJson) {
        printJson(result);
        break;
      }
      if (typeof result['instanceId'] === 'string') console.log('Daemon instance ' + result['instanceId']);
      const sessions = result['sessions'] as SessionSummary[];
      if (sessions.length === 0) {
        console.log('no sessions');
        break;
      }
      for (const s of sessions) {
        if (parsed.flags.get('waiting') === true) {
          const waiting = s as unknown as { id: string; label: string; question?: string; options?: string[]; selectedOption?: number; waitingMs: number };
          const state = waitingLabel(waiting.waitingMs, s.unsentMs);
          console.log(`${waiting.id}  ${waiting.label}  ${state}${unchangedLabel(s.unchangedMs)}` + (waiting.question === undefined ? '' : `: ${waiting.question}`));
          for (const [index, option] of (waiting.options ?? []).entries()) console.log(`    ${index === waiting.selectedOption ? '* ' : '  '}${option}`);
          continue;
        }
        console.log(
          `${s.id}  ${listedState(s)}  ` +
            `${String(s.cols)}x${String(s.rows)}  watchers:${String(s.watchers)}  ` +
            `${listedReadiness(s)}  ${s.label}` +
            (s.agent !== null && s.agent !== undefined ? `  agent:${s.agent}` : '') +
            (s.parent !== undefined ? `  parent:${s.parent}` : s.parentStatus === 'unparented' && !s.exited ? '  UNPARENTED' : '') +
            (s.parentRevision !== undefined ? '  parentRevision:' + String(s.parentRevision) : '') + unchangedLabel(s.unchangedMs),
        );
        const waiting = (s as SessionSummary & {
          waitingOnPrompt?: { question: string; selectedOption?: number; waitingMs: number };
        }).waitingOnPrompt;
        if (waiting !== undefined) {
          console.log(
            `    WAITING ${String(Math.round(waiting.waitingMs / 1000))}s on a prompt` +
              (waiting.question === undefined ? '' : `: ${waiting.question}`),
          );
          if (waiting.selectedOption !== undefined) console.log(`    selectedOption: ${String(waiting.selectedOption)} (zero-based)`);
        }
      }
      break;
    }

    case 'snap': {
      const id = parsed.positionals[0] ?? fail(2, 'snap needs a session id.');
      const last = intFlag(parsed, 'last');
      const wider = parsed.flags.get('wider');
      if (wider !== undefined && (typeof wider !== 'string' || !/^\d+x\d+$/.test(wider))) fail(2, '--wider must be COLSxROWS.');
      const query = [
        ...(last !== undefined ? [`lastLines=${String(last)}`] : []),
        ...(parsed.flags.get('hide-reasoning') === true ? ['hideReasoning=1'] : []),
        ...(wider !== undefined ? [`wider=${String(wider)}`] : []),
        ...(intFlag(parsed, 'wider-timeout') !== undefined ? [`widerTimeout=${String(intFlag(parsed, 'wider-timeout'))}`] : []),
      ];
      const path = `/sessions/${id}/snapshot${query.length > 0 ? `?${query.join('&')}` : ''}`;
      const result = await call(connection, 'GET', path);
      if (result['restored'] === false) console.error('Grid changed during the wider read; the original grid was not restored.');
      if (wantJson) printJson(result);
      else if (last !== undefined) console.log((result['lastLines'] as string[]).join('\n'));
      else console.log(String(result['screen']));
      if (!wantJson) reportEndWithoutCode(result);
      break;
    }

    case 'result': {
      const id = parsed.positionals[0] ?? fail(2, 'result needs a session id.');
      const result = await call(connection, 'GET', `/sessions/${id}/result`);
      if (wantJson) printJson(result);
      else if (result['found'] === true) {
        const lines = [
          ...((result['answer'] as string[] | undefined) ?? []),
          ...((result['trailer'] as string[] | undefined) ?? []),
        ];
        for (const line of lines) console.log(line);
        // The prompt it answers, on stderr: stdout stays the answer alone.
        if (typeof result['prompt'] === 'string') console.error(`in answer to: ${result['prompt'].trim()}`);
      } else console.error(resultRefusal(String(result['reason'])));
      if (!wantJson) reportEndWithoutCode(result);
      if (result['found'] !== true) process.exit(3);
      break;
    }

    case 'type': {
      const id = parsed.positionals[0] ?? fail(2, 'type needs a session id.');
      const text = parsed.positionals[1] ?? fail(2, 'type needs text.');
      if (parsed.flags.get('enter') === true && parsed.flags.get('no-enter') === true) fail(2, 'Choose --enter or --no-enter.');
      const intent = parsed.flags.get('enter') === true ? true : parsed.flags.get('no-enter') === true ? false : undefined;
      const prepared = preparedInput(connection, text, intent, parsed.flags.get('verify') === true);
      const result = await call(connection, 'POST', `/sessions/${id}/input`, prepared.body, prepared.options);
      const unverified = unconfirmedVerification(result);
      if (!wantJson && typeof result['outcome'] === 'string') {
        const reason = typeof result['reason'] === 'string' ? ` (${result['reason']})` : '';
        console.log(`Submit outcome: ${result['outcome']}${reason}.`);
        if (typeof result['warning'] === 'string') console.log(`Warning: ${result['warning']}`);
      }
      if (wantJson) printJson(result);
      else if (unverified) {
        console.log(unverified);
        process.exit(1);
      } else if (result['submitted'] === false) {
        console.log(String(result['message']));
        process.exit(1);
      } else if (result['submitRetried'] === true) {
        console.log(`typed ${String(result['bytes'])} bytes. ${String(result['message'])}`);
      }
      else if (result['verified'] === false) {
        console.log(
          'typed, but the text did NOT appear on screen. The app may still be ' +
            'loading, a panel may have focus or, commonly with --enter, the app ' +
            'accepted it and cleared the input box. Run `shellpuppet snap <id>` FIRST: ' +
            'if the agent is working, it landed. Escape resets focus but is CANCEL in ' +
            'agent CLIs, so do not reach for it before you have looked.',
        );
        process.exit(1);
      } else {
        // Positive confirmation matters: with --verify the whole point is
        // knowing the keystrokes landed, so say so rather than printing the
        // same line as an unverified type.
        console.log(
          `typed ${String(result['bytes'])} bytes` +
            (result['verified'] === true ? ' (verified on screen).' : '.') +
            (typeof result['message'] === 'string' ? ` ${result['message']}` : ''),
        );
      }
      break;
    }

    case 'key': {
      const id = parsed.positionals[0] ?? fail(2, 'key needs a session id.');
      const key = parsed.positionals[1] ?? fail(2, `key needs a key name: ${knownKeys().join(', ')}`);
      const result = await call(connection, 'POST', `/sessions/${id}/key`, { key });
      if (wantJson) printJson(result);
      else if (result['outcome'] === 'not-sent') console.log(`Key not sent (${String(result['reason'])}).`);
      else {
        console.log(`sent ${String(result['key'])}`);
        if (typeof result['warning'] === 'string') console.log(result['warning']);
      }
      if (result['outcome'] === 'not-sent') process.exit(1);
      break;
    }

    case 'wait': {
      const multi = (parsed.flags.get('prompt') === true || parsed.flags.get('stalled') === true) && (parsed.positionals.length !== 1 || parsed.flags.get('now') === true);
      if (multi) {
        for (const name of ['text', 'regex', 'quiet', 'debounce', 'match-after-input']) {
          if (parsed.flags.has(name)) fail(2, 'A multi-session wait accepts --prompt and/or --stalled, --timeout, --now and --hide-reasoning only.');
        }
        const params = new URLSearchParams();
        if (parsed.flags.get('prompt') === true) params.set('prompt', 'true');
        if (parsed.flags.get('stalled') === true) params.set('stalled', 'true');
        for (const id of parsed.positionals) params.append('session', id);
        if (parsed.flags.get('now') === true) params.set('now', 'true');
        if (parsed.flags.has('timeout')) params.set('timeout', String(parsed.flags.get('timeout')));
        if (parsed.flags.get('hide-reasoning') === true) params.set('hideReasoning', '1');
        const result = await call(connection, 'GET', `/sessions/wait?${params.toString()}`);
        if (wantJson) printJson(result);
        else {
          for (const waiting of result['sessions'] as { id: string; label: string; stalled?: StallState; question?: string; options?: string[]; selectedOption?: number; waitingMs: number }[]) {
            if (waiting.stalled !== undefined) { console.log(`${waiting.id}  ${waiting.label}  ${stallLine(waiting.stalled)}`); continue; }
            console.log(`${waiting.id}  ${waiting.label}  WAITING ${String(Math.round(waiting.waitingMs / 1000))}s` + (waiting.question === undefined ? '' : `: ${waiting.question}`));
            for (const [index, option] of (waiting.options ?? []).entries()) console.log(`    ${index === waiting.selectedOption ? '* ' : '  '}${option}`);
          }
          console.error(`${result['matched'] === true ? 'matched' : 'NOT matched'} (${String(result['reason'])}, ${String(result['waitedMs'])} ms)`);
        }
        if (result['matched'] !== true && parsed.flags.get('now') !== true) process.exit(3);
        break;
      }
      const id = parsed.positionals[0] ?? fail(2, 'wait needs a session id.');
      const params = new URLSearchParams();
      for (const name of ['text', 'regex', 'quiet', 'timeout', 'debounce', 'prompt', 'stalled'] as const) {
        const value = parsed.flags.get(name);
        if (value !== undefined) params.set(name, String(value));
      }
      const afterInput = parsed.flags.get('match-after-input');
      if (afterInput !== undefined) params.set('matchAfterInput', String(afterInput));
      if (parsed.flags.get('hide-reasoning') === true) params.set('hideReasoning', '1');
      const result = await call(connection, 'GET', `/sessions/${id}/wait?${params.toString()}`);
      if (wantJson) printJson(result);
      else {
        console.error(
          `${result['matched'] === true ? 'matched' : 'NOT matched'} ` +
            `(${String(result['reason'])}, ${String(result['waitedMs'])} ms)`,
        );
        // The waiter's own explanation of a non-match ("has not painted
        // anything yet"), when it has one. It goes to stderr, with the outcome
        // line.
        reportEndWithoutCode(result);
        if (typeof result['detail'] === 'string') console.error(result['detail']);
        if (result['stalled'] !== undefined) console.error(stallLine(result['stalled'] as StallState));
        const detected = result['prompt'] as { question: string; options: string[]; selectedOption?: number } | undefined;
        if (detected !== undefined) {
          // stderr, like the outcome line: stdout stays the screen alone, so
          // piping `wait` into a file or a diff keeps working unchanged.
          console.error(`prompt: ${detected.question}`);
          // No re-numbering: the options are captured verbatim and already
          // carry the numbers the TUI drew, so counting again gives
          // "1. 1. Allow once", and the number the human must press is the
          // program's, not ours.
          for (const option of detected.options) console.error(`  ${option}`);
          if (detected.selectedOption !== undefined) console.error(`selectedOption: ${String(detected.selectedOption)} (zero-based)`);
        }
        console.log(String(result['screen']));
      }
      if (result['matched'] !== true) process.exit(3);
      break;
    }

    case 'find': {
      const id = parsed.positionals[0] ?? fail(2, 'find needs a session id.');
      const pattern = parsed.positionals[1] ?? fail(2, 'find needs a pattern.');
      const result = await call(
        connection,
        'GET',
        `/sessions/${id}/find?pattern=${encodeURIComponent(pattern)}` +
          (parsed.flags.get('hide-reasoning') === true ? '&hideReasoning=1' : ''),
      );
      const matches = result['matches'] as { line: number; text: string }[];
      if (wantJson) printJson(result);
      else {
        // stdout holds matching lines and nothing else, so a script reads the
        // verdict from the exit code and never from the wording.
        for (const m of matches) console.log(`${String(m.line)}: ${m.text}`);
        if (matches.length === 0) console.error(NO_MATCHES);
        if (result['truncated'] === true) console.error('warning: matches truncated at 100');
      }
      if (matches.length === 0) process.exit(3);
      break;
    }

    case 'screenshot': {
      const id = parsed.positionals[0] ?? fail(2, 'screenshot needs a session id.');
      const out = parsed.flags.has('out')
        ? String(parsed.flags.get('out'))
        : `shellpuppet-${id}.png`;
      const result = await call(connection, 'POST', `/sessions/${id}/screenshot`, {
        ...(intFlag(parsed, 'width') !== undefined ? { width: intFlag(parsed, 'width') } : {}),
        ...(intFlag(parsed, 'height') !== undefined ? { height: intFlag(parsed, 'height') } : {}),
        ...(intFlag(parsed, 'timeout') !== undefined
          ? { timeoutMs: intFlag(parsed, 'timeout') }
          : {}),
        ...(parsed.flags.get('hide-reasoning') === true ? { hideReasoning: true } : {}),
      });
      const png = Buffer.from(String(result['png']), 'base64');
      await writeFile(out, png);
      if (wantJson) printJson({ ...result, png: `<${String(png.length)} bytes>`, path: resolve(out) });
      else {
        console.log(resolve(out));
        console.log(
          `${String(result['width'])}x${String(result['height'])} px, ` +
            `grid ${String(result['cols'])}x${String(result['rows'])}, ` +
            `${String(png.length)} bytes`,
        );
      }
      break;
    }

    case 'dashboard': {
      const [op, window, session, ...extra] = parsed.positionals;
      if (op === undefined) {
        const result = await call(connection, 'POST', '/dashboard/open', {});
        if (wantJson) printJson(result);
        else console.log('dashboard: window opened');
        break;
      }
      if (op === 'layout') {
        if (window !== undefined) fail(2, 'dashboard layout takes no positional arguments.');
        const operation = parsed.flags.get('operation');
        printJson(await call(connection, 'GET', `/dashboard/layout${operation === undefined ? '' : `?operation=${encodeURIComponent(String(operation))}`}`));
        break;
      }
      if (!['open', 'close', 'add', 'remove', 'reorder', 'designate'].includes(op) || extra.length ||
          (op === 'open' ? window !== undefined : window === undefined) ||
          (['add', 'remove', 'reorder'].includes(op) ? session === undefined : session !== undefined)) {
        fail(2, 'Use dashboard open, close WINDOW, add WINDOW SESSION, remove WINDOW SESSION, reorder WINDOW SESSION or designate WINDOW.');
      }
      const layout = await call(connection, 'GET', '/dashboard/layout');
      const change = { op, window, session, before: parsed.flags.get('before'), fromWindow: parsed.flags.get('from'),
        replacePreviousSessionId: parsed.flags.get('replace-previous'), previousInstanceId: parsed.flags.get('previous-instance'),
        daemonInstanceId: parsed.flags.get('instance') ?? layout['daemonInstanceId'],
        expectedRevision: intFlag(parsed, 'revision') ?? layout['revision'], operationId: parsed.flags.get('operation-id') ?? randomUUID() };
      const result = await call(connection, 'POST', '/dashboard/layout', change, { autoStart: false });
      printJson(result);
      break;
    }
    case 'desktop': {
      if (parsed.positionals.length > 0) fail(2, 'desktop takes no positional arguments.');
      const result = await call(connection, 'POST', '/desktop/open', {});
      if (wantJson) printJson(result);
      else console.log(result['alreadyOpen'] === true
        ? 'ShellPuppet is already open. If you cannot see it, run shellpuppet dashboard.'
        : 'ShellPuppet desktop: window opened');
      break;
    }

    case 'viewer-url': {
      const id = parsed.positionals[0] ?? fail(2, 'viewer-url needs a session id.');
      const readOnly = parsed.flags.get('read-only') === true;
      const result = await call(connection, 'POST', `/sessions/${id}/viewer`, { readOnly });
      if (wantJson) printJson(result);
      else {
        const minutes = Math.round(Number(result['expiresInMs']) / 60_000);
        console.log(String(result['viewerUrl']));
        console.log(
          `${result['readOnly'] === true ? 'watch-only' : 'watch and type'}, single use, ` +
            `expires in about ${String(minutes)} min`,
        );
      }
      break;
    }

    case 'resize': {
      const id = parsed.positionals[0] ?? fail(2, 'resize needs a session id.');
      const cols = Number(parsed.positionals[1]);
      const rows = Number(parsed.positionals[2]);
      if (!Number.isInteger(cols) || !Number.isInteger(rows)) {
        fail(2, 'resize needs integer cols and rows.');
      }
      const hold = parsed.flags.get('hold') === true;
      const result = await call(connection, 'POST', `/sessions/${id}/resize`, {
        cols,
        rows,
        hold,
      });
      if (wantJson) printJson(result);
      else {
        console.log(
          `resized to ${String(result['cols'])}x${String(result['rows'])}` +
            (result['geometryHeld'] === true ? ' (held against the viewer)' : ''),
        );
      }
      break;
    }

    case 'kill': {
      const id = parsed.positionals[0] ?? fail(2, 'kill needs a session id.');
      const result = await call(connection, 'DELETE', `/sessions/${id}`);
      if (wantJson) printJson(result);
      else console.log(`killed ${String(result['killed'])} (whole process tree)`);
      break;
    }

    default:
      fail(2, `Unknown verb: ${verb}. See --help.`);
  }
  process.exit(0);
}

type StopInfo = { version: 1; role: 'standalone' | 'embedded'; pid: number; instanceId: string };

/** An exited daemon may have left its discovery record behind. */
async function clearExitedDaemon(connection: DaemonConnection): Promise<void> {
  const home = shellpuppetHome();
  await withRemovalOwner(home, ownedHome => {
    const file = inspectDaemonState(ownedHome);
    if (file.kind === 'unreadable') throw new Error('Could not read daemon.json to verify stop completion.');
    if (file.kind !== 'record') return;
    const state = file.state;
    if (state.pid !== connection.pid || state.port !== connection.port || state.token !== connection.token ||
        (state.instanceId !== undefined && state.instanceId !== connection.instanceId)) {
      throw new Error('The daemon changed before stop completed. Check daemon status.');
    }
    // Discovery can be the only remaining evidence for a restart snapshot.
    if (!hasRestartEvidence(state)) removeDaemonStateIf(ownedHome, state);
  });
}

class DaemonHandleMissingError extends Error {}
class DaemonWatcherNotReadyError extends Error {}

/** Hold a Windows kernel process handle before asking that process to stop. */
async function openDaemonExitWatcher(pid: number, deadline: number): Promise<{ exited: Promise<boolean>; close: () => void }> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid daemon PID for exit observation.');
  const testDelay = process.env['SHELLPUPPET_TEST_WATCHER_DELAY_MS'];
  const delayMs = testDelay !== undefined && /^\d{1,5}$/.test(testDelay) ? Math.min(Number(testDelay), 60_000) : 0;
  const script = `$ErrorActionPreference='Stop'; ` +
    (delayMs > 0 ? `Start-Sleep -Milliseconds ${String(delayMs)}; ` : '') +
    `try { ` +
    `try { $target=[System.Diagnostics.Process]::GetProcessById(${String(pid)}); ` +
    `$null=$target.Handle } catch [System.ArgumentException] { ` +
    `[Console]::WriteLine('MISSING'); [Console]::Out.Flush(); exit 1 ` +
    `} catch [System.InvalidOperationException] { ` +
    `[Console]::WriteLine('MISSING'); [Console]::Out.Flush(); exit 1 }; ` +
    `[Console]::WriteLine('READY'); [Console]::Out.Flush(); ` +
    `$target.WaitForExit(); [Console]::WriteLine('EXIT'); [Console]::Out.Flush() ` +
    `} catch { [Console]::WriteLine('ERROR'); [Console]::Out.Flush(); exit 1 ` +
    `} finally { if ($target) { $target.Dispose() } }`;
  const child: ChildProcess = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
  let ready = false;
  let completed = false;
  let acceptReady!: () => void;
  let rejectReady!: (error: Error) => void;
  let finishExit!: (exited: boolean) => void;
  const readyPromise = new Promise<void>((resolve, reject) => { acceptReady = resolve; rejectReady = reject; });
  const exited = new Promise<boolean>((resolve) => { finishExit = resolve; });
  const lines = createInterface({ input: child.stdout! });
  lines.on('line', (line) => {
    if (line === 'READY') { ready = true; acceptReady(); }
    if (line === 'EXIT') { completed = true; finishExit(true); }
    if (line === 'MISSING') { rejectReady(new DaemonHandleMissingError('The daemon process ended before its handle could be opened.')); finishExit(false); }
    if (line === 'ERROR') { rejectReady(new Error('Could not hold a daemon process handle.')); finishExit(false); }
  });
  child.once('error', (error) => { rejectReady(error); finishExit(false); });
  child.once('close', () => {
    if (!ready) rejectReady(new Error('Daemon process watcher ended before it held a handle.'));
    if (!completed) finishExit(false);
    lines.close();
  });
  const close = (): void => {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  let readyTimer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([readyPromise, new Promise<never>((_resolve, reject) => {
      readyTimer = setTimeout(() => reject(new DaemonWatcherNotReadyError('Timed out opening the daemon process handle.')),
        Math.max(0, deadline - Date.now()));
    })]);
  } catch (error) {
    close();
    throw error;
  } finally { if (readyTimer !== undefined) clearTimeout(readyTimer); }
  return { exited, close };
}

async function waitForStandaloneExit(connection: DaemonConnection,
  watcher: { exited: Promise<boolean>; close: () => void } | null, originalTick: string | null,
  deadline: number): Promise<boolean> {
  if (process.platform === 'win32') {
    if (watcher === null) return false;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([watcher.exited, new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
      })]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }
  while (Date.now() < deadline) {
    if (observedProcessExit(connection.pid, originalTick)) return true;
    await new Promise((resolve) => setTimeout(resolve, Math.min(150, Math.max(1, deadline - Date.now()))));
  }
  return observedProcessExit(connection.pid, originalTick);
}

async function daemonVerb(parsed: ParsedArgs, wantJson: boolean): Promise<void> {
  const sub = parsed.positionals[0];
  const force = parsed.flags.get('force') === true;
  const direct = parsed.flags.get('direct') === true;
  const reopenDashboards = parsed.flags.get('reopen-dashboards') === true;
  if (reopenDashboards && sub !== 'restart' && sub !== 'stop') fail(2, '--reopen-dashboards applies only to daemon stop or restart.');
  if (direct && sub !== 'start' && sub !== 'restart') fail(2, '--direct applies only to daemon start or restart.');
  const holdFlag = parsed.flags.get('hold');
  if (holdFlag !== undefined && sub !== 'stop') fail(2, '--hold applies only to daemon stop.');
  const holdSeconds = holdFlag === undefined ? undefined : holdFlag === true ? 120 : Number(holdFlag);
  if (holdSeconds !== undefined && (!Number.isInteger(holdSeconds) || holdSeconds < 1 || holdSeconds > 600)) {
    fail(2, '--hold needs a whole number of seconds from 1 to 600.');
  }

  // Every request here passes `autoStart: false`: asking about or stopping a
  // daemon must never start one, so a daemon that goes between being found
  // and being asked is reported as not running.
  const daemonOnly = { autoStart: false };

  const shutdownWarnings: string[] = [];
  const warningFields = () => shutdownWarnings.length ? { warnings: shutdownWarnings } : {};

  /** Stop the daemon, or say false when it had already gone. */
  const stopWithObserver = async (connection: DaemonConnection, observer: AbortController): Promise<boolean> => {
    let stopInfo: StopInfo | null = null;
    const windowsDeadline = sub === 'stop' && process.platform === 'win32' ? Date.now() + DAEMON_STOP_TIMEOUT_MS : undefined;
    if (sub === 'stop') {
      let preflight;
      try {
        preflight = await request(connection, 'GET', '/daemon/stop-info', undefined, {
          logger: stderrLogger, actor: 'cli', ...daemonOnly,
          ...(windowsDeadline === undefined ? {} : { observeStopUntil: windowsDeadline, signal: observer.signal }),
        });
      } catch (error) {
        if (error instanceof DaemonGoneError) {
          if (observedProcessExit(connection.pid, null)) await clearExitedDaemon(connection);
          return false;
        }
        throw error;
      }
      if (preflight.status === 200) {
        const completion = typeof preflight.body === 'object' && preflight.body !== null
          ? (preflight.body as Body)['completion'] : undefined;
        if (completion !== undefined && completion !== null) {
          if (typeof completion !== 'object' || completion === null ||
            (completion as Body)['version'] !== 1 ||
            ((completion as Body)['role'] !== 'standalone' && (completion as Body)['role'] !== 'embedded') ||
            !Number.isSafeInteger((completion as Body)['pid']) ||
            typeof (completion as Body)['instanceId'] !== 'string') {
            throw new Error('The daemon returned invalid stop capability information.');
          }
          stopInfo = completion as StopInfo;
          if (stopInfo.pid !== connection.pid || stopInfo.instanceId !== connection.instanceId) {
            throw new Error('The daemon changed before shutdown; its exit cannot be verified.');
          }
        }
      } else if (preflight.status !== 404) {
        throw new Error(`Could not read daemon stop information (HTTP ${String(preflight.status)}).`);
      }
    }
    const standalone = stopInfo?.role === 'standalone';
    const stopDeadline = windowsDeadline ?? Date.now() + DAEMON_STOP_TIMEOUT_MS;
    const originalTick = standalone ? readLinuxProcessIdentity(connection.pid)?.startTick ?? null : null;
    let watcher: Awaited<ReturnType<typeof openDaemonExitWatcher>> | null = null;
    if (standalone && process.platform === 'win32') {
      try {
        watcher = await openDaemonExitWatcher(connection.pid, stopDeadline);
      } catch (error) {
        if (!(error instanceof DaemonHandleMissingError || error instanceof DaemonWatcherNotReadyError)) throw error;
        // A timed-out watcher alone proves nothing about the target process.
        if (error instanceof DaemonWatcherNotReadyError && !observedProcessExit(connection.pid, null)) {
          throw new Error('The daemon changed or is still running; its process handle could not be established. Try again.',
            { cause: error });
        }
        // Probe the original endpoint with its token before retiring its record.
        try {
          await request(connection, 'GET', '/daemon/stop-info', undefined, {
            logger: stderrLogger, actor: 'cli', ...daemonOnly,
          });
        } catch (probeError) {
          if (probeError instanceof DaemonGoneError) {
            await clearExitedDaemon(connection);
            return false;
          }
          throw probeError;
        }
        throw new Error('The preflight daemon still answers; its process handle could not be established. Try again.',
          { cause: error });
      }
    }
    const unproved = (message: string): never => {
      if (wantJson) printJson({ stopped: false, teardown: 'in-progress', pid: connection.pid,
        instanceId: stopInfo?.instanceId, ...warningFields() });
      throw new Error(message);
    };
    let response;
    try {
      response = await request(connection, 'POST', '/daemon/shutdown', {
        force,
        ...(sub === 'restart' || holdSeconds !== undefined || reopenDashboards ? { restart: true } : {}),
        ...(reopenDashboards ? { reopenDashboards: true } : {}),
        // The watcher consumed part of this deadline. Reserve time for it
        // to observe the daemon's exit after the final host sweep returns.
        ...(standalone && process.platform === 'win32' ? { consoleHostDeadline: stopDeadline - 2_000 } : {}),
      }, {
        logger: stderrLogger,
        actor: 'cli',
        ...daemonOnly,
      });
    } catch (error) {
      if (standalone) {
        try {
          if (!await waitForStandaloneExit(connection, watcher, originalTick, stopDeadline)) {
            unproved(`Daemon teardown is still in progress (pid ${String(connection.pid)}, instance ${String(stopInfo?.instanceId)}). Check daemon.log.`);
          }
          await clearExitedDaemon(connection);
          if (holdSeconds !== undefined) writeRestartHold(shellpuppetHome(), holdSeconds);
          return true;
        } finally { watcher?.close(); }
      }
      if (error instanceof DaemonGoneError) return false;
      throw error;
    }
    if (response.status === 409) {
      watcher?.close();
      throw new Error(`${String((response.body as Body)['error'])} (use --force)`);
    }
    if (response.status >= 400) {
      watcher?.close();
      const message = (response.body as Body)['error'];
      throw new Error(typeof message === 'string' ? message : 'Daemon shutdown failed.');
    }
    if (stopInfo !== null) {
      const completion = (response.body as Body)['completion'];
      if (typeof completion !== 'object' || completion === null ||
        (completion as Body)['version'] !== 1 || (completion as Body)['role'] !== stopInfo.role ||
        (completion as Body)['pid'] !== stopInfo.pid ||
        (completion as Body)['instanceId'] !== stopInfo.instanceId) {
        watcher?.close();
        throw new Error('The daemon changed while accepting shutdown; its exit cannot be verified.');
      }
    }
    const warnings = (response.body as Body)['warnings'];
    if (Array.isArray(warnings)) {
      for (const warning of warnings) {
        if (typeof warning !== 'string') continue;
        shutdownWarnings.push(warning);
        if (!wantJson) console.error(warning);
      }
    }
    if (sub === 'stop' && holdSeconds !== undefined) {
      try {
        // Cover the exit wait, then restart the requested interval on success.
        writeRestartHold(shellpuppetHome(), Math.min(600, holdSeconds + 70));
      } catch (error) {
        watcher?.close();
        throw error;
      }
    }
    if (standalone) {
      try {
        if (!await waitForStandaloneExit(connection, watcher, originalTick, stopDeadline)) {
          unproved(`Daemon teardown is still in progress (pid ${String(connection.pid)}, instance ${String(stopInfo?.instanceId)}). Check daemon.log.`);
        }
        await clearExitedDaemon(connection);
        return true;
      } finally { watcher?.close(); }
    }
    watcher?.close();
    // Wait for the port to actually go quiet so restart cannot race it.
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        await fetch(`http://127.0.0.1:${String(connection.port)}/health`, {
          signal: AbortSignal.timeout(400),
        });
        await new Promise((resolve) => setTimeout(resolve, 150));
      } catch {
        return true;
      }
    }
    fail(1, 'daemon did not stop within 10 s. Check daemon.log.');
  };

  const stopRunning = async (connection: DaemonConnection): Promise<boolean> => {
    const observer = new AbortController();
    try { return await stopWithObserver(connection, observer); }
    finally { observer.abort(); }
  };

  if (sub !== 'prepare-restart' && parsed.flags.has('cancel')) fail(2, '--cancel applies only to daemon prepare-restart.');
  type Preparation = { until: string; count: number };
  function describe(prep: Preparation): string {
    return `Keeping ${String(prep.count)} exited places until ${prep.until}. Cancel with shellpuppet daemon prepare-restart --cancel.`;
  }
  switch (sub) {
    case 'prepare-restart': {
      if (parsed.positionals.length !== 1 || [...parsed.flags.keys()].some(key => !['cancel', 'json'].includes(key))) {
        fail(2, 'Use daemon prepare-restart [--cancel] [--json].');
      }
      const connection = await discoverDaemon({ logger: stderrLogger });
      if (!connection?.instanceId) fail(1, 'No running daemon with a known instance.');
      const result = await call(connection, 'POST', '/daemon/prepare-restart',
        { instanceId: connection.instanceId, cancel: parsed.flags.has('cancel') }, daemonOnly);
      const prep = result['preparation'] as Preparation | null;
      if (wantJson) printJson(result);
      else console.log(prep ? describe(prep) : 'Restart preparation cancelled.');
      return;
    }
    case 'status': {
      const hold = readRestartHold(shellpuppetHome(), stderrLogger);
      const holdRemainingSeconds = hold === null ? undefined : Math.max(1, Math.ceil((hold.expiresAt - Date.now()) / 1000));
      const notRunning = (): void => {
        console.log(wantJson ? JSON.stringify({ running: false, ...(holdRemainingSeconds !== undefined ? { holdRemainingSeconds } : {}) }) :
          `not running${holdRemainingSeconds === undefined ? '' : `; restart hold ends in ${String(holdRemainingSeconds)} s`}`);
      };
      const connection = await discoverDaemon({ logger: stderrLogger });
      if (connection === null) {
        notRunning();
        return;
      }
      let sessions: Body;
      try {
        sessions = await call(connection, 'GET', '/sessions', undefined, daemonOnly);
      } catch (error) {
        if (error instanceof DaemonGoneError) {
          notRunning();
          return;
        }
        throw error;
      }
      surfaceWarnings(connection);
      const list = sessions['sessions'] as SessionSummary[];
      const startedWrapped = readDaemonState(shellpuppetHome())?.startedWrapped === true;
      // What sessions inherit (ADR-008). A daemon that cannot say is left out
      // of the report rather than failing it.
      const environment = await request(connection, 'GET', '/environment?include=config', undefined, {
        logger: stderrLogger,
        actor: 'cli',
        ...daemonOnly,
      })
        .then((response) =>
          response.status === 200 ? (response.body as {
            preparation?: Preparation; mode: string; exposed: string[]; configReload?: ConfigReloadStatus; pendingConsoleHostReleases?: number;
            supervision?: { reminderMinutes: number };
          }) : undefined,
        )
        .catch(() => undefined);
      const pendingReleases = process.platform === 'win32' ? environment?.pendingConsoleHostReleases : undefined;
      if (wantJson) {
        printJson({
          running: true,
          port: connection.port,
          version: connection.version,
          sessions: list,
          startedWrapped,
          ...(holdRemainingSeconds !== undefined ? { holdRemainingSeconds } : {}),
          ...(environment !== undefined ? { sessionEnv: { mode: environment.mode, exposed: environment.exposed } } : {}),
          ...(environment?.preparation ? { preparation: environment.preparation } : {}),
          ...(environment?.supervision ? { supervision: environment.supervision } : {}),
          ...(environment?.configReload ? { configReload: environment.configReload } : {}),
          ...(pendingReleases !== undefined ? { pendingConsoleHostReleases: pendingReleases } : {}),
        });
      } else {
        console.log(
          `running on port ${String(connection.port)}, version ${connection.version}, ` +
            `${String(list.length)} session(s), started wrapped: ${String(startedWrapped)}` +
            (holdRemainingSeconds !== undefined ? `, restart hold ends in ${String(holdRemainingSeconds)} s` : '') +
            (environment !== undefined ? `, session environment ${environment.mode}` : '') +
            (pendingReleases !== undefined ? `, pending console host releases: ${String(pendingReleases)}` : ''),
        );
        if (environment?.preparation) console.log(describe(environment.preparation));
        if (environment?.supervision) console.log('Parent reminders every ' + String(environment.supervision.reminderMinutes) + ' minutes.');
        const reload = environment?.configReload;
        if (reload) {
          console.log(`Config ${reload.outcome} (revision ${String(reload.revision)}, watcher ${reload.watcher}).` +
            (reload.reason ? ' ' + reload.reason : ''));
          console.log('Last attempt ' + reload.lastAttempt + ', last accepted ' + (reload.lastAccepted ?? 'never') + '.');
          const wrapper = reload.needsDaemonRestart.filter(key => !key.startsWith('mcp.'));
          if (wrapper.length) console.log('Needs daemon restart for ' + wrapper.join(', ') + '.');
          if (reload.needsMcpRestart?.length || reload.needsDaemonRestart.some(key => key.startsWith('mcp.'))) console.log('The MCP adapter reads mcp settings at adapter start. Restart the adapter to use the change.');
        } else console.log('Config reload status unavailable.');
        if (environment !== undefined && environment.exposed.length > 0) {
          console.error(
            `warning: sessionEnv "passthrough" hands every session the daemon's whole ` +
              `environment, including ${String(environment.exposed.length)} variable(s) ` +
              `whose names look like credentials: ${environment.exposed.join(', ')}`,
          );
        }
      }
      return;
    }
    // `--help` says every verb accepts --json, so these three answer in JSON
    // when asked, and a script driving the daemon need not parse English.
    case 'start': {
      const { connection, alreadyRunning } = await withDaemonStartLock({ logger: stderrLogger }, async (lock) => {
        clearRestartHold(shellpuppetHome());
        const existing = await discoverDaemon({ logger: stderrLogger });
        return existing !== null ? { connection: existing, alreadyRunning: true } :
          { connection: await ensureDaemon({ logger: stderrLogger, direct }, lock), alreadyRunning: false };
      });
      if (alreadyRunning) {
        surfaceWarnings(connection);
        if (wantJson) {
          printJson({ running: true, port: connection.port, version: connection.version, startedWrapped: readDaemonState(shellpuppetHome())?.startedWrapped === true });
        } else console.log(`already running on port ${String(connection.port)}`);
        return;
      }
      surfaceWarnings(connection);
      if (wantJson) {
        printJson({ running: true, port: connection.port, version: connection.version, startedWrapped: readDaemonState(shellpuppetHome())?.startedWrapped === true });
      } else {
        console.log(`started on port ${String(connection.port)}, version ${connection.version}`);
      }
      return;
    }
    case 'stop': {
      if (holdSeconds !== undefined) {
        const stopped = await withDaemonStartLock({ logger: stderrLogger }, async () => {
          const existing = await discoverDaemon({ logger: stderrLogger });
          const didStop = existing !== null && await stopRunning(existing);
          writeRestartHold(shellpuppetHome(), holdSeconds);
          return didStop;
        });
        if (wantJson) printJson({ running: false, stopped: true, ...warningFields(), holdRemainingSeconds: holdSeconds });
        else console.log(stopped ? `stopped; restart hold ends in ${String(holdSeconds)} s` :
          `not running; restart hold ends in ${String(holdSeconds)} s`);
        return;
      }
      const connection = await waitForPendingDaemon({ logger: stderrLogger });
      // A daemon that went before it could be told to stop was not running.
      if (connection === null || !(await stopRunning(connection))) {
        // Nothing to stop IS the outcome asked for, so it reads the same to a
        // script as a daemon that was stopped.
        if (wantJson) printJson({ running: false, stopped: true, ...warningFields() });
        else console.log('not running');
        return;
      }
      if (wantJson) printJson({ running: false, stopped: true, ...warningFields() });
      else console.log('stopped');
      return;
    }
    case 'restart': {
      const connection = await withDaemonStartLock({ logger: stderrLogger, direct }, async (lock) => {
        const home = shellpuppetHome();
        clearRestartHold(home);
        const record = inspectDaemonState(home);
        if (record.kind !== 'record') {
          throw new Error('Cannot restart without a readable daemon record. Wait about 15 seconds and run `shellpuppet daemon restart` again. If the record is still missing, the daemon is usually stopped; check that no ShellPuppet daemon process is running before `shellpuppet daemon start`.');
        }
        const existing = await discoverDaemon({ logger: stderrLogger });
        if (existing === null) return ensureDaemon({ logger: stderrLogger, direct }, lock);
        const state = readDaemonState(home);
        if (state === null || state.pid !== existing.pid || state.instanceId !== existing.instanceId) {
          throw new Error('The daemon changed while preparing its restart. Try again.');
        }
        // Publish the daemon being replaced before the shutdown request. Peers
        // can still see its healthy port until the stop completes.
        const startMode = daemonStartMode(home, direct);
        writeRestartHold(home, 140, { ...(existing.instanceId === undefined ? {} : { instanceId: existing.instanceId }),
          pid: existing.pid, port: existing.port, startMode });
        try {
          await stopRunning(existing);
          return await ensureDaemon({ logger: stderrLogger, direct }, lock);
        } finally {
          clearRestartHold(home);
        }
      });
      surfaceWarnings(connection);
      let dashboardRestore: unknown;
      if (reopenDashboards) {
        try {
          const result = await request(connection, 'GET', '/dashboard/layout', undefined, { logger: stderrLogger, actor: 'cli', autoStart: false });
          dashboardRestore = result.status === 200 ? result.body : { outcome: 'pending' };
        } catch { dashboardRestore = { outcome: 'pending' }; }
      }
      if (wantJson) {
        printJson({ running: true, ...warningFields(), port: connection.port, version: connection.version, startedWrapped: readDaemonState(shellpuppetHome())?.startedWrapped === true,
          ...(dashboardRestore === undefined ? {} : { dashboardRestore }) });
      } else {
        console.log(`restarted on port ${String(connection.port)}, version ${connection.version}`);
        if (dashboardRestore !== undefined) console.log('Dashboard reopening requested. Run shellpuppet dashboard layout to check progress and warnings.');
      }
      return;
    }
    default:
      fail(2, 'daemon needs one of: status, start, prepare-restart [--cancel], stop [--force] [--hold [seconds]] [--reopen-dashboards], restart [--force] [--reopen-dashboards]');
  }
}

await main().catch(async (error: unknown) => {
  process.exitCode = 1;
  console.error(error instanceof Error ? error.message : String(error));
  if (process.argv[2] === 'desktop' && process.platform === 'win32' && process.stdout.isTTY && process.stdin.isTTY) {
    const input = createInterface({ input: process.stdin });
    console.log('See daemon.log in the ShellPuppet home. Press Enter to close.');
    await new Promise<void>(resolve => {
      input.once('close', resolve);
      input.once('line', () => input.close());
    });
  }
});
