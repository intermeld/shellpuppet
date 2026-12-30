# ShellPuppet configuration

## Messaging

Messaging is off until `messaging.enabled` is set to `true` and an allow rule
permits the sender and recipient. The next messaging decision uses the accepted permissions.
With `envFromDaemon: "all"`, `SHELLPUPPET_HOME` is always the daemon's own
absolute home in a session, never a copied value.
This setting lets a session exchange messages with its recorded supervisor.

```json
{ "messaging": { "enabled": true, "allow": ["parent-child"] } }
```

For chair-role sessions and an outside client holding a claim:

```json
{ "messaging": { "enabled": true, "allow": [
  { "group": "chairs", "roles": ["chair"], "members": ["outside-chair"] }
] } }
```

A session started through `POST /sessions` uses its label as its messaging
name only if it has 1 to 40 ASCII letters, digits, dots, underscores or
hyphens, is available and is neither a launch grant nor an outside group member
name. Names shaped like another session id are also reserved. A free-form start otherwise uses its session id. Dashboard, CLI and MCP
profile launches default to the profile name. The Name box can override it.
A reserved default receives a system-assigned id. An explicit reserved name
is refused. When a valid name is already held the daemon tries numbered
forms such as `-2` and `-3` within the 40-character limit. Group member names are
reserved for outside claims. A session name never grants messaging rights.

All configuration lives in one optional file: `~/.shellpuppet/config.json`
(override the directory with the `SHELLPUPPET_HOME` environment variable).
A new daemon uses defaults when the file is absent. After startup, saving a valid
file applies its settings together. Each decision uses the accepted settings described below.

On Windows, startup verifies the home in a one-shot local PowerShell process.
Configuration rereads reuse a local reader that checks the directory and file
ACLs for each request. Replies carry request IDs and are rejected if malformed
or unmatched. Each request has a 10-second limit; a timed-out or failed reader
is stopped, pending rereads are rejected, and the next request starts a fresh
reader.

Run `shellpuppet daemon status` (or add `--json`) for the effective revision,
watcher health, last attempt, last acceptance and any rejected edit. The daemon
checks the whole file, including settings that need a restart. Invalid JSON, a
malformed entry, an unreadable replacement or a missing file keeps the previous
settings. Omit a section in a valid file to restore its defaults, or save `{}`
to reset all live settings. The audit records the changed section names. A launcher grant edit requires a
`config-reload-attempt` entry before the daemon replaces the saved claims.
The daemon records `config-reload` after the replacement succeeds.
Authenticated API clients can request `GET /environment?include=config` for the
same reload status and the effective messaging switch. `GET /environment` returns
the session environment mode and exposed variable names.

| Settings | When the change takes effect |
|---|---|
| `launcher.profiles` | Open dashboards refresh their catalogue. The next launch or relaunch uses the current command, arguments, folders, environment and role. |
| `launcher.sessionLaunch`, `policy` | The next launch checks the caller's current grant, command rules and session limit. Previous-session requests also check the grant. A launch already admitted can finish. |
| `sessionEnv` | The next session starts with the accepted daemon environment settings. |
| `envNames`, `agents.passEnv` | The CLI and MCP adapter read the saved file at each session start, including after a rejected save. |
| `agents.signatures`, `prompts.dialogs` | A session keeps its resolved agent identity. Its next screen read or prompt scan uses the current rules. New sessions use the current program names to resolve identity. |
| `idleMinutes`, `messaging.claimIdleMinutes` | The next idle check uses the new threshold and existing activity times. |
| `audit.captureContent` | The next terminal report uses the current capture setting, including on an open viewer. Typed input stays length-only. |
| `viewer`, `dashboard.fontSize` | The next window open or capture uses the current viewer settings. A dashboard page loads the new font size when the browser has no saved preference. |
| `daemon.startWith`, `daemon.startWithOnlyIfEnvContains` | Restart the daemon to use the changed start wrapper. |
| `mcp` | Restart the MCP adapter to load its settings. The adapter reads them at startup. |

A running session keeps its command, role, agent identity, parent and environment.

Dashboard launch profiles (`launcher.profiles`, decided in
[ADR-009](../decisions/ADR-009-dashboard-and-sessions-you-start-yourself.md))
are the only programs the dashboard may start. They are optional: with
no `launcher` section the dashboard cannot start a session, and a person can
still type into the sessions it shows. They are described below, with worked
examples.

## Parent notices

Set `messaging.enabled` to true and include `"parent-child"` in
`messaging.allow` to exchange mail between a live delegate and its
supervisor. A supervisor may be a session or an outside mailbox claim.
An applicable group rule can also permit the send. An adopted or reassigned
link works exactly like a link recorded at start. Each change queues one
handover. Mailbox policy can prevent delivery, and a later move supersedes a
pending handover. If the child is waiting or stalled, the handover carries the
original age and satisfies the first notice for the new parent. A future
reminder keeps its deadline. An already due reminder is satisfied by the
handover. If the inbox is full, delivery waits for space and omits a pause
that has since cleared.

A child that still holds unsent text in an idle input box after 30 seconds
uses the same messaging switch and permissions. It sends one `unsent` notice
without the text. The reminder interval does not apply to this notice.
The list and dashboard work even when messaging is off.

`supervision.reminderMinutes` accepts positive whole minutes and defaults to
15. Editing it recalculates the next reminder from the most recent accepted
notice. An overdue episode sends one current reminder, replacing that child's
previous unread notice. A new episode starts its own reminder clock. When a
pause ends, its unread notice is withdrawn and its reminders stop. A full inbox keeps its
unread messages and retries after space becomes available. Reading a message
leaves an active pause eligible for reminders. The mailbox admits every due
child when capacity and permission allow. Typed wake-ups select up to three
waiting ids and follow the usual nudge limits. Where space allows, a notice
names the child and says it needs approval, asks a question, has unsent text or has stalled.
The inbox gives the full notice and reminder details. The unread-age summary
includes deferred and refused intents, pending notice audits and maximum
insertion lateness in milliseconds. Release, lapse and successful claim
replacement end supervision. A replacement receives unread peer messages.
Automatic sends use the exact recorded claim and leave its idle clock alone.

```json
{
  "messaging": { "enabled": true, "allow": ["parent-child"] },
  "supervision": { "reminderMinutes": 15 }
}
```

## Scheduled prompts

Add a schedule to send your own prompt to the live session holding a name.
Messaging can be off. For example, this runs on weekdays at 09:00 UTC.

```json
{
  "schedules": [{
    "name": "morning-check",
    "session": "hermes-watcher",
    "cron": "0 9 * * 1-5",
    "message": "Run the morning check.",
    "whenBusy": "skip",
    "enabled": true
  }]
}
```

| Field | Accepted values |
|---|---|
| `name` | A unique lower-case kebab-case name starting with a letter. Digits may follow. |
| `session` | The current messaging name, from 1 to 40 ASCII letters, digits, dots, underscores or hyphens. |
| `cron` | Five numeric fields in UTC for minute (0 to 59), hour (0 to 23), day of month (1 to 31), month (1 to 12) and weekday (0 to 7, Sunday is 0 or 7). |
| `message` | One line of plain text, from 1 to 2,000 characters, without control characters. |
| `whenBusy` | Required. `skip` misses a run when the agent is busy. `queue` can deliver through a connected channel during a turn. Typed delivery during a turn requires agent support and a visibly empty composer. |
| `enabled` | Optional boolean, defaults to `true`. Set to `false` to pause the schedule. |

Cron accepts numbers, `*`, inclusive ranges, comma-separated lists and
positive steps (such as `*/15` or `9-17/2`). A step on a single number
continues to the field maximum. When both day fields start with a number,
either day can match. When either starts with `*`, both must match.
Checks start at the next UTC minute. Missed minutes are discarded. A run due while
the session is waiting for its channel remains pending through the channel grace
period. It uses the channel if it connects, or the guarded typed route after
grace expires. If another scheduled minute arrives meanwhile, that occurrence
coalesces with the pending run, so the message is delivered only once.

