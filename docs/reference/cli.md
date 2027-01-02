# CLI reference

`type <id> <text>` submits by default when the launch command matches a
built-in agent. ShellPuppet's own one-shot launch wrapper qualifies. When
you start a launcher such as `pwsh -File start-agent.ps1`, name the agent
at start (for example `--agent opencode`). Automatic submit then requires
the agent's recognised input box to have focus when the text is typed.
A shell prompt or an old box above it gets text only. The daemon checks
focus again before Enter and any retry. If the box lacks focus or cannot
be recognised, the reply says `not-requested (agent-input-not-focused)`.
The terminal cursor must be on an editable row. In Hermes it may start
on the visible status row immediately below the idle input box. Before
Enter it must be back in the box at the echoed draft. A painted caret
alone can linger after the program exits. Codex also needs a visible
cursor and, for an editor without rules, its status or shortcuts footer.

Recognising an agent from a configured programme name alone does not
enable automatic Enter. If ShellPuppet detects a new draft left in the
input box, the warning (`warning` in JSON) names the program that started
the session. For `pwsh -File start-agent.ps1` it says `pwsh`. A failed
`--verify` check suppresses this warning. Check the draft before typing
again. Use `--enter` when typing to request Enter.

`--no-enter` types only. `--enter` explicitly requests Enter for any session.
At the shell prompt before the declared agent starts, `--enter` writes the
text followed by Enter and reports `submitted` when both writes succeed.
In an agent composer, auto and explicit submit type the body, wait for the exact line or a
recognised paste placeholder in a readable composer, and check again just
before sending Enter separately on the input queue. Codex waits at least
1,200 ms or 3 ms per character, whichever is longer, with up to five more seconds for
paint and quiet. Codex and Muse Code require a new label with a matching
character count when they fold a paste. Muse Code counts each Unicode
code point once, including both parts of CRLF. A growing count extends
the wait within a length-based limit. A short multiline Muse draft must
be visible in full, including blank lines and indentation.

Claude Code can fold a bracketed paste to a numbered label. The focused
box must start quiet and empty. A dim suggestion alone counts as empty
when the caret is at its start. The box must then show only a new label
with the caret at its end. The expansion hint must have its own row
below the box, possibly after custom status rows. The label gives the
number of line breaks for folded multiline text and no count for one
line. It cannot verify the hidden words or their length. A viewer click,
other input or a redraw while checking the label withholds Enter.
With `--enter`, multiline Claude Code text requires bracketed paste and
either this label or the complete visible draft.

If the draft is absent, a prompt opens or other input arrives, Enter is
withheld and the legacy result reports `submitted: false`. Codex drafts,
folded pastes, multiline Muse drafts and explicitly submitted multiline
Claude Code drafts receive at most one Enter. Other drafts still present
after Enter may receive one guarded retry. The text is never typed twice.
`--verify` checks visible text, which may have cleared after submission.

New clients send `X-ShellPuppet-Submit: auto|on|off` when `/health` advertises
`inputSubmitMode: 1`. CLI JSON includes `outcome` alongside the legacy fields.
`withheld` has a fixed reason. `not-requested` means submit was off. The
JSON `reason` also explains an automatic decision for a named agent.
`agent-submit-unsupported` means that agent has no automatic submit reader.
For slash commands in Muse Code, Claude Code, Codex, Grok and Hermes, the
daemon checks the exact command, sends Enter once and reports `submitted`
if the input clears or a new panel identifies the command. OpenCode and
MiMo Code do the same for a bare slash command when the settled list
selects exactly the command in the box and the terminal cursor is
visible at its end. The highlight must agree with the OpenCode edge
or the MiMo Code command name colour. Enter stays withheld for a
prefix or a missing or ambiguous selection. Other agent
input can still report `unconfirmed` even when legacy `submitted` is true.
An interruption after the terminal accepts Enter also gives `unconfirmed`.
The byte count includes the accepted key even if the text has cleared.
Check the session before resending an unconfirmed line.