Typing into a session starts a 10-second wait for scheduled prompts. Each further typed input restarts the wait. Complete SGR
mouse and focus in/out reports from a viewer, or sent as one API input, are
forwarded unchanged to the programme but do not count as typing or interrupt a
nudge. The viewer does not forward normal/X10 mouse reports; X10-shaped API
input counts as typing. Each viewer frame or API input is classified on its
own. A split SGR report, an incomplete prefix, or a keyboard write mixed with
a report counts as typing and is forwarded immediately. Report batches over
128 bytes also count as typing. Mouse button codes and coordinates are
limited to values the bundled terminal can emit. The bundled terminal does not
send urxvt 1015 reports, so that shape counts as typing. A confirmed typed
submission ends the wait early. During the wait a scheduled run skips with reason
`recent-input`, including when `whenBusy` is `queue`.

Remove `schedules` in a valid save to clear the list. A malformed entry or a
duplicate schedule name rejects the entire edit. An unchanged schedule keeps
its last outcome and any delivery already in progress. Use `shellpuppet schedule list`
to see the next run, last route and last outcome. The audit records the schedule name,
target, route and outcome, including a reason for a skipped or aborted run.
A channel write with an uncertain receipt is `unconfirmed` and is never typed
again as a fallback. A definite channel non-delivery can use typed fallback.

## Full configuration example

```jsonc
{
  // Command policy (design §4.3), off by default.
  "policy": {
    "mode": "allow-all",              // "allow-all" | "allowlist" | "denylist"
    // "allow-all" ignores both lists. The session limit still applies.
    "allow": ["^qodercli", "^goose", "^gemini", "^grok"],
    "deny": ["rm\\s+-rf\\s+/", "format\\s", "^shutdown"],
    "maxSessions": 10                 // no cap unless set
  },

  // Programs the dashboard may start (ADR-009, design §5.1). Empty by
  // default. Nothing adds profiles for you and nothing scans PATH.
  "launcher": {
    "launchesPerMinute": 12,
    "profiles": [
      {
        "name": "shell",
        "label": "A shell in {folder}",
        "purpose": "Run commands by hand",
        "command": "cmd.exe",
        "args": ["/k"],
        "cwd": "ask",
        "folders": [
          { "name": "repo", "path": "C:/work/repo" },
          { "name": "notes", "path": "C:/work/notes" }
        ],
        "folderRoots": ["C:/work/projects"],
        "envFromDaemon": ["GIT_AUTHOR_NAME"],
        "policy": { "deny": ["rm\\s+-rf\\s+/"] },
        "open": "grid"
      },
      {
        "name": "claude",
        "label": "Claude Code",
        "purpose": "Supervise the repository",
        "command": "claude",
        "agent": "claude",
        "cwd": "C:/work/repo",
        "open": "focus"
      }
    ]
  },

  // Minutes with no sessions, no viewers and no API calls before the daemon
  // exits (fractions allowed). It never exits while a session is running.
  "idleMinutes": 30,

  // Optional daemon start wrapper. ShellPuppet appends Node and its start
  // script after these leading arguments. See the section below.
  "daemon": {
    "startWith": ["op", "run", "--"],
    "startWithOnlyIfEnvContains": "op://"
  },

  // Session environment hygiene (design §4.6, ADR-008):
  //   "clean" (default): a minimal functional set (PATH, HOME/USERPROFILE,
  //                  the platform's system scaffolding, the locale on POSIX)
  //                  and nothing else from the daemon's environment.
  //   [ "MY_SETTING" ]: the clean functional set PLUS exactly these
  //                  variables. (A bare list would strip system scaffolding
  //                  processes need to start at all; node.exe, for one,
  //                  aborts without SystemRoot on Windows.)
  //   "passthrough": sessions inherit the daemon's whole environment, which
  //                  is whatever the first client that auto-started it had,
  //                  API keys included. See security-model.md.
  // TERM and COLORTERM are always injected regardless.
  "sessionEnv": "clean",

  // Variables a caller may copy from its OWN environment into a session it
  // starts by naming them: terminal_start's envNames and shellpuppet start
  // --env-name, for a program that is not an agent CLI. Empty by default:
  // nothing is passed until you list it. See below.
  "envNames": [],

  // Messages between sessions (design §2.5). OFF until you switch it on.
  // "allow" says who may message whom: "parent-child", or a group of
  // participant names. See the section below.
  "messaging": {
    "enabled": true,
    "nudgeIntervalMs": 30000,
    "nudgeWhenBusy": "queue",
    "nudgesPerMinute": 20,
    "announceUnreadAgain": true,
    "allow": [
      "parent-child",
      { "group": "chairs", "roles": ["chair"], "members": ["outside-chair"] }
    ]
  },

  // Audit log (design §4.5). Enable captureContent to include terminal replies
  // such as cursor position reports when debugging.
  "audit": {
    "captureContent": false
  },

  // How the human's window opens when a session starts.
  "viewer": {
    //   "dashboard"       (default): open one dashboard window in ShellPuppet's
    //                     own isolated browser profile. New sessions appear in
    //                     it. If the window cannot open, return a viewer link.
    //   "isolated-app":   a chromeless single-session window in ShellPuppet's OWN
    //                     browser profile, so the viewer shares no cookie jar,
    //                     storage or history with your normal browsing, and
    //                     the viewer grant in the URL stays out of your normal
    //                     history. Needs a Chromium-family browser (Chrome,
    //                     Edge, Chromium, Brave, Vivaldi); Edge ships with
    //                     Windows. Falls back to the default browser if none
    //                     is found; it never fails a session start.
    //   "default-browser": hand the URL to your normal browser.
    //   "no-window":      open no window. Use this on unattended or headless
    //                     machines, where a window nobody sees just piles up.
    //                     A session start then hands its caller a viewer link.
    //                     The older name "none" is accepted as an alias.
    "launchMode": "dashboard",

    // The dashboard (`shellpuppet dashboard`) always opens in the isolated
    // profile above, whatever `launchMode` says, and never in your default
    // browser: its one-use grant must not reach a profile with extensions.
    // `browserPath` and `profileDir` still apply to it.

    // Override detection with a specific binary. Named explicitly means named:
    // if this path does not exist, nothing is detected in its place.
    // "browserPath": "C:/Program Files/Microsoft/Edge/Application/msedge.exe",

    // Where the isolated profile lives. Defaults to <home>/viewer-profile.
    // Per-daemon, not per-session, so window position and your text-size
    // preference persist instead of starting cold every time.
    // "profileDir": "C:/Users/you/.shellpuppet/viewer-profile"
  },

  // Permission dialogs to recognise beyond the built-in ones, for a program
  // that draws its dialog inside its own screen. See below.
  "prompts": {
    "dialogs": [
      // { "name": "Example CLI", "title": "wants to run a command",
      //   "choices": "\\[ Approve \\] {2,}\\[ Deny \\]" }
    ]
  },

  // MCP adapter options.
  "mcp": {
    // Wrap MCP screen content and session lists in UNTRUSTED DATA delimiters.
    "untrustedFraming": true
  }
}
```

`config.json` is plain JSON: take the comments out before you save it.

## Daemon start wrapper

Set `daemon.startWith` to a non-empty array containing a program followed by
its leading arguments. When any CLI command, `shellpuppet dashboard`,
`shellpuppet desktop`, or the
MCP server needs to start a missing daemon, it runs those arguments followed
by Node and a start script. A running daemon is reused without running the
wrapper. With no setting, the daemon starts directly as before. The wrapper
is found on `PATH` (or by an explicit path). On Windows, wrapper and launch
profile lookups accept any casing of `Path` and `PATHEXT`, including the
environment supplied by the Start menu. A semicolon inside quotes is part
of the directory name. An opening quote without a closing quote extends to
the end of the search path. Relative directories on Windows are resolved from the
working directory of the launch. Windows wrappers must resolve to
an `.exe` or `.com` program. Point at the
program itself. No shell interprets the wrapper arguments. The configured
program runs with your user's permissions, so choose one you trust.