While a recognised agent shows a question, menu or approval, `type` accepts
only a single character, a displayed option number or key, or complete option
text, with or without `--enter`. Only that question's reply field accepts
free text. When the choices cannot be read, a word of at most eight characters is accepted.
Other text is withheld with `prompt-showing` before typing; if a question
appears after the body, Enter is withheld. An empty text or a lone line end
does not answer a question; `key` or the viewer does. If the refused text is
a key name such as `esc`, the message names `terminal_key` with that key.
After a menu answer, `submitted` without Enter requires 300 ms clear of
questions. Claude Code may repeat the question above its empty input box.
A returning question gives `unconfirmed`. A complete new question gives
`withheld`.
Use `key` or the viewer to answer directly.
Unknown programmes keep their typing behaviour.

An older daemon refuses omitted submit before writing. Explicit `--enter` uses
the old encoded carriage return and reporting marker, including its exact-size
fallback; `--no-enter` uses the old body. CLI JSON keeps its legacy fields on
fallback. A marked request is not replayed if the daemon changes after
preflight.

For Codex, use `type <id> <text> --enter` to submit a draft with the composer
checks. ShellPuppet sends Enter at most once per paste. A separate
`key <id> enter` sends Enter immediately.
If the Codex paste window is still open after typing, the result warns that
Codex may absorb the key. CLI JSON includes the warning in `warning`.

`key` accepts `enter`, `tab`, `shift+tab`, `escape` (`esc`), `backspace`,
`delete`, `space`, a digit, `ctrl+a` to `ctrl+z` and `f1` to `f12`.
Use `up`, `down`, `left`, `right`, `home`, `end`, `pageup` and `pagedown`
on their own or with one prefix from `shift+`, `ctrl+` and `alt+`.
Plain arrows also accept `arrow_up`, `arrow_down`, `arrow_left` and
`arrow_right`. For example, `shellpuppet key s1 shift+left` takes a queued
message back for editing in Codex. Each command sends a single key.

## Starting a supervised session

A delegate started by an agent takes its verified calling session or outside
mailbox claim as parent. Use `shellpuppet start --parent s12 --parent-instance ID <command>`
or `shellpuppet launch build --parent s12 --parent-instance ID` to designate
another live session. Copy both values from the same list. Inside a verified
session the client can use its inherited daemon instance.

A plain `shellpuppet start <command>` in your terminal starts an unparented
session with launch origin `unattributed`. An outside program without a claim
or session proof has the same behaviour. An unattributed free-form start uses the
legacy start route and works with an already running 0.5.5 daemon. If the cached
port refuses the connection, the client rediscovers the daemon and tries once more.
Losing the reply after sending the start ends that attempt. An explicit
instance or parent, a session identity, or a claim requires the supervised route.
Invalid proof or an invalid selected
parent refuses the start. The authenticated dashboard can start a delegate
without a parent. CLI profile
launches require the existing named grant even with a selected parent. An
authorised chair profile can start independently. An outside script supplies
its own granted claim. For an explicit selection outside a session, pass both
the id and the daemon instance printed by `shellpuppet list`.

## Changing a live parent

From inside the new parent session, run `shellpuppet adopt s12` to take
responsibility for an unparented live session. From the current parent session
or its verified outside claim, run `shellpuppet reassign s12 --parent s7` to
move the child to another live session. Each change queues a handover. Mailbox
policy can prevent delivery, and a later move supersedes a pending handover.

Both commands take `--instance ID`, `--expected-parent-revision N`,
`--request-id ID` and `--json`. The normal list shows the instance and each
child's parent revision. Scripts can pass both observations to refuse a move
if the daemon or link has changed. For a new command the CLI can fill in
omitted observations and generate a fresh request id. Supplying `--request-id`
requires both `--instance` and `--expected-parent-revision`. For recovery
after a lost reply, supply all three on the first call and repeat the same
command with the same live identity within one hour of commit. Use the
revision observed before the move. A replacement daemon refuses the original
instance. Text and JSON both show the previous and new revisions, instance,
new parent and request id. If the transfer audit fails, the CLI exits with
code 1 and prints the retry flags on stderr. With `--json`, stdout contains
the 503 error, the three retry values and a one-line hint. Repeat the original
command with those values once the audit recovers.

## Scheduled prompts

`shellpuppet schedule list [--json]` shows each valid schedule's name, target
session, cron expression, busy policy, enabled flag, next UTC run and last
outcome. A paused schedule or an impossible calendar date has no next run.
The last outcome includes the time and any skip or abort reason. It starts
empty when the daemon starts or the entry changes. JSON returns a `schedules`
array with `nextRunUtc` and `lastOutcome` set to `null` where appropriate.
Edit the `schedules` section of `config.json` to change a schedule.

## Session messages

`shellpuppet messages unread` lets the local owner list unread messages by age
without displaying their text. With `--json`, `messages` contains the unread
message metadata and `notices` summarises parent notice delivery for this daemon.
`deferred` and `refused` count deferrals and refusals since the daemon started.
`pendingAudits` is the number of notice audit records still awaiting a write.
`maxLatenessMs` is the longest delay, in milliseconds, between a notice being
due and its insertion into the mailbox.

`shellpuppet msg send <to> <text|->` sends a message; `-` reads the text from
standard input. `shellpuppet msg inbox` reads and marks unread messages.
`msg wait [--from <id|name>] [--timeout <ms>]` waits for the next unread
message and marks it read. `msg outbox` and `msg directory` inspect sent
messages and permitted live names. `--from` takes a participant id or the
name it holds now;
a live id wins when a name equals one. `shellpuppet inbox` is an alias for
`msg inbox`.
`msg log [--participant <id>] [--limit <n>]` gives the caller's own retained
message history, including text; `--participant` accepts only the caller's id.
`msg send` returns `waiting` when queued; `msg outbox` shows each message's
latest state, including `not-delivered` when its recipient ended or its outside
claim lapsed. A live recipient refused by `messaging.allow` returns 403 with
both names; an absent name returns 404.
Control characters in printed message text appear as visible escapes. All
commands accept `--json`.

Inside a session, use the `SHELLPUPPET_CLI` path supplied in its environment.
The message nudge names the `session_inbox` MCP tool, not a command.
The daemon always supplies its absolute `SHELLPUPPET_HOME`, so the CLI reaches
the daemon that started the session. It overrides a copied or caller supplied
value, including with `envFromDaemon: "all"`. The CLI presents the session's
identity automatically. Outside a session, run `msg claim <name>`, then set
the printed `SHELLPUPPET_CLAIM=<id>:<secret>`
in that client's environment for later commands. `msg release` frees it.
If the code is lost, run `msg claim <name> --replace` and set the newly
printed value. For a name beginning with a hyphen, use `--name=<name>`,
for example `msg claim --replace --name=--desk`. The previous code expires
immediately. Waiting and nudged messages follow the replacement, as does
any launch grant on the name.
If the audit entry cannot be written, the old claim remains active.
A session-held name cannot be replaced. Agents should use MCP's
`session_claim` so the MCP server keeps the code in memory.
The CLI refuses `msg claim` when its environment identifies a session, which
already messages under its own name. The daemon refuses claims presenting a
session identity, a valid claim or the inside-session mark, and says which of
them the request presented. The CLI and MCP server add the mark when
`SHELLPUPPET_SESSION`, `SHELLPUPPET_SESSION_TOKEN` or
`SHELLPUPPET_DAEMON_INSTANCE` is set, so a client that is not a session but
inherited one clears them; a client that already holds a claim releases it
first. A request can present both. A request presenting neither is
treated as outside. A local process with the daemon token can omit those
signals and already has access to every session. Messaging rules govern which
participants the daemon carries messages between, not that token's authority.
An outside claim lapses after the configured idle period. An unmarked,
authenticated use of the claim, including a profile launch, restarts the timer.
A request marked as coming from inside a session can use the proof to read the
inbox without changing the idle deadline. A pending `msg wait` keeps the claim active.
An outside name created with `session_claim` also stays active while its MCP
connection is open. Disconnect starts a full idle period.
Treat a claim as a local same-user credential and keep it out of logs.