On Windows the client gives the wrapper a randomly named, owner-only start
script, normally in the temporary folder under the account's local application
data. The local application data, user profile and Windows temporary folders
are fallback locations. The client keeps the private home out of the added
arguments and checks that other ordinary users cannot replace the file
through its directory. If the checks finish without a suitable folder,
the error lists the folders refused and the reason for each. It uses
Windows environment variable names to keep private paths out of the
message and reports unset variables. A timeout or a PowerShell failure
can interrupt the checks before the client can give that list.
Check that `%LOCALAPPDATA%\Temp` exists, is writable by you and prevents
other ordinary users from replacing files. Keep the launcher folder
outside the ShellPuppet home.
The script preserves the caller's absolute home path, including directory
junctions. If the wrapper filters the startup environment, the client reports
this and the script supplies the home and the proof for this start.
The daemon still inherits the environment prepared by the wrapper. The script
exits after a hidden helper spawns the daemon, so the wrapper's console can
close. Once the daemon publishes its discovery record and the helper releases
it, it accepts clients and runs independently of the client that started it.

The array has 1 to 16 entries. Each entry must be a non-blank string of at
most 1024 characters. `startWithOnlyIfEnvContains`, when set, must be a
non-blank string of at most 256 characters. An invalid setting is reported
by name and the daemon starts directly.

For 1Password, put references in your own environment, for example set a
variable to `op://vault/item/field`, then use:

```json
{ "daemon": { "startWith": ["op", "run", "--"], "startWithOnlyIfEnvContains": "op://" } }
```

This example needs no environment file. The optional
`startWithOnlyIfEnvContains` string makes the wrapper run only when at least
one value in the environment the daemon would inherit contains it. Otherwise
the daemon starts directly. A daemon started by an agent session already
running under the secrets tool inherits its resolved values; that session can
use `SHELLPUPPET_DAEMON_DIRECT=1` to restart the daemon without another unlock
prompt. `shellpuppet daemon start --direct` and `daemon restart --direct` do
the same for one invocation. Other values of the variable are ignored and
logged once by name. No command, tool, endpoint or environment variable can
configure the wrapper.

A direct start on Windows allows up to 20 seconds for the client's home permission
check, then up to 45 seconds for spawn, the daemon's independent permission check,
discovery and health, within a 60-second overall cap. These are ceilings: a
healthy start returns as soon as `/health` answers. A timeout names the last
stage the client can observe (its home check, waiting to spawn or waiting for
health) and its elapsed time. The daemon's initial ACL reader has a separate
30-second ceiling, leaving time for spawn and health inside the client's bound.
The daemon logs completion of its own home
permission check in `daemon.log`. Direct starts on other platforms retain the
ten-second bound. A wrapped start retains its two-minute total bound for a person
to unlock the tool. Starts are serialised per
ShellPuppet home by a local listening endpoint. Another client waits for the
pending start, including when it requested `--direct`. `daemon stop` waits for
a pending start. `daemon restart` holds the start endpoint from before stopping
until the replacement is healthy. It marks the old daemon as being replaced
before stopping it, so new clients wait even while its health endpoint still
answers. A Windows peer waits for up to about 70 seconds for a direct restart
(ten seconds to stop, then 60 to start), or about 130 seconds with `startWith`
(ten to stop, then two minutes to start). Elsewhere the corresponding
limits remain about 20 and 130 seconds. Other pending starts use the normal
direct or wrapped bound. A failed wrapped start may add up to 15 seconds
for cleanup while the start endpoint remains claimed. The caller's worst case
is its fixed deadline plus 15 seconds when wrapper cleanup is needed: up to
135 seconds for an ordinary wrapped start or 145 seconds for a wrapped restart.
The restart uses the two-minute allowance only
when it actually starts through `startWith`; `--direct` and
`SHELLPUPPET_DAEMON_DIRECT=1` use the direct bound. Each client's wait has one
deadline, even if the hold changes while it waits. If a pending start has not settled by then,
they stop with an error. You can run them again once the wrapper or its cleanup
has finished. A failed start ends the wrapper's process tree only while the
wrapper is still running. If Windows tree cleanup times out,
ShellPuppet ends the wrapper itself and warns that programs it started may
remain. If a wrapper launches a detached process and exits before the daemon
is healthy, that wrapper is responsible
for the process it launched. Failure reports the wrapper program and
`daemon.startWith`, without its arguments or any environment values. An
early wrapper exit is reported after a short health grace. Once the Windows
helper has accepted a start, the client waits for the full health bound even
if the wrapper exits. If startup is cancelled while the daemon is pending, the
helper ends it before the client releases the start endpoint, subject to the
same cleanup bound. A failed direct restart also waits for its pending child
to exit before clearing the restart hold. A subsequent stop can then finish
without a delayed replacement appearing afterwards.
When a start fails, the CLI exits with a non-zero status and the client appends
a diagnostic to `daemon.log` in the ShellPuppet home when it can verify
the directory is private within the start deadline. An interactive Windows
`desktop` command keeps its console open for you to read the error and press
Enter. If the shortcut started minimised, open its console from the taskbar.
Commands with redirected input or output return immediately after the error.
`shellpuppet daemon status` reports `startedWrapped` as a boolean, reported
by the client that started the daemon. It does not reveal the command.

`shellpuppet daemon stop --hold [seconds]` stops the daemon and holds off
automatic starts for 120 seconds by default, or for 1 to 600 seconds when a
value is given. `--force` can be used with `--hold`. Waiting clients connect
if a daemon appears. If the hold expires or is removed while they wait, they
resume normal start coordination in the same call; otherwise they receive a
restart hold message within the normal start wait bound. If the process
performing a restart has gone, clients resume start coordination immediately. `shellpuppet daemon
start` and `daemon restart` end the hold. `daemon status` reports its remaining
seconds in text and JSON.

### Restarting a shared daemon

Build first, then run `shellpuppet daemon restart` so clients wait for the new
daemon. To stop before rebuilding, run `shellpuppet daemon stop --hold`,
rebuild, then run `shellpuppet daemon start`.
If the daemon record is missing or unreadable, wait about 15 seconds and run
`daemon restart` again. If the record is still missing, the daemon is usually
stopped. Check that no ShellPuppet daemon process is running before `daemon start`.

On POSIX, the start endpoint is a socket in `SHELLPUPPET_HOME` when its path
fits the platform limit. For a longer home path it is a socket named from a
hash of the resolved home in a private `shellpuppet-<uid>` folder under the
system temporary directory. ShellPuppet uses it only if it is a real folder
owned by you with no access for others (mode 0700), in a temporary directory
that belongs to you or to the system and that no one else can write to, or that
has the sticky bit as `/tmp` does. The directories above that temporary
directory are not checked, so a `TMPDIR` below a folder other users can write
to is outside this protection. If it cannot use the endpoint, it warns and
starts without coordination; the daemon's single-owner state claim still
decides which start succeeds.

## Reading an agent's screen without its reasoning

`terminal_snapshot`, `terminal_find`, `terminal_wait` and
`terminal_screenshot` with `hideReasoning`,
and `terminal_result`, read an agent CLI's screen by a **signature**: how that
program draws its reasoning, its answer, its busy line, its composer and the
chrome around it. Claude Code, Codex, Qoder, Hermes, OpenCode, MiMo Code,
Muse Code, Grok and Antigravity are built in, each measured on the version `agent-profiles.md`
names. A
session uses the signature named by `terminal_start`'s `agent` (CLI
`--agent`), or else the one whose `programs` include its start command's
name; a session with neither is refused by these readers. A filtered
`terminal_list` omits every waiting prompt's question and options, whether
or not the session has a signature.