When profiles are available, **Start session** in the dashboard header opens
a panel over the panes. Choose a profile to read its purpose. If it asks for
a folder, filter the list and choose one. Pressing a folder under
**Start now in a recent folder** starts the session there immediately.
Profiles that accept any folder let you type a path, choose a suggestion
or use **Browse**.

**Name** starts with the profile's name. You can change it, choose a parent
session and, if the profile supports it, enter a session id to resume.
Press **Start** or press Enter in a text box, including **Name** and
**Resume session id**. To close the panel and keep your choices, press
**Cancel** or Escape, or click outside. If **Filter folders** contains
text and has focus, Escape clears the filter first. Press Escape again to
close the panel.

If a profile or folder disappears while you are choosing, the panel asks
you to choose again and keeps your typed name. A resume id belongs to its
profile. If a start is refused, the panel shows the reason and keeps your
entries. Closing the panel leaves outstanding errors in the dashboard's
error strip.

**Rename** in a live pane's menu changes its label and messaging address.
The dashboard checks its credential, document proof and same-origin request
for each rename. Neither the CLI nor MCP tools can rename a session.

`shellpuppet dashboard` opens the dashboard. In a dashboard with several
windows, **New sessions here** chooses which window receives `shellpuppet
start` and agent-started sessions. When that window closes, the most recently
focused survivor takes over, including focus reported after a reconnect.
A window's profile launcher starts in that window. Moving the pane overrides
the profile's requested layout. **New window** opens an empty window. Drag panes between
windows or use **Pop out** to open a window for one pane.

`shellpuppet dashboard layout [--json]` reads the daemon's window IDs, ordered
session IDs, designation, pending predecessor slots, observed placement and
each window's `awaitingRelaunch` names. An empty list appears as `[]`.
The dashboard hides the row when there are no names or warnings. The
daemon's revision and instance identify the layout you read. Changes use the
same authenticated client connection as other CLI commands.

```text
shellpuppet dashboard open
shellpuppet dashboard close WINDOW
shellpuppet dashboard add WINDOW SESSION [--from WINDOW] [--before SESSION]
shellpuppet dashboard remove WINDOW SESSION
shellpuppet dashboard reorder WINDOW SESSION [--before SESSION]
shellpuppet dashboard designate WINDOW
shellpuppet dashboard layout --operation OPERATION_ID
```

Add moves an existing session to the chosen window. Remove returns a pane to
the **New sessions here** window, and removing it there leaves it in place.
Reorder moves a pane before another pane or appends it. Closing a window
returns its panes in order to the designated survivor. These commands leave
the programs running. Open and close return an operation ID and may be pending.
Read its outcome with `layout --operation`. Use `--instance`, `--revision`
and optionally `--operation-id` for a selection made from an earlier read.
Without those flags the CLI reads the current layout once for that change.
A stale selection fails and the person's gestures cancel pending agent work.

The layout reports observed position, outer size in CSS pixels, display,
last normal bounds and maximised state where available. If the browser cannot
report the state, a window covering the work area counts as maximised.
While a dashboard is hidden or minimised, ordinary updates pause and a
clean stop keeps its last complete reading.
The daemon records a verified reply to a placement request immediately,
even if another window covers the dashboard. `placementObservedAt` shows
when the last measurement was accepted.

When checking a restore, the daemon allows up to three CSS pixels of rounding
in position and size. The layout shows the measured frame. The next restart
uses the requested rectangle so rounding cannot build up. After that check,
even a one-pixel move or resize updates the saved frame. A change of window
state or display geometry also replaces the target. Maximised windows and
windows filled to the work area keep their last normal bounds.