Whatever the signature says, the rows the prompt detection claims for a
question on screen are never hidden as reasoning, and neither are the border
rows beside them: a permission box a program draws in the same style as its
reasoning keeps every row of its own. A numbered list the reasoning drew is
not one of those rows when a question with nothing below it is the only reason
it looked live and the list sits inside a reasoning block that began above
that question. Above a recognised input frame, the built-in Grok reader
keeps only the question, marked commands, choices and borders of a complete
box with a matching key strip. The box is never a live prompt. Plain bar
text and incomplete boxes stay hidden. Without the frame, a quote
and code under a thinking heading stay hidden unless a bare bar separates
them from the thought or choices establish a real box.

Some controls are ambiguous. Without the input frame, Grok options and
quoted numbered lists drawn as `│  > 1.` can stay visible. Filled radios
and letter menus can also look like live choices inside reasoning. Plain
bar text above an older Grok box's radios can stay hidden without a boundary
and evidence of a command. A wait for a prompt returns the question and the options, not
the rows the filter uses. The same limits are stated in the design, under
reading an agent CLI without its reasoning.

Add a program, or replace a built-in one after its screen changes, under
`agents.signatures`:

```jsonc
{
  "agents": {
    "signatures": [
      {
        "name": "mycli",                       // what terminal_start's agent takes
        "programs": ["mycli"],                 // start commands that select it
        "composer": { "text": "^> " },         // the last line that passes is the composer
        "chrome": [{ "text": "^─{10,}" }],     // lines between the transcript and the composer
        "busy": [{ "text": "esc to interrupt" }],
        "turn": { "text": "^> \\S" },          // the echo of the person's prompt
        "reasoning": [
          {
            "start": { "text": "^Thinking", "lead": { "italic": true } },
            "continues": { "text": "^  ", "body": { "italic": true } }
          }
        ],
        "answer": { "start": { "text": "^• ", "word": { "bold": false } }, "continues": { "text": "^  \\S" } },
        "trailer": { "text": "^Worked for " }
      }
    ]
  }
}
```

A line test takes `text`, a JavaScript regular expression matched against the
line; `lead`, how its first character that is not a space is drawn; `word`,
how the character after that is drawn; and `body`, how every character after
the first is drawn. A style test takes `bold`, `dim` and `italic` as true or
false, and `fg` or `notFg` as lists of colours: `"default"`, `"p<n>"` for
palette entry n, or `"#rrggbb"`. A block has a `start` line and the lines
that `continues` it; an answer whose paragraphs all look alike takes
`"upward": true`. `tidy` is a regular expression for decoration drawn on the
same rows as the text, such as a right-aligned time or a side panel: it is
removed from what `terminal_result` returns, and a row that holds nothing
else counts as blank. `typed` is a line test that, matched on the composer,
means a prompt is typed and not yet sent, so a result is refused rather than
the turn before it offered. `"requireTrailer": true` refuses a result until
the `trailer` line that closes a finished turn is drawn. An entry with a
mistake is reported in `daemon.log` as a `CONFIG PROBLEM` and left out; a
session that would have needed it is refused. An entry whose pattern runs
past the regular-expression time budget is reported in `daemon.log` as a
`CONFIG PROBLEM` and set aside for a minute, and its sessions are refused
meanwhile. A built-in signature that does is set aside the same way and
logged as `signature set aside`, with nothing to change.

Each reading by an agent or dialog signature has a 250 ms wall-clock
timeout. If it times out before using its CPU allowance, ShellPuppet
retries once with the time left. On a busy computer the two timeouts can
add up to twice the budget, or 500 ms per reading. One screen can require
several readings. There is no overall time limit for the screen.

## Recognising a program's own permission dialog

ShellPuppet notices a session waiting on a permission prompt by the shapes
choosers are drawn in: numbered options, a pointer, letter keys, yes/no. Some
programs draw their dialog inside their own interface instead, with the
choices as a row of buttons. Those are recognised by a **signature**: a
pattern for the dialog's title, and one for its row of choices. Both are
JavaScript regular expressions, matched case-sensitively within a line of the
screen, so a sidebar drawn on the same rows does not get in the way. A live
dialog is drawn at the bottom of the screen, so the row of choices must have
at most `below` lines under it with anything but the dialog's border on them
(default 4, at most 20), and the title must sit at most `within` lines above
it (default 40, at most 100). What `choices` matches, less any border in
front of it, split at runs of two or more spaces, becomes the list of
options. The lines between the title and the choices tell one request from
the next, so that answering one does not mark the next as answered. All of
their text counts, anything drawn beside the dialog on those lines included,
so two different requests are never taken for one; a resize, or a change in
that text, makes the same dialog look new to the stall alert.

OpenCode's and MiMo Code's dialogs are built in. Add others under
`prompts.dialogs`, as in the example above. A recognised dialog is a prompt
like any other: `terminal_list` shows the session waiting, `terminal_wait`
with `prompt: true` returns it and the stall alert fires. An entry that does
not compile is reported in `daemon.log` as a `CONFIG PROBLEM` and left out;
the others, and the built-in ones, still work. A signature whose pattern
runs past the regular-expression time budget on a screen is set aside for a
minute, then tried again; meanwhile its dialog is not recognised. Each time,
an entry from config is reported there as a `CONFIG PROBLEM`, and a built-in
one as `signature set aside`, with nothing to change: a busy machine can make
an ordinary pattern overrun. Write patterns
specific enough not to match ordinary output: anchor them to what the
program draws around its dialog, such as a border, as the built-in ones do,
so that a transcript, a diff or a file listing quoting the dialog's words is
not read as the dialog.

## What a session's environment holds

By default (`"sessionEnv": "clean"`) a session gets a minimal functional set
from the daemon's environment and nothing else: `PATH`, the home and temporary
folders, the platform's system variables (on Windows also the standard
`ProgramFiles`, `CommonProgramFiles`, computer, domain and `PSModulePath`
variables that toolchains look for) and, on POSIX, the login name and locale.

- **To add a setting a program needs**, list its name:
  `"sessionEnv": ["JAVA_HOME", "NODE_EXTRA_CA_CERTS"]` gives the clean set
  plus those two. Some names stay out of the clean set on purpose:
  `SSH_AUTH_SOCK` grants the use of your SSH keys, the proxy variables
  (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`) can hold a password in the proxy
  URL and `NODE_EXTRA_CA_CERTS` changes which certificates Node trusts. Name
  them when a session needs them. Names match without regard to case, on
  every platform.
- **To hand over a key**, don't list it in `sessionEnv`, which would give it to
  every session: pass it to the session that needs it, as described below.
- **To hand every session the daemon's whole environment**, set
  `"sessionEnv": "passthrough"`. The daemon names the variables in it whose
  names look like credentials, once in `daemon.log` at start and in
  `shellpuppet daemon status`. It names them, never their values. The names
  are a guide, not a complete list: a variable such as `DATABASE_URL` can hold
  a password without saying so.

When the daemon starts with a known parent-session marker and `NO_COLOR` in
its own environment, it omits that inherited `NO_COLOR` from passthrough
sessions. A listed `sessionEnv` name or a permitted client environment name
can still pass it deliberately. The daemon logs the omitted name once at
start, never its value. Without a parent-session marker, passthrough keeps
`NO_COLOR` as before.

The daemon applies `sessionEnv` at the next session start. `shellpuppet daemon status` shows the mode in use.

The same variable names work in `sessionEnv`, `envNames`, `agents.passEnv`
and a launch profile's `envFromDaemon`. Windows accepts names such as
`ProgramFiles(x86)`. A name must be non-empty and contain neither `=` nor
NUL. On POSIX, names must match `^[A-Za-z_][A-Za-z0-9_]*$`. ShellPuppet
also excludes `__proto__`.

Every started session also receives `SHELLPUPPET_SESSION`,
`SHELLPUPPET_SESSION_TOKEN`, `SHELLPUPPET_DAEMON_INSTANCE` and
`SHELLPUPPET_CLI`. The daemon assigns its own id, secret, instance and CLI path
for that session. These four names cannot be inherited through `sessionEnv`,
`envNames`, `agents.passEnv` or a dashboard profile's `envFromDaemon`.
The daemon assigns them for each session; they cannot be passed. A start that
names one is refused with that explanation. A config list that names one gets
a config problem and that entry is ignored.

## The variables each agent's sessions receive

A session gets the environment `sessionEnv` gives it, and the daemon never
sees variables that exist only in the environment of the client starting a
session, such as a key a secrets manager put there for that one client. List,
per agent CLI, the variables its sessions take from the starting client's
environment:

```json
{
  "agents": {
    "passEnv": {
      "qoder": ["QODER_PERSONAL_ACCESS_TOKEN"],
      "opencode": ["OPENCODE_API_KEY"]
    }
  }
}
```

A session that runs as one of these agents, because `terminal_start`'s
`agent` or the CLI's `--agent` names it or because its command is that
program, receives the variables listed for it, copied from the environment of
the MCP server or the CLI that starts it, with nothing named at start. It
receives nothing else: a name asked for at start that is not on its agent's
list refuses the start. A listed name that is not set in the client's
environment is reported by name, and the session starts without it. An agent
with no entry receives nothing.

The CLI and MCP adapter read `envNames` and `agents.passEnv` from the private
configuration file at each session start. A saved change applies to the next
start even if another field kept the daemon from accepting that revision. A running session keeps its initial environment. Start it again
to give it a variable added since. Values are never shown in tool results, the
CLI's output, logs, the audit trail or the viewer; the audit trail records the
names, and the agent when the start named one. Naming an agent at start gives
the session that agent's list whatever it runs, so list a key only for agents
whose sessions may see it. A mistake in an entry, such as an agent with no
signature or a list that is not one, is reported in `daemon.log` as a
`CONFIG PROBLEM` and that entry is left out; the rest still applies.
A client passes an agent's list only if its build knows that agent, so restart
an MCP server session started before that agent was added.

## Passing a variable to a session that is not an agent

For a program that is not one of the agent CLIs, name the variable at start
instead:

1. List its name in `envNames`, at the top level of `config.json`, for
   example `"envNames": ["NPM_TOKEN"]`. The MCP server and the CLI read
   the list at every start, so a change needs no restart.
2. Name it when you start the session: `terminal_start`'s `envNames`, or
   `shellpuppet start --env-name NPM_TOKEN ...` (repeat the flag for
   more than one). The MCP server or the CLI copies the value from its own
   environment and the session gets it on top of whatever `sessionEnv` gives
   it.

This one list governs both routes: `terminal_start`'s `envNames` and the
CLI's `--env-name` can each ask only for names on it. The list is yours, not
the agent's: a name that is not on it refuses the start. A listed name that is
not set in the client's environment is reported by name, and the session
starts without it. Values are never shown in tool results, the CLI's output,
logs, the audit trail or the viewer; the audit trail records the names. An
entry that is not a variable name is left out, and a value that is not a list
passes nothing; either is reported in `daemon.log` as a `CONFIG PROBLEM`, by
the MCP server on stderr, and by the CLI on a start that names a variable.

## Messages between sessions

The dashboard's Messages button opens a live, newest-first history of all sessions' messages.
Messages hides the terminals. Closing it brings back the same layout, including
any pane you enlarged.
Select a row to read its text, or filter by a session or configured group. A pane's
message count opens that session's history; the count clears when its messages are read
or cannot be delivered. Counts refresh together after a burst of updates, while the
full history is fetched only when Messages is open.

Messaging is off until you switch it on: no `messaging` section, or
`"enabled": false`, means no participant can message another. The daemon
keeps each message in a mailbox the receiving session reads with an inbox or
wait; the text is never typed into a terminal. Messages live in memory only,
so a daemon restart clears every mailbox.

```json
{
  "messaging": {
    "enabled": true,
    "nudgeIntervalMs": 30000,
    "nudgesPerMinute": 20,
    "allow": [
      "parent-child",
      { "group": "chairs", "members": ["cdr", "coding-plan", "shellpuppet-chair"] }
    ]
  }
}
```

`nudgeIntervalMs` is the minimum time a recipient waits after a nudge before
another can be typed (default 30,000 milliseconds). An open channel can receive
a notification on each scan. `nudgesPerMinute` caps mailbox nudges across the
daemon in a rolling minute (default 20). Both must be positive integers.
Each scan that writes a body or retries a submit key uses one allowance under
both limits. The first submit key and any immediate key retry share the
original scan's allowance, even when the draft takes longer to appear.
`claimIdleMinutes` sets how long an outside claim may be idle (a positive
number, default 30). Each authenticated outside use, including a profile launch,
restarts the timer. A request marked as coming from inside a session leaves the
timer unchanged. A pending `msg wait` keeps the claim active. On lapse
its unread peer messages become `not-delivered` and its parent notices become `withdrawn`.
A name created by `session_claim` stays live while its creating MCP connection
is open, including when channel notifications are off. Disconnect starts a full
idle period. Explicit release frees the name immediately.

### Mailbox channel launch profiles

For a launcher profile with `"agent": "claude"`, set `mailboxChannel` to
`"development"` or `"plugin"` to enable mailbox notifications. The launcher
puts the channel flags first by default and sets `SHELLPUPPET_MAILBOX_CHANNEL=1`
for that launch. Omit `mailboxChannel` for ordinary typed delivery.

If a wrapper starts Claude Code, set `mailboxChannelAfter` to a string that
matches exactly one element of `args`, including case. This setting requires
`mailboxChannel`. For example, this profile puts the channel flags immediately
after the PowerShell script path on both new and resumed launches.

```json
{
  "name": "wrapped-reader",
  "command": "pwsh",
  "agent": "claude",
  "args": ["-NoProfile", "-File", "C:/example/claude-wrapper.ps1", "--verbose"],
  "mailboxChannel": "development",
  "mailboxChannelAfter": "C:/example/claude-wrapper.ps1",
  "resume": ["--resume", "{id}"]
}
```

The wrapper must forward its arguments and environment to Claude Code. For
example, the PowerShell script can run `& claude @args`. Only the forwarded
arguments, including any resume arguments, are checked for an interactive
launch. Print mode (including `-p`, `--print` and `-cp`), help, version and
`--init-only` are config errors. A forwarded `--` makes the remaining arguments
literal for Claude Code. With a shell-backed launch, each forwarded argument
before `--` must be a single literal word. Use `"shell": false` for argument
values containing spaces or shell syntax. A saved profile edit applies to the next launch.
See the [mailbox channel launch instructions](mcp.md#mailbox-channels).

The daemon checks for waiting mail on each screen scan. With an empty composer,
a supported session receives a line naming the waiting mail and the
`session_inbox` tool. For example, a parent may see
`[ShellPuppet] Notice m328: c3_launcher3 needs approval. Read it with the session_inbox tool.`
The nudge lists up to three entries, includes notice kinds, counts messages
and notices separately, and reports how many more are waiting. Some agents can queue the line during a running turn.

`announceUnreadAgain` defaults to `true`. Unread mail can receive a reminder
after two minutes and a final reminder fifteen minutes after the first
attempt. Each line names up to three due messages. Both routes wait for
60 seconds of observed idle time, with a readable, empty editor, no recent
typing, no open question or panel and no running turn. The daemon uses an
open channel even if it typed the first announcement. It can type after
channel grace expires. A reminder counts once its text is pasted or sent.
Mail whose typed announcement was never confirmed gets no reminder; the
held-mail notice to the parent or sender covers it.
Fresh mail goes first. At one per minute, a reminder can use a quiet minute.
Held-mail notices qualify. Other parent notices keep their own reminders.
Set the value to `false` to stop reminders, including any pending Enter.
Enabling it starts a new idle wait.

`nudgeWhenBusy` defaults to `"queue"`. The daemon submits the nudge as soon
as the agent's empty input box has settled, including during a running turn.
Set `"hold"` for **wake-up only** delivery. The daemon then waits for an idle,
empty composer. Both choices respect open prompts, dialogs and recent input.
Shells and unrecognised programs have no busy delivery path.
A person's draft waits for them to submit or clear it. The daemon types the
line, waits for the agent's paste window and sends its submit key. Further
typing and clicks take priority. If an idle paste is still waiting for its
first Enter, the daemon checks new output for up to 30 seconds. It can finish
that paste as soon as the exact draft appears in the idle editor. A question,
an edit or a change of ownership prevents this Enter. Codex has separate
recovery rules for a late draft so that a person can reply without including
unsent mail. Once the agent confirms delivery, a later nudge names only new
mail, even during the same turn.

If the exact line stays in the composer, the daemon tries the key again and
records `nudge-unconfirmed` once if it still sees the line. Later scans can
submit that same line until a person edits it. An idle Hermes composer must
show the complete draft before Enter and repaint it before a retry.
After 30 seconds without confirmation, the daemon expires the idle Hermes
attempt and leaves the draft for the recipient to submit or clear. The
existing held-mail notice applies while the draft remains.
If the composer only redraws empty and the agent gives no sign of submission,
the mail stays waiting.
For an agent with an identifiable queue entry, the daemon keeps watching for
the submitted line. A later scan can confirm it without typing it again.
For other agents the next scan that finds the composer available can retry.

One exception applies when you answer an Antigravity approval in the viewer
after a mail paste during a turn but before Enter. The daemon has 30 seconds
from your answer to recover the draft, including any wait for idle delivery.
If time runs out or the idle editor settles empty, it leaves the editor alone
and the messages stay eligible for a fresh nudge. When the complete draft
returns in time with the cursor at its end, the daemon sends Enter once and counts
the messages as nudged. It never retries that submission, even without a
receipt. The messages remain unread in the inbox.

After a busy Claude Code Enter, the daemon never pastes those messages again
while the queue receipt is uncertain. An unconfirmed attempt becomes a held
nudge after 30 seconds. The normal held-mail notice applies after five minutes.
A late queue receipt or inbox read can settle the attempt. If the editor clears
or the hold reaches ten minutes, any unconfirmed IDs stay in the inbox and are
excluded from automatic nudges. A nudge still visible in the editor is reported
as `occupied-own-line`. From the first hold on that body, the held-mail notice
applies at five minutes and the daemon releases ownership at ten minutes.
If the old line remains, the daemon leaves it alone and reports that the input
box is occupied. Later mail can reach the session as soon as the input box
clears and the ordinary delivery checks allow a new nudge.
When Hermes queues mail with Tab, a finishing turn can leave the line in its
idle composer. For up to 1,500 milliseconds after Tab, mail scans and due
schedules leave that delivery pending while the composer is empty or unclear.
If the exact untouched line appears in the idle composer, the daemon sends
only Enter. A confirmed clear marks the mail as nudged immediately. Once the
1,500 milliseconds have elapsed, an available empty composer can receive
waiting mail again or take a due schedule, even if Hermes has stayed silent.
Message bodies stay in the inbox.
Changing permissions or switching messaging off affects new sends. A recipient
can still receive a nudge and read mail that was already accepted.

`allow` says who may message whom, in both directions:

- `"parent-child"` permits messages in both directions on the current link,
  whether recorded at start, adopted or reassigned. Moving a child ends the
  former parent's permission under this rule and gives the new parent the
  same permission. Existing group rules still apply. The move grants no
  chair role, profile launch permission or access to old messages.
- A group: sessions listed by `roles` and outside claims listed by `members`.
  The only accepted session role in a group is `"chair"`.

Participant names are 1 to 40 characters of letters, digits, dots,
underscores or hyphens, and unique among live participants. A daemon session
holds the name the daemon gave it; an outside client holds a name while its
claim remains active. Group member names are reserved for outside claims, so
a session name cannot acquire group rights. A member equal to a launch profile
name is reported as a configuration problem. A session's role is `delegate`
unless its launch profile sets `"role": "chair"`. Free-form starts create delegates. An `allow` entry that is neither `"parent-child"` nor
a group with `group` and `members` is ignored and reported in `daemon.log`;
a section that cannot be read as written leaves messaging off, reported the
same way. An enabled section without `allow` allows nobody and reports a
warning. At most 64 `allow` entries and 64 group members are accepted; group
labels follow the same pattern as participant names.

Messaging rules decide which participants the daemon carries messages between.
They are not a security boundary against a local process with the daemon token,
which can already drive every session. A session's role comes only from a
launch profile started by the dashboard or a granted caller. Its name never grants messaging rights.
Clients that know they run in a session refuse to claim, and the daemon refuses
claims presenting session identity or the inside-session mark. A request
presenting neither is treated as an outside claim. Claims of configured member
names are recorded in the audit with `member: true`.

One message holds at most 16 KiB of UTF-8 text. One recipient holds at most
200 messages and 1 MiB of text: a send that would pass those first drops
that recipient's oldest read messages, never unread ones, and is refused when
it still does not fit.
When a recipient ends, its read messages are dropped. At most 200
not-delivered messages per sender are retained. The daemon holds at most
2,000 messages and 8 MiB of text, dropping the oldest not-delivered messages,
then the oldest read messages, to make room. Unread messages for live
recipients are never dropped.

The local owner can inspect unread messages by age with
`shellpuppet messages unread` (`--json` for structured output), or in the
dashboard's **Messages → Unread by age** view. In the JSON response,
`messages` lists each message ID, sender and recipient IDs and names,
`waiting` or `nudged` state, send time and elapsed age. The adjacent
`notices` object reports parent notice deferrals (`deferred`), refusals
(`refused`), audit records awaiting a write (`pendingAudits`) and maximum
mailbox insertion lateness in milliseconds (`maxLatenessMs`). Neither field
contains message text. The CLI uses
`GET /messages/unread-age` with the full client token; the dashboard uses
`GET /dashboard/messages/unread-age` with its cookie and document proof.
Participants, claims and viewer links cannot use either route. The owner
view remains available if messaging is switched off while unread mail is
still in memory. Message text remains in the existing owner message-history
view and each participant's own inbox, outbox and log.

## Dashboard launch profiles

Set `dashboard.fontSize` to an integer from 8 to 32 for the dashboard's initial
text size, for example `"dashboard": { "fontSize": 16 }`. A text size saved
in the dashboard browser profile takes precedence. The page reads this value
from the daemon and never writes `config.json`.
The chosen size also defines the dashboard's 80 by 24 floor: a pane is below
the floor when those cells do not fit at that size. With Auto fit on, such
panes use exactly 80 by 24 cells, with one shared smaller text size across the
visible panes below the floor in that window. The whole screen stays visible,
even when this needs text smaller than the configured or remembered choice.
Panes above the floor keep their own fit and recover the chosen size when
space permits. Held grids and grids followed from another client stay as they
are; their text uses the shared size if it fits, or a smaller size if necessary.
The first takeover in another window or viewer makes the dashboard follow
that grid. Press Fit or Enlarge, or drag that pane's track with Auto fit on,
to take it back. A hold continues to protect its grid. Wheel scrolling and
scrollbar dragging work at the reduced text size.
While the dashboard or viewer controls the grid, an agent can read at a
larger size with `terminal_snapshot` and `wider`. A plain agent resize is
refused. Pass `hold: true` to choose a fixed size.
Font loading and display-scale changes refresh text fitting. With Auto fit on,
visible unheld panes, including the Focus main pane, refit their grids to their
own space; followed grids remain protected. This never pulls the Focus main
pane down to the shared floor. With Auto fit off, only the displayed text is
fitted: an uncapped grid uses the remembered size as its ceiling and shrinks
only as needed to show the whole screen. The saved preference stays unchanged,
and text returns to that size when it fits again. A grid owned by the dashboard
that reaches the configured column or row limit can still use larger text to
fill its space. Right-click menus remain aligned with the pointer at reduced
text sizes.

The dashboard may start a program only by naming a profile from
`launcher.profiles`. The page sends the profile's name and, when the profile
offers folders, one folder name. A profile with `"folders": "any"` also
accepts a local folder path. The page cannot send a command, arguments or
environment value, so a profile is the complete description of
what one click may run. There is no `PATH` scan, no auto-detection and no
route that writes a profile. Edit this file to update the catalogue on open dashboards.

Each entry has these keys. Unknown keys refuse that entry.

| Key | Required | Meaning |
|---|---|---|
| `name` | yes | Unique, `^[a-z][a-z0-9-]{0,31}$`. The page names this. |
| `role` | no | `"chair"` is the only accepted value. Other values are reported and ignored, leaving a delegate. Starts through the dashboard or a granted session use the profile role. |
| `command` | yes | The executable or wrapper the launcher starts. A bare name is found on `PATH` only. A relative path with a separator is taken from the profile's working directory. A launch whose command cannot be resolved is refused. |
| `args` | no | Array of strings, stored literally. |
| `resume` | no | Array of additional arguments with `{id}` as a whole argument, for example `["--resume", "{id}"]`. The launcher offers a Resume session id field for this profile. |
| `shell` | no | Boolean. Omitted means the platform default. |
| `cwd` | no | A fixed directory, or `"ask"`. A relative path is from your home directory. |
| `folders` | no | Named `{ "name", "path" }` choices, or `"any"` to allow a typed or picked local folder path, when `cwd` is `"ask"`. |
| `folderRoots` | no | Non-empty array of directories when `cwd` is `"ask"`. The daemon offers up to 500 immediate folders per root, sorted by name. May be used with named folders or `"any"`. At least one folder source is required for `"ask"`. |
| `agent` | no | A built-in signature name, or one from `agents.signatures`. |
| `mailboxChannel` | no | Enables the `development` or `plugin` mailbox channel for a Claude Code profile. See [mailbox channel launch profiles](#mailbox-channel-launch-profiles). |
| `mailboxChannelAfter` | no | Inserts the channel flags after the one argument in `args` matching this string. Requires `mailboxChannel`. See the [PowerShell wrapper example](#mailbox-channel-launch-profiles). |
| `envFromDaemon` | no | An array of variable names copied from the daemon's environment, or `"all"` for its whole environment. |
| `readyText` | no | A literal substring that marks the session ready. |
| `readyQuiet` | no | Milliseconds of quiet that mark the session ready. Not with `readyText`. |
| `label`, `purpose` | no | The dashboard lists profiles by label, falling back to the profile name. Each option has its purpose as a tooltip. The selected profile's purpose also appears beside the list. Both fields accept non-empty text and the placeholders `{name}` and `{folder}`. The Name box defaults to the profile name. An explicit name overrides the session label and messaging name. |
| `policy` | no | `{ "allow": [...], "deny": [...] }` regex lists. No `mode`, no `maxSessions`. |
| `open` | no | `"grid"` (default), `"focus"` or `"window"`. Returned when the profile starts. |

Launch profiles and dashboard launches never wait for readiness and do not
accept `waitReady` or `readyTimeout`. Their explicit readiness conditions
only track state; a person can see the session and type immediately.

At startup, the daemon leaves out an invalid profile and logs its array index
and a redacted reason. Its valid siblings still load. The authenticated
dashboard profile list names the entry and gives the detailed reason. A profile with `"cwd": "ask"` needs `folders` or
`folderRoots`. The page filters offered folders as you type, starts the
highlighted choice on Enter, and puts the five most recent choices for each
profile first in its browser profile. Recent choice buttons start in one click.
Tab from Profile focuses the purpose hint when it has text. An empty hint is
skipped. If a purpose or recent folder name cannot wrap, use the Left and
Right arrow keys on the focused hint or button to read the full text.
The page sends a root index and one folder name for bounded profiles. An
`any` profile has one box for recent paths and root folders, accepts typed
paths, and has Browse for the operating system's folder picker. The daemon
resolves a free path to an existing directory on a local drive and refuses
relative, UNC, device, file and missing paths. The picker allows one dialog
at a time and times out after ten minutes. Anything able to use the
dashboard credential can start an `any` profile in any local folder.
On Windows, a drive letter can name a mapped network drive; the daemon cannot
distinguish it from a local drive without native code, so mapped drives may
be accepted. Root lists omit dot-prefixed folders, links and the names
`$RECYCLE.BIN`, `System Volume Information`, `$WinREAgent`, `Recovery` and
`Config.Msi`, without regard to case. The Windows Hidden attribute is not
read, so a folder hidden only by that attribute is offered.

**Policy and limits.** Global policy runs first, then the profile's own
`deny` and `allow` lists, both against the real command line before any
Windows shell wrap. A profile can refuse a line the global mode allowed; it
cannot widen the global policy. Before anything starts, the command is
resolved to an absolute file: a bare name is searched for on `PATH` only,
never in the session's folder, and a relative path with a separator is taken
from the profile's working directory. That is the file that runs, and the
audit records it beside the written command. A command that cannot be
resolved refuses the launch and starts nothing. The launch route accepts at
most `launcher.launchesPerMinute` starts in any sixty seconds (eight by
default), and refuses at thirty-two live sessions when `policy.maxSessions`
is unset. If you set `policy.maxSessions`,
that number is the live cap instead, and the rate still applies. A refusal
starts nothing. These caps apply to both profile launch routes: a client token's
`POST /sessions` keeps its existing behaviour.
Set `launcher.launchesPerMinute` to an integer from 1 to 60. An invalid value
at startup uses the default of eight. An invalid edit leaves the current
limit in force. A valid save changes the allowance and counts pending starts
and earlier launches within the same minute. Failed and cancelled starts
release their slot at once.

Under the Windows default shell, ShellPuppet joins `command` and `args` with
spaces and runs the line through `cmd.exe /d /s /c`. The array keeps each
string intact until that point, but it is then shell text. Put double quotes
inside an argument around a value with spaces, for example
`"mcp_servers.x.command=\"C:/Program Files/nodejs/node.exe\""` in JSON.
The program receives one argument with the path's space. `cmd.exe` treats
`^`, `&`, `|`, `<` and `>` as syntax and expands `%NAME%` even within double
quotes. Set `"shell": false` for an `.exe` or `.com` whose arguments must
arrive literally. On other platforms, the default is a direct start;
`"shell": true` runs the joined line through `/bin/sh -c`.

**Environment.** A dashboard start uses the same clean `sessionEnv` baseline
as any other session. An array in `envFromDaemon` adds only the names listed
on that profile. Set `"envFromDaemon": "all"` to give sessions started from
that profile through the dashboard the daemon's whole environment without
listing variables. The daemon's environment comes from whichever client
started it. A listed name that is unset is skipped and does not refuse the
start. Connected feature credentials reserved under ADR-007 and ShellPuppet's
per-session variables, including `SHELLPUPPET_SESSION`, are excluded.
This includes `SHELLPUPPET_SESSION_TOKEN`, `SHELLPUPPET_DAEMON_INSTANCE`,
`SHELLPUPPET_CLI` and `SHELLPUPPET_HOME`, for both an explicit list and `"all"`.
`SHELLPUPPET_PROFILE_AGENT` is also reserved for the daemon.
An explicit list naming one of these variables gets a config problem;
the profile remains available with that entry ignored. The pre-existing
`SHELLPUPPET_` exclusion also covers these names in `"all"`. The daemon gives
every session its own absolute home as `SHELLPUPPET_HOME`, so a launched process
finds the daemon that started it; a copied or listed value is never used.
The `"all"` form excludes these known agent session markers:

| Agent CLI | Excluded names |
|---|---|
| Claude Code | `CLAUDECODE`, `CLAUDE_PID`, `CLAUDE_JOB_DIR`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_CODE_MESSAGING_TOKEN`, `CLAUDE_CODE_SESSION_ATTENDED`, `CLAUDE_CODE_SSE_PORT`, `CLAUDE_CODE_EXECPATH`, `CLAUDE_CODE_BRIDGE_SESSION_ID`, `CLAUDE_CODE_REMOTE_SESSION_ID`, `CLAUDE_CODE_REMOTE` |
| Codex | `CODEX_THREAD_ID`, `CODEX_SESSION_ID`, `CODEX_TOOL_CALL_ID`, `CODEX_VERSION`, `CODEX_PERMISSION_PROFILE`, `CODEX_SANDBOX`, `CODEX_SANDBOX_NETWORK_DISABLED` |
| OpenCode | `OPENCODE`, `OPENCODE_PID`, `OPENCODE_TERMINAL` |
| Grok | `GROK_AGENT`, `GROK_SESSION_ID` |
| Gemini CLI | `GEMINI_CLI` |

This list covers markers known for the supported CLIs; it does not promise
that every future marker is covered. Names match without regard to case on
Windows and exactly elsewhere. No session marker is excluded for Qoder,
Antigravity or Goose. Other valid names, including agent CLI settings, API
keys, model choices and `CLAUDE_CONFIG_DIR`, pass through. Use an explicit
array to pass one of the listed markers when needed. The `"all"` form also
excludes `NODE_OPTIONS`, invalid names such as the Windows drive
pseudo-variable `=C:`, and `__proto__`.
If a known parent-session marker and `NO_COLOR` were present when the daemon
started, `"all"` also omits inherited `NO_COLOR`. A profile that explicitly
lists `NO_COLOR` still copies it. No other colour setting is filtered by
this rule. The daemon logs the omitted variable name once, without its value.

`TERM` and `COLORTERM` receive ShellPuppet's terminal values. With an array,
the response and audit carry copied names; with `"all"`, they record only the
setting `"all"`. They never carry values. `agents.passEnv` and `envNames` are
not read on this path: there is no client environment to copy from, so a name you want a
dashboard-started agent to see belongs in that profile's `envFromDaemon`.
Free-form starts keep their configured `sessionEnv` mode.

Set `"sessionLaunch": ["shellpuppet-chair"]` beside `profiles` inside
`launcher` to grant that participant name permission to launch **every**
configured profile. Omit it or use an empty array to grant nobody access.
The live registry name controls the grant. A dashboard rename transfers the
permission with the name. An ordinary child start cannot assign itself a
grant through its label. An outside client can claim a free name when
messaging is enabled. Any same-user process holding the daemon token can do
this and can replace a held outside claim. Replacement requires a successful
audit write. Grant
holders can start profiles that inherit daemon credentials.

Switching messaging off while the daemon runs leaves an existing launcher grant
usable. At startup the daemon restores a saved claim when messaging is enabled
and its name still has a launch grant. Starting with messaging disabled clears
the saved claims. The daemon keeps each name, id, last activity time and SHA-256 secret digest in
`launcher-claims.json` under the private daemon home. Release, idle expiry
or removing the grant invalidates that authority. A pending inbox wait counts as
activity through orderly shutdown. Claim proofs are stripped before daemon
start or restart and from every child environment, including passthrough and
`envFromDaemon: "all"`. Message bodies remain in memory.

Resume ids are 1 to 128 ASCII letters, digits or hyphens and start with a
letter or digit. The daemon appends the configured resume arguments after
replacing each whole `{id}` argument. A template such as `["--resume={id}"]` is rejected. The expanded arguments go through both policy checks.

To supply secrets at run time, start the daemon itself under a secrets tool,
for example `op run -- shellpuppet daemon start`. An environment file is
optional: `op run` also resolves secret references already in the environment.
If an agent session runs under the secrets tool and starts the daemon, the
daemon inherits its resolved values without a further prompt. A daemon that
is already running keeps the environment it started with: running
`shellpuppet dashboard` under `op run` then changes nothing for that daemon.

A fixed directory, with no folder choice:

```jsonc
{
  "launcher": {
    "profiles": [
      {
        "name": "claude-repo",
        "label": "Claude Code in the repository",
        "command": "claude",
        "agent": "claude",
        "cwd": "C:/work/repo",
        "open": "focus"
      }
    ]
  }
}
```

A profile that asks which folder to use:

```jsonc
{
  "launcher": {
    "profiles": [
      {
        "name": "shell",
        "label": "A shell in {folder}",
        "purpose": "Run commands by hand",
        "command": "cmd.exe",
        "args": ["/k"],
        "cwd": "ask",
        "folders": [
          { "name": "repo", "path": "C:/work/repo" },
          { "name": "notes", "path": "C:/work/notes" }
        ],
        "open": "grid"
      }
    ]
  }
}
```

A profile with its own policy and one daemon variable:

```jsonc
{
  "launcher": {
    "profiles": [
      {
        "name": "codex-repo",
        "label": "Codex",
        "command": "codex",
        "agent": "codex",
        "cwd": "C:/work/repo",
        "envFromDaemon": ["OPENAI_BASE_URL"],
        "policy": {
          "allow": ["^codex"],
          "deny": ["--dangerously"]
        },
        "open": "window"
      }
    ]
  }
}
```

Starting a shell profile grants shell access. Policy sees the start line; it
does not see what you, or an agent, type after the shell is up.

## Policy notes

- `allow-all` (the default) ignores both `allow` and `deny`.
- `denylist` refuses commands that match `deny` and allows the rest. It
  ignores `allow` when matching commands.
- `allowlist` checks `deny` first and refuses any match. Otherwise the
  command must match `allow`.
- Policy patterns are regular expressions matched **case-insensitively** against the
  space-joined command line as the caller passed it (`goose session`), never
  against the internal Windows shell wrapper.
- **Anchor your allow patterns.** Patterns match *anywhere* in the command
  line: an unanchored allow rule like `goose` also matches
  `powershell -c "anything… goose"`, which is almost never what you meant.
  Write `^goose` (as in the example above) so the rule pins the command word.
  Deny rules are the opposite: matching broadly is the safe direction.
- `maxSessions` caps how many sessions may be live at once, and a start
  beyond it is refused with the cap named in the error. There is no cap
  unless it is set. Set one if a runaway client could start sessions in a
  loop: every live session costs the daemon memory and runs processes of
  its own.
- In `denylist` and `allowlist` modes, a malformed pattern in either list
  **fails closed**. ShellPuppet refuses every command until you fix the
  pattern. The error gives its list and index.
- A malformed policy **section** (wrong shapes, such as a string where an array
  belongs or an unknown or misspelt key) also fails closed the same way, and a
  `config.json` that cannot be parsed at all refuses every command and drops
  sessions to the `clean` environment until it is fixed. Problems are logged
  as `CONFIG PROBLEM` lines in `daemon.log` at startup.
- Policy governs commands only. `security-model.md` says why keystrokes are
  deliberately out of scope.

## Locations

| File | Purpose |
|---|---|
| `~/.shellpuppet/config.json` | This configuration |
| `~/.shellpuppet/daemon.json` | Daemon discovery record + client token (managed; do not edit) |
| `~/.shellpuppet/daemon.log` | Daemon log (JSONL) |
| `~/.shellpuppet/daemon-owner/` | Exclusive record publisher, identified by pid, listening port and instance id |
| `~/.shellpuppet/session-sequence.json`, `session-sequence.backup.json` | Last reserved session number and its independent recovery copy |
| `~/.shellpuppet/restart-source.json` | Credential-free predecessor id used to verify restart recovery after a crash |
| `~/.shellpuppet/dashboard-layout.json` | Private version 2 window order, places, designation and outer geometry saved at clean stop. Version 1 remains readable. See [closing programs one by one](cli.md#closing-programs-one-by-one) |
| `~/.shellpuppet/previous-sessions.json` | Latest restart record for live profile sessions, written before shutdown from their latest reported conversation ids |
| `~/.shellpuppet/launcher-claims.json` | Granted outside claim names, ids, last activity and proof digests |
| `~/.shellpuppet/audit.log` | Action audit (JSONL, append-only) |