With `--reopen-dashboards`, each newly opened dashboard tries to return to
its saved rectangle. Placement on another display works on Windows only.
If a display has gone or its scale has changed, the daemon fits the window to
a current work area. Fitting a window to a differently sized display and
back can lose a pixel through rounding.
If a window opens minimised, the daemon waits up to three seconds for a
usable position and size. If it cannot get them, the saved place remains
available for the next restart. The first usable frame sets the baseline.
From then on, moving or resizing the window cancels pending placement.
The dashboard and its `placementResult` in `dashboard layout` report
browser fallback or an unverified position. If the browser cannot restore
the saved display or maximised state, the layout shows
the measured result. Until the page is visible and confirms the change,
a clean stop keeps the original target for the next restart. Browsers and
desktop window managers can ignore requests. Existing personal tabs are
left alone.

On Windows a saved maximised dashboard can maximise while it or another
verified dashboard from the same restart is in front. If you are working
elsewhere, it fills the available area without taking keyboard focus.
The dashboard reports “Fills the screen. Not maximised, to keep the keyboard
where you are working.” It remembers the maximised state and the previous
normal bounds for the next restart. Moving or resizing it updates the saved
bounds as usual.

```text
shellpuppet start [options] <command> [args...]
  --wait-ready
  --ready-timeout <ms>
  --ready-text <text> | --ready-quiet <ms>
  --agent <name>
  --json
```

Options precede the command. Pass `--wait-ready` when starting an agent CLI
to delegate work to. It uses the resolved agent's recorded ready signals;
`--agent` identifies it through a wrapper. Your own `--ready-text` or
`--ready-quiet` overrides those signals. A shell or unknown program needs
one of these explicit conditions. Without `--wait-ready`, starts return
without waiting, including when an explicit condition is being tracked.
Module signals come from captured screens. For Claude Code, ShellPuppet
looks for the focused input box in every approval mode. A program
can still be loading when its signal appears. Verify that typed input lands.

`--ready-timeout` sets the readiness limit in milliseconds, default 30,000
and capped at 300,000. The default leaves room beyond measured 24 to
25-second starts. A longer explicit wait needs a longer budget in the caller
running the CLI, including process creation and viewer opening. For MCP,
the bundled client's default budget is 60 seconds. A client that gives up
may lose the answer; the session still exists and `terminal_list` (CLI
`shellpuppet list`) shows it. A shorter call limit does not stop readiness
tracking, which lasts up to five minutes from session creation. The timeout
message says whether tracking is still pending or has ended (`never-held`).

The output says `Started and ready`, names a question and its choices,
reports the program's exit, or says `Started, not ready yet` after a timeout.
Questions take precedence over readiness, including a signal seen earlier
while the viewer was opening. Readiness returns to pending and is tracked
until the original deadline, so it can hold after the question clears. A timeout
leaves the session running; inspect or wait on that session before typing.

Codex's first input box must remain visible for three seconds before it counts
as ready, since a folder trust question can replace it. A question is reported
as soon as it appears.

An exit reports its code, `exit code unknown` or a failure that ended the session. These are all successful
starts and exit 0. Invalid input, including an unknown ready signal without
an explicit condition, exits 2 and starts nothing. `--json` returns the
[HTTP response](mcp.md#http-representation), including `readyWait` when asked.

Dashboard launches and launch profiles do not accept readiness wait fields
and never wait. A person's session appears as soon as its program starts.
See the [agent recipes](agent-profiles.md#recipes) for answering first-use
questions and verifying typed prompts.

## Listing and supervising sessions

`list` shows `exited(0)` for a successful exit and `ended(exit code unknown)`
when the program ended without a code. On Windows, `ended(output failed)`
means the session lost output while the program was still running.
`snap`, `result` and `wait` add a line on stderr only when the session
ended without a code. The screen or answer stays on stdout. JSON output
carries the [exit fields](mcp.md#http-representation).

On Windows, `shellpuppet daemon status` shows how many ended sessions still await console
host release. The JSON field is `pendingConsoleHostReleases`. A host still
present after two release retries stays in the count while the daemon checks
again every two minutes. These later checks only observe the process list.

`shellpuppet snap <id> --wider 200x80` temporarily enlarges the terminal
for a screen read, then restores the previous grid and its controller.
It waits for 250 ms of quiet after the resize, capped at 1500 ms by
default. `--wider-timeout <ms>` sets the cap from 250 to 30000 ms.
Each requested side may grow the grid but cannot shrink it. The API
refuses held grids, overlapping wider reads and sizes outside 2 to 400
columns and 2 to 150 rows. `--last`, `--hide-reasoning` and `--json`
continue to work. JSON reports `cols`, `rows` and `restored`; plain output
warns on stderr when a later geometry act prevents restoration.
On Windows, a wider read before the terminal's first output returns 409;
retry after it prints. This avoids a native resize being queued beyond shutdown.

`shellpuppet resize <id> <cols> <rows>` is refused while a responsive dashboard or
viewer fits the grid to a person's window. For a larger read, use
`shellpuppet snap <id> --wider 182x90`. Use `shellpuppet find` to search
the viewport or `shellpuppet result <id>` for the latest answer. Pass
`--hold` to the resize command to keep a fixed grid deliberately. A plain
resize works when nobody controls the grid and can release a held grid.
It also works if the controlling pane goes 25 seconds without answering a ping.

After a minute without a visible text change, `shellpuppet list` adds an age
such as `unchanged 2h 14m`. Use `shellpuppet list --unchanged-for 15` to see
only live sessions unchanged for at least 15 minutes. Supply a positive whole
number of minutes. Combine it with `--waiting` to narrow the list further.

The daemon samples the visible text about every five seconds. Repainting
the same text, blinking the caret and common spinner and status clock updates
leave the age alone. Changes between samples can go unseen. An unchanged
screen is a reason to check a session, which may still be working.
`--json` includes `unchangedMs` in milliseconds for live sessions, including
values under one minute. It starts at zero until the first sample.

`shellpuppet list --json` includes a `cwd` field for each session, including
when filtered with `--waiting`. It is the absolute folder where the session
started. For a CLI start without `--cwd`, this is the caller's working directory.

`shellpuppet list` shows the age, for example `UNSENT 42s`, when an idle input
box has held text from a typing request for at least 30 seconds. This includes
a separate Enter that left the text in place. Text typed within ten seconds
of a person's last key in the viewer gets no flag. Check the session before acting.
`--json` adds `unsent: true` and `unsentMs` on these rows. With `--waiting`,
`waitingMs` gives the same age. The text stays out of the list. A viewer edit,
a question or loss of a readable draft clears the warning. `wait --prompt`
continues to wait for a question.

`shellpuppet list` shows `STALLED <reason> since <ISO time>: <description>`
where readiness normally appears when a supported error has left the session idle
or a connection banner remains visible. JSON lists include
`stalled: { reason, description, since }`.
The reasons are `provider-refused` ("The model provider refused the turn."),
`request-failed` ("The model request failed."), `output-limit` ("The model
reached its output length limit."), `error` ("The model reported an error.")
and `server-lost` ("The local agent server connection was lost."). MiMo error
blocks and the OpenCode connection banner, also used by MiMo Code, are supported.
`list --waiting` selects answerable prompts and unsent text. A settled
`server-lost` banner hides a prompt beneath it until the banner clears.

```text
shellpuppet wait <id> --stalled [--timeout <ms>]
shellpuppet wait <id> --prompt --stalled [--hide-reasoning]
shellpuppet wait --stalled [id ...] [--now] [--timeout <ms>]
shellpuppet wait --prompt --stalled [id ...] [--now] [--hide-reasoning]
```

With no ids, the multi-session form watches every live session. `--now`
polls once. A stall match reports `reason: "stalled"` and the stall metadata;
its screen is empty. A prompt match still reports `reason: "prompt"`.
A wait for stalled alone also leaves the screen empty on timeout or exit.
With `--stalled`, each compact session row names its matched condition too.
The top-level reason names the first condition represented, with prompts
first if both conditions are present in different sessions. For the same session,
`server-lost` takes precedence and a bare `--prompt` does not return the covered
prompt. Text, regex and quiet cannot be combined with
these supervision conditions. Exit code 3 means a wait did not match;
`--now` returns normally even when no session needs attention.

MiMo errors are recognised by their shape on screen, at and above the 80x24
floor. The block must finish the live turn with MiMo's error ink, outside recognised
tool panels, with a visible idle composer and only recognised bottom chrome
below it. The same error must persist for one second. Indented unsent input
does not qualify. A clipped turn can still qualify when the red error body fills
the available history above a completed recovery footer and idle composer. Copy and recovery
controls, sidebar changes, resize reflow and cursor-only writes preserve the
stall and its original time. Composer frames repainted to the new width and
accepted grey suggestions arriving or leaving also preserve it while the
canonical error identity is unchanged, with no clear or further announcement.
OpenCode and MiMo Code report `server-lost` when their centred connection banner
remains on screen for one second. Its visible position and styling distinguish it
from text in the transcript or composer. The busy indicator may remain frozen
beneath the banner. The notice clears when the banner disappears.
Presentation changes are validated on a coalesced timer. Changes confined to
user-turn text, including every indented continuation behind its gutter, never
end an established notice. Ordinary output keeps its marker characters and
indentation; busy hints and cosmetic controls count only in their framed UI regions.
Changes or loss of the refusal,
completed footer or valid composer must persist across two checks 250 ms apart.
An established notice has a one-second redraw allowance after a resize request
or reported resize. This covers its composer, footer, marker and framing together.
Output and duplicate same-size requests cannot renew it or its confirmation;
a later geometry change or changed PTY size report gets its own allowance.
A genuine screen end during the allowance clears within 1.25 seconds of the
latest resize or size report, subject to event-loop scheduling; real input and
exit still clear immediately. A restored identity keeps the original notice.
Partial grey suggestion paints also wait for validation of the complete idle composer.
If only the user-turn boundary is outside the viewport plus 128 preceding rows,
an established notice
keeps its identity and time while the available content, same refusal block,
footer and idle composer still qualify. An incomplete leading wrapped row has
unknown context; it cannot set tool-panel state. Every complete
available content row is still checked. Missing context cannot finish settling
a new notice. A confirmed changed refusal or invalid visible shape clears the notice.
Busy output, newer transcript output, non-empty real input or exit clears it.
A live prompt clears other stalls, while `server-lost` remains until its banner
disappears. Empty writes and terminal reports do not. Input
suppresses the unchanged refusal even if its controls change. A program that
paints the same shape is reported the same way, including forged MiMo bars,
headers, footers or `Build ·` status rows. The state is a notice and nothing
acts on it. ShellPuppet sends no nudge.
Stall metadata contains no terminal text, with or without `--hide-reasoning`.

## Launch a configured profile

`shellpuppet launch PROFILE [--name NAME] [--folder FOLDER] [--root-index N] [--folder-path PATH] [--resume-id ID] [--json]`
uses the current session identity or `SHELLPUPPET_CLAIM`. The owner grants the
name in `launcher.sessionLaunch`. Use the folder choice configured for the profile.
For example, `shellpuppet launch review --folder repo --resume-id abc-123`.

## Relaunch after a daemon restart

`shellpuppet daemon stop` waits up to 65 seconds for a new standalone daemon
to exit. On Windows it observes the process through a handle acquired before
the shutdown request. It obtains the daemon's role and identity through a
token-authenticated preflight. On Windows a standalone daemon keeps that preflight
connected while the CLI opens its process handle. Overlapping stop commands share
one final console host sweep, bounded by the earliest caller's deadline. Even if the shutdown response is lost, exit
proof is required before reporting success or writing a requested hold.
If exit cannot be proved, it exits 1 and reports that
teardown is still in progress, naming the PID and instance. A requested
`--hold` is kept even on this timeout. An embedded daemon or an older daemon
uses the earlier listener completion rule. `daemon restart` still waits for
listener closure rather than process exit. The daemon's session tree cleanup
is bounded; stop does not claim that every descendant was observed exiting.

### Closing programs one by one

1. Before closing the first program, run `shellpuppet daemon prepare-restart`.
   Keep the dashboards open. Closing a window transfers or parks its places.
2. Close programs normally. Exited panes disappear after 15 minutes. Dismissing
   an exited pane yourself gives up its place. The dashboard and
   `shellpuppet daemon status` show the deadline and number retained.
3. Run `shellpuppet daemon restart --reopen-dashboards`. For a PC restart,
   run `shellpuppet daemon stop --reopen-dashboards`, wait for completion,
   reboot, then run `shellpuppet daemon start`.
4. Launch each program again in any order. If all exited, `previous` is empty
   by design. The dashboard places are saved separately. For duplicate labels
   use the exact previous instance and session IDs described below.

Repeat `shellpuppet daemon prepare-restart` to renew for two hours from now.
Use `shellpuppet daemon prepare-restart --cancel` to discard extra reservations.
Preparation needs a running daemon and its client token. It reserves the latest
200 natural exits from then on, oldest evicted first. A refused stop leaves it
active. Expiry, cancellation or a crash loses the extra reservations.

### Restarting with live programs

Run `shellpuppet daemon restart --force` to record live profile sessions and
end them before restarting. A stop with `--hold` also requests a record.

To reopen the recorded dashboard windows, use
`shellpuppet daemon restart --force --reopen-dashboards`. The switch is also
accepted on `daemon stop`, including `daemon stop --force --hold --reopen-dashboards`.
The next start reopens the recorded windows empty, in creation order with the
same designation. An exact previous instance and session ID selects a place.
Otherwise the daemon checks live places, then ended places, trying a
compatible resume ID before a name in the same profile, agent and folder.
For ended places a chosen label is a last resort, and those of the outgoing
instance are tried before older ones. A profile default requires just one saved
place in that scope and instance. Generated suffixes do not count. Ties use
normal assignment.

**Dismiss** hides only that window's displayed names. The choice follows
each place across moves and restarts. Without the switch a clean stop saves
the layout and the next start opens no saved windows.

The private `dashboard-layout.json` in the ShellPuppet home can be read with
`shellpuppet dashboard layout --saved` while the daemon is stopped. The default
output omits private predecessor identity details, as the live layout does.
With `--json`, the owner also sees resume IDs, folders and agent identities.
The label origin stays private. Treat the output as sensitive.
This command does not start a daemon. Edit the JSON file between a completed
stop and start. Keep unique window IDs, order each window's `entries` array,
and set `newSessionsWindow` to one of those IDs (or null with zero windows).
Move a saved entry between windows or the `parked` array, preserving its
predecessor metadata. `restorePending` is the one-shot request to reopen the
saved arrangement. The daemon validates the record and consumes the request
before spawning windows. A hold prevents ordinary clients starting a daemon
during the edit. `daemon start` ends the hold explicitly.

From a granted session, run `shellpuppet previous --json`. For each entry
you want to restore, supply its profile, name, saved folder choice and known
resume id to `shellpuppet launch`. For example:

```sh
shellpuppet launch review --name chair --folder repo --resume-id thread-42
```

Omit `--name` when the saved name is null. A restart that cannot save a record
continues and reports the affected file in `--json` warnings or on stderr.
On a fresh home or after an unverified restart, `previous` exits with an error.
An empty list means the daemon successfully recorded zero live profile sessions.
An entry with a null resume id can be started fresh. Resume requires the
current profile to declare a resume template. Changing the configured command
or named folder changes the next launch.

For an explicit placement match, supply `--previous-session SESSION_ID
--previous-instance INSTANCE_ID` when using `launch`, from the previous
record's `sessionId` and `outgoingInstanceId` or the layout's pending entry.
The normal profile launch permission applies. With an already running session,
`dashboard add WINDOW SESSION --replace-previous OLD_ID --previous-instance OLD_INSTANCE`
fills an unresolved slot directly. Ambiguous matches use the ordinary new-session route.

For a recognised Claude Code process, the saved id follows the conversation
selected with `/resume`. If the daemon cannot verify the live id, including
for a Node-hosted Claude, it uses the last valid id reported by the session,
then the id supplied at launch. See the [agent profile reference](agent-profiles.md).
