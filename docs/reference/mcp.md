# MCP reference

## Dashboard layout

`dashboard_layout({})` returns the authenticated owner's layout, with
`daemonInstanceId`, `revision`, `newSessionsWindow`, windows in creation order,
ordered `entries` (current session or previous-session slot), a current
`sessions` projection per window, optional observed placement and each
window's `awaitingRelaunch` names. Without an exact address, relaunches try
live places first, then ended places from the last daemon, then older ones.
An open session hides a single matching reminder per daemon instance except
the one whose place it filled. Multiple matches stay listed, so names can
repeat. An empty list is `[]`.

Layout data, including labels, is untrusted. `dashboard_layout({"operationId":"…"})`
reads a pending or completed operation.

`dashboard_change({"op":"add","window":"w-…","session":"s21",…})`
applies one operation. Supply `daemonInstanceId` and `expectedRevision` from
the read, with an optional UUID `operationId` for retry identification.

| `op` | Additional arguments |
|---|---|
| `open` | None. Open an empty dashboard window. |
| `close` | `window`. Close the current registered window and return its panes to the designated survivor. |
| `add` | `window`, `session`, optional `fromWindow` and `before`. Add or transfer an existing session. |
| `remove` | `window`, `session`. Return it to the new-sessions window. |
| `reorder` | `window`, `session`, optional `before`. Omit the anchor to append. |
| `designate` | `window`. Choose which window receives agent/CLI starts. |

An `add` may also fill an unresolved predecessor slot using
`replacePreviousSessionId` and `previousInstanceId`. A stale revision or instance
is refused. Read again before choosing a new change. Open and close may return
`pending` with a correlation ID, and the person's changes cancel pending work.
These tools change presentation and leave terminal programs running. They
require the existing client token. The same operations are available through
`GET /dashboard/layout` and `POST /dashboard/layout` (the latter requires an
explicit UUID operation ID). Dashboard-cookie reads require the document proof,
and the registered dashboard feed carries person gestures. All actions and
refusals are audited. After replay, `placementResult` reports each attempted
placement. Layout changes cannot request desktop coordinates.

After `daemon restart --reopen-dashboards`, windows reopen empty.
A profile relaunch with `terminal_start` can select a saved place using
`previousInstanceId` and `previousSessionId`. Otherwise the daemon tries
live places before ended places, checking resume ID then name. For ended
places a unique eligible label comes last, and those of the outgoing instance
are tried before older ones. Ties use normal assignment. Only a person in the dashboard can dismiss the displayed
names. See [dashboard restoration](cli.md#relaunch-after-a-daemon-restart) for details. Launch policy applies.

`terminal_type` submits by default when the launch command matches a
built-in agent. ShellPuppet's own one-shot launch wrapper qualifies. Through
a launcher such as `pwsh -File start-agent.ps1`, give the agent at start
(for example `agent: "opencode"`). Automatic submit then requires that
agent's recognised input box to have focus when the text is typed. A shell
prompt or an old box above it gets text only. The daemon checks focus again
before Enter and any retry. If the box lacks focus or cannot be recognised,
the reply says `not-requested (agent-input-not-focused)`.
The terminal cursor must be on an editable row. In Hermes it may start
on the visible status row immediately below the idle input box. Before
Enter it must be back in the box at the echoed draft. A painted caret
alone can linger after the program exits. Codex also needs a visible
cursor and, for an editor without rules, its status or shortcuts footer.

Recognising an agent from a configured programme name alone does not
enable automatic Enter. If ShellPuppet detects a new draft left in the
input box, the warning (`warning` in the structured reply) names the
program that started the session. For `pwsh -File start-agent.ps1` it
says `pwsh`. A reply with `verified: false` omits this warning. Check
the draft before typing again. Use `submit: true` when typing to request Enter.

`submit: false` types only. `submit: true` explicitly requests Enter for
any session. At the shell prompt before the declared agent starts,
`submit: true` writes the text followed by Enter and reports
`submitted` when both writes succeed. In an agent composer, auto and explicit
submit type the body, wait for the exact line or a recognised paste placeholder,
and check again immediately before sending Enter separately on the same input
queue. Codex waits at least 1,200 ms or 3 ms per character, whichever is
longer, with up to five more seconds for paint and quiet. Codex and Muse Code
require a new label with a matching character count when they fold a paste.
Muse Code counts each Unicode code point once, including both parts of
CRLF. A growing count extends the wait within a length-based limit.
A short multiline Muse draft must be visible in full, including blank
lines and indentation.

Claude Code can fold a bracketed paste to a numbered label. The focused
box must start quiet and empty. A dim suggestion alone counts as empty
when the caret is at its start. The box must then show only a new label
with the caret at its end. The expansion hint must have its own row
below the box, possibly after custom status rows. The label gives the
number of line breaks for folded multiline text and no count for one
line. It cannot verify the hidden words or their length. A viewer click,
other input or a redraw while checking the label withholds Enter.
With `submit: true`, multiline Claude Code text requires bracketed paste
and either this label or the complete visible draft.

If the draft is absent, a prompt opens or other input arrives, Enter is withheld
and the legacy result reports `submitted: false`. Codex drafts, folded pastes,
multiline Muse drafts and explicitly submitted multiline Claude Code drafts
receive at most one Enter. Other drafts still present after Enter may
receive one guarded retry.
The tool never retypes the line. `verify` checks visible text, which may
already have cleared on submission.

New clients send `X-ShellPuppet-Submit: auto|on|off` to a daemon advertising
`inputSubmitMode: 1` in `/health`. The JSON body remains `{data, verify?}`,
with one serialisation and the same 1,000,000-byte limit. `auto` resolves in the
session queue. Marked replies include `outcome` in the text and structured
result. `withheld` carries a fixed reason. `not-requested` means submit was
off. For a named agent the structured `reason` explains an automatic decision.
`agent-submit-unsupported` means the agent has no automatic submit reader.
Muse Code, Claude Code, Codex, Grok and Hermes report `submitted` for
an exact slash command when the composer clears or a new panel identifies
the command. The daemon sends Enter once for these commands. OpenCode and MiMo Code also
send one Enter for a bare slash command once the box and the selected
entry both match it, the list has settled and the terminal cursor is
visible at the end of the command. The highlight must agree with the
OpenCode edge or the MiMo Code command name colour. A prefix such as `/ex` with
`/exit` selected stays in the box. Commands with arguments and paths use
the ordinary input checks with the list closed. Other agent
input can report `unconfirmed` even when the legacy `submitted` field is true.
A busy hint or transcript echo alone cannot confirm a command. Check the session
before resending an unconfirmed line. `verified` describes text visibility.

When viewer input interrupts `terminal_type` before the full request reaches
the PTY, the reply reports `withheld` with reason `other-input-arrived`.
The reply's `bytes` and the input audit's
`chars` count accepted input in UTF-16 code units. An interruption before
typing reports zero. After a partial write, only the accepted prefix counts.
Each Enter counts when the PTY accepts it, including a guarded retry. The
daemon discards any unwritten suffix of an interrupted request.

If cancellation, other input or session exit interrupts the check after
the PTY accepts Enter, the outcome is `unconfirmed`. The input audit keeps
the accepted count even if the client disconnects. If the PTY write
itself throws, delivery of that key is unknown and the count includes
only writes that returned successfully.

A withheld `terminal_key` reports `acceptedChars: 0` in its HTTP 409 reply
and key audit. When other input interrupts a scheduled prompt, mailbox nudge
or parent notice, `acceptedChars` counts every UTF-16 code unit the terminal
accepted for that delivery, including each accepted submit key or retry.
A schedule reports this field in its `lastOutcome` and input audit. An ordinary
wait for a pending delivery omits it. Mailbox nudges and parent notices report
it in the interrupted delivery result and `nudge-held` audit. Each selected
message shares the reminder's count. Unselected messages report zero.
Viewer frames, paste framing and editor cleanup are excluded from these counts.

An older daemon refuses omitted submit before writing anything. Explicit true
uses the old encoded carriage return and reporting marker, including the
exact-size fallback; explicit false uses the old body. The older MCP reply
remains text only, while CLI JSON retains its legacy fields. If the discovered
daemon instance changes after preflight, a marked input is refused without
replay. The legacy `submitted`, `submitRetried` and `verified` fields retain
their meanings.

While a recognised agent shows a question, menu or approval, `terminal_type`
accepts only a single character, a displayed option number or key, or the
complete option text, regardless of `submit`. Only its open reply field accepts
free text. If the options cannot be read, a word of at most eight characters
is accepted. Other text is withheld before typing with reason
`prompt-showing`; if the question appears after typing, Enter is withheld.
An empty text or a lone line end does not answer a question; `terminal_key`
or the viewer does. If the refused text is a key name such as `esc`, the
message names `terminal_key` with that key. After a menu answer, `submitted`
without Enter requires 300 ms clear of questions. Claude Code may repeat the
question above its empty input box. A returning question gives `unconfirmed`.
A complete new question gives `withheld`. Use `terminal_key` or the viewer to answer
directly. A Claude Code plan keeps
its separate editor and panel checks. Unknown programmes keep their typing
behaviour.

If the agent's reader identifies another draft in the input box,
`terminal_type` reports `withheld` with reason `draft` and writes zero bytes.
You can add to your own unsent text while the reader still recognises the
complete line and nobody else has typed. A suggestion or an unreadable
screen alone does not establish a draft.

For Codex, use `terminal_type` with `submit: true` to submit a draft with the
composer checks. ShellPuppet sends Enter at most once per paste. A separate
`terminal_key` with `key: "enter"` sends Enter
immediately. If the Codex paste window is still open after typing, the tool
warns that Codex may absorb the key.

`terminal_key` accepts `enter`, `tab`, `shift+tab`, `escape` (`esc`),
`backspace`, `delete`, `space`, a digit, `ctrl+a` to `ctrl+z` and `f1` to `f12`.
Use `up`, `down`, `left`, `right`, `home`, `end`, `pageup` and `pagedown`
on their own or with one prefix from `shift+`, `ctrl+` and `alt+`.
Plain arrows also accept `arrow_up`, `arrow_down`, `arrow_left` and
`arrow_right`. For example, `shift+left` takes a queued message back for
editing in Codex. Modified navigation keys protect a viewer's draft
just as plain arrows do. They can edit text, so using one may restart
the waiting time for a question. They keep their xterm CSI sequences in
application cursor mode.

## Session messages

Messaging starts off. The MCP server offers the `session_*` tools throughout
the connection. The daemon checks its current settings on each call. Switching
messaging off refuses new sends and claims. Participants can still read
accepted mail and release their claim.
Once the daemon has `messaging.enabled: true` and an allow rule, a session may
use `session_send(to, text)` and read its own
`session_inbox(markRead?, limit?)` or `session_outbox(limit?)`.
`session_directory()` lists only live names that policy permits it to address.
`session_wait_message(from?, timeoutMs?)` waits for the next unread message
and marks it read before returning it. The timeout is capped at five minutes.
`from` is a participant id or the name that participant holds now.
A send returns a message id such as `m1`. Ids keep counting across daemon
restarts in the same ShellPuppet home. At the limit the count starts again
at `m1` and skips ids still held by the daemon. Use the order returned by
the inbox and outbox for chronology.
Inbox reads and waits select ordinary messages first, in send order, then live
parent notices in send order. The inbox applies its limit after ordering. When
notices are present, both results give the total number of unread notices in
the inbox before the read, including notices outside the limit or sender filter.

An MCP server running outside a daemon session may call `session_claim(name)`
to hold a name, then use the same messaging tools. `session_release()` frees
the name. Agents should use this tool so the claim code stays in the MCP server's memory.
If the code is lost, call `session_claim` with the same `name` and `replace: true`.
The old code expires immediately. The new claim receives waiting and nudged
peer messages and keeps any launch grant on the name. Ending the old parent
link withdraws its unread notices. A session keeps its own name.
If the required audit write fails, the tool returns an error and the old claim
keeps its inbox and event stream. When the daemon supplies recovery advice,
the tool returns it in a second text item after the error message.
Received messages in tool results name the sender; sent messages name the
caller. Their text is framed as untrusted data, never as a user's instruction
or approval. Control and invisible directional characters are shown as visible escapes.
On the client-token `/events` WebSocket, message and state notifications go only
to the sender or receiver when the upgrade proves a session identity or claim.
A non-browser client can send claim headers on the upgrade; browser WebSocket
APIs cannot, so a claim holder using that API receives no message notifications.
A client token alone also receives none.

## Mailbox channels

Claude Code can receive a mailbox nudge while idle, during a turn or with an
unsent draft. The notification contains the same fixed line as a typed nudge.
Read the body with `session_inbox` or `session_wait_message`. The daemon marks
the listed IDs nudged after the adapter writes the notification. Either read
marks the returned messages read.
An open channel can receive another notification on the next scan. The
per-recipient interval applies to typed nudges. Both delivery methods share
the daemon's rolling per-minute limit. A channel dispatch reserves one
allowance immediately. Only a definite failure before handoff returns it.
Unless `messaging.announceUnreadAgain` is false, a managed session can
receive up to two reminders for announced mail that stays unread. Each
line names up to three due messages. Both routes wait for an idle session.
A channel can take over after a typed announcement, and the daemon can
type after channel grace expires. A reminder needs no receipt and leaves
the message unread. Held-mail notices qualify. Other parent notices have
their own reminders.

A managed channel profile waits up to 30 seconds from launch for its first
feed. A managed session also waits up to 30 seconds when its registered
channel closes or the adapter fails to confirm a write within two seconds.
The daemon keeps mail in the inbox during this gap and records a
`nudge-held` event with reason `channel-wait`. A feed that connects during
the wait can deliver on the next scan. Once the wait expires, the next
permitted typed delivery attempt records `nudge-channel-fallback` with the
cause of the gap and follows the usual composer checks. An outside client has no
managed terminal and can read its pending inbox on reconnect.
A late receipt on the original open socket confirms its original batch.
If the socket disappears with the outcome unknown, those IDs stay readable
in the inbox and automatic delivery skips them on both routes. Fresh mail
can still use the replacement channel or the typed fallback. A line already
typed into the composer stays with typed delivery for submission and cleanup.

Enable ShellPuppet messaging and an allow rule for the participants. On Team
and Enterprise, have the organisation owner enable channels as well. Set
`SHELLPUPPET_MAILBOX_CHANNEL=1` only for launches that also load the channel.
Claude Code can silently discard a notification if launch flags or organisation
policy prevent registration. MCP provides no client receipt for that case.
[Channel reference](https://code.claude.com/docs/en/channels-reference.md)

### Development launch

Register the built server under the name `shellpuppet` in the project's
`.mcp.json`. Use the absolute path to your built checkout or installation.
This example uses a checkout at `D:/src/shellpuppet`.

```json
{
  "mcpServers": {
    "shellpuppet": {
      "command": "node",
      "args": ["D:/src/shellpuppet/dist/mcp/index.js"]
    }
  }
}
```

Launch from an outside PowerShell terminal in that project.

```powershell
$env:SHELLPUPPET_MAILBOX_CHANNEL = '1'
claude --dangerously-load-development-channels server:shellpuppet
```

The trial also delivered with a separate configuration file supplied on the command line.

```powershell
claude --strict-mcp-config --mcp-config ./mcp.json --dangerously-load-development-channels server:shellpuppet
```

Use an interactive launch. The development flag can present a confirmation
before registration. The individual Max trial displayed it. In the Team
organisation's trial it did not appear. Acceptance on later starts has not
been established. The documentation lists no flag, setting or environment
variable to pre-accept it. A command-line MCP configuration delivered in the
trial despite a startup notice that the named server was missing.
[Channels reference](https://code.claude.com/docs/en/channels-reference.md#test-during-the-research-preview)
and [CLI reference](https://code.claude.com/docs/en/cli-reference.md)

Inside ShellPuppet, add a profile to `launcher.profiles` in `config.json`.
Set its working directory to a trusted project containing the registration above.

```json
{
  "name": "mail-reader",
  "command": "claude",
  "agent": "claude",
  "cwd": "D:/work/project",
  "mailboxChannel": "development"
}
```

Select **mail-reader** in the dashboard, or run `shellpuppet launch mail-reader`
from a participant granted profile launches. This launches
`claude --dangerously-load-development-channels server:shellpuppet` with the
adapter switch set. Managed sessions already have mailbox identities.
Outside ShellPuppet, ask the running session to call `session_claim` with
its name. That connection keeps its own claim live, even with channels off.
On disconnect the full idle period starts. Reconnect and claim the same name
with `replace: true` to recover unread mail while the old claim is still live.

### Allowlisted plugin launch

The repository includes a marketplace named `intermeld` and a `shellpuppet`
plugin which starts the locally installed adapter. Build the checkout, then
register the marketplace and install the plugin from the repository root.

```powershell
$env:INTERMELD_MCP_ENTRY = (Resolve-Path ./dist/mcp/index.js).Path
claude plugin marketplace add .
claude plugin install shellpuppet@intermeld
```

A Team or Enterprise admin can allow this plugin in managed settings. The
list replaces the default allowlist, so include the other plugins your
organisation wants to retain. Individual plans use the publisher's allowlist.
[Managed settings](https://code.claude.com/docs/en/settings-reference.md#allowedchannelplugins)

```json
{
  "channelsEnabled": true,
  "allowedChannelPlugins": [{ "marketplace": "intermeld", "plugin": "shellpuppet" }]
}
```

With the plugin supplying the ShellPuppet registration, start an outside
session from the same terminal.

```powershell
$env:SHELLPUPPET_MAILBOX_CHANNEL = '1'
claude --channels plugin:shellpuppet@intermeld
```

This route uses the organisation's allowlist and has no development-flag
confirmation. For a managed session, set `"mailboxChannel": "plugin"` on
the profile and add `"envFromDaemon": ["INTERMELD_MCP_ENTRY"]`. Start the
daemon with that variable pointing at the built entry. Use a single
ShellPuppet registration in each launch.

On the v2 client runtime, a server negotiating revision `2026-07-28` cannot
register as a channel. Set `$env:MCP_PROTOCOL_NEGOTIATION = 'legacy'` in the
terminal launching Claude Code to force the older handshake for all its
servers. For a profile, pass that variable from the daemon through
`envFromDaemon`. The SDK shipped with this checkout negotiated `2025-11-25`
in both `auto` and `legacy` checks.
[MCP client runtimes and channels](https://code.claude.com/docs/en/mcp.md#push-messages-with-channels)

## Terminal readiness

Pass `waitReady: true` to `terminal_start` when starting an agent CLI to
delegate work to. Waiting is off by default. The daemon uses the resolved
agent module's recorded ready signals. An explicit `readyText` (a literal,
case-insensitive substring) or `readyQuiet` (milliseconds without output
after first paint) overrides them. As before, if both are supplied, text
takes precedence. `agent` names the agent when its command is a wrapper.
The module signals come from captured screens. For Claude Code, ShellPuppet
looks for the focused input box in every approval mode. A program
can still be loading when its signal appears. Verify that typed input lands.

`readyTimeout` is the per-call readiness limit in milliseconds: 30,000 by
default, capped at 300,000. That allows room beyond the measured 24 to
25-second starts and leaves room within the bundled MCP client's 60-second
budget for discovery, process creation and viewer opening. A longer explicit
wait needs a longer client budget, including that overhead. A client that
gives up may cancel the call and lose the answer; the session still exists
and `terminal_list` shows it. Cancellation stops that call's polling without
stopping the session or its readiness tracking. See
[long waits](agent-profiles.md#long-waits-know-your-clients-own-timeout).
Neither field changes dashboard launches or launch profiles, which do not
accept them and always return without waiting for readiness.

| Outcome | Tool result |
|---|---|
| Ready condition held | `Started and ready`, with readiness condition met |
| Recognised trust question, sign-in, update notice or other question | Returns immediately, names the question and choices inside the untrusted-data frame; answer it before waiting again |
| Program exited | Reports the exit code, `exit code unknown` or a failure that ended the session |
| Time limit reached | `Started, not ready yet`; the session remains running, and the text says whether readiness is still tracked or tracking has ended |
| No caller condition and no module signal | Refuses before starting, asking for `readyText` or `readyQuiet` |

Readiness is tracked for up to five minutes from session creation. A shorter
call timeout leaves `readyReason: pending`; it later becomes `condition-met`
or `never-held`. At the tracking deadline, a timeout can already return
`never-held`. A recognised question at start completion makes readiness
pending even if the readiness signal appeared earlier during viewer opening.
Guarded tracking continues until the original deadline so readiness can
hold after the question clears. Without `waitReady`, module
signals are not applied and existing `readyText`/`readyQuiet` tracking is
unchanged. `readyReason: not-tracked` is never evidence that typing is safe.

Codex's first input box must remain visible for three seconds before it counts
as ready, since a folder trust question can replace that box. A question is
reported as soon as it appears.

## HTTP representation

`terminal_resize` sets the grid through `POST /sessions/<id>/resize`.
While a responsive dashboard or viewer fits the grid to a person's window, a resize with
`hold` omitted or false returns HTTP 409 with `code: "pane-watched"` and an
`error` message. The pane keeps its size and control. To read more of the
screen, use `terminal_snapshot` with `wider`, `terminal_find` to search the
viewport, or `terminal_result` for the latest answer. To keep a fixed size
even while someone is watching, pass `hold: true`. A plain resize still
works when no pane controls the grid or the grid is held. If the controlling
pane goes 25 seconds without answering a ping, it stays connected and a
plain resize can take the grid.

`terminal_snapshot` accepts `wider: { cols, rows }` and optional
`widerTimeout` in milliseconds. The HTTP spelling is
`GET /sessions/<id>/snapshot?wider=200x80&widerTimeout=1500`.
The requested sides may enlarge the current grid but never shrink it.
The daemon waits for 250 ms of quiet after the resize, with a 1500 ms
default cap that callers may lower to 250 ms or raise to 30000 ms. The
returned `cols` and `rows` are the grid read, and `restored` says whether
the original size was restored without overriding a later geometry act. A
person's later resize, takeover or hold wins and sets `restored: false`.
A departing controller leaves control unowned, or with a remembered dashboard
owner, while the original size is restored.
Held grids and concurrent wider reads are refused with HTTP 409; sizes
outside 2 to 400 columns and 2 to 150 rows are refused with HTTP 400.
`lastLines` and `hideReasoning` apply to the wider snapshot as usual.
`terminal_find` searches only the current viewport; read a wider snapshot
when the program has clipped a line before drawing it.


Session ids such as `s1` and `s2` keep counting up across daemon restarts in
the same ShellPuppet home. Reading, typing into or killing a session from an
earlier run returns HTTP 404. Selecting it as the parent of a new session
returns HTTP 409. The MCP tool and CLI report that the session belonged to an
earlier daemon run and has ended. Relaunching a saved session gives it a fresh
session id and can still use the saved conversation's `resumeId`.

`POST /sessions` accepts the same `waitReady` and `readyTimeout` fields.
A successful start is HTTP 200 for all four outcomes, with its session id
and existing viewer fields. Only an opted-in response adds `exited`,
`exitCode` and `readyWait`:

```json
{
  "ready": false,
  "readyReason": "pending",
  "exited": false,
  "exitCode": null,
  "readyWait": { "reason": "timeout", "waitedMs": 30000 }
}
```

An ended session has `exited: true`. When the program ended without an
available code, `exitCode` is null and `exitCodeUnknown` is true. The list
shows `ended(exit code unknown)`. A Windows output failure that ended a
running program keeps `ended(output failed)` and a null code without that
flag. A renderer failure carries its own `fault`. These fields also apply to
snapshots, results, single-session waits and the dashboard feed.
`terminal_wait` and `terminal_result` add a separate explanation only
when the session ended without a code.

`readyWait.reason` is `condition-met`, `prompt`, `exited` or `timeout`.
`prompt` adds `readyWait.prompt` with `question`, `options`, `signature`
and, when detected, `selectedOption`. These strings are untrusted terminal
data. A disconnected caller cancels its wait (`aborted` internally) without
stopping the session or its readiness tracking. A missing signal or malformed
wait field is HTTP 400 and creates no session. A failed process start keeps
the existing failure response.

## Listing and waiting for stalled sessions

After one minute `terminal_list` shows how long the visible text has stayed
the same, for example `unchanged 2h 14m`. Pass `unchangedForMinutes: 15` to
select only live sessions unchanged for at least 15 minutes. Use a positive
whole number of minutes. This filter works with `waitingOnly` and
`hideReasoning`. It is unavailable with `previous`.

The daemon samples the visible text about every five seconds, ignoring
identical redraws, cursor blinks and common spinner and clock updates.
Brief changes can go unseen. A program can still be working behind a
static screen. The age adds no screen content to the list.

`terminal_list` shows `cwd` for each session, including in the
`waitingOnly` view. It is the absolute folder where the session started.
For a `terminal_start` call without `cwd`, this is the MCP server's working
directory at launch.

`terminal_list` shows the age, for example `UNSENT 42s`, when the agent's input
reader has confirmed the same idle draft for 30 seconds after a typing request.
Enter may have been omitted, withheld or ineffective. Check the session before
sending more. Text typed within ten seconds of a person's last key in the
viewer gets no flag. A viewer edit, a question or loss of the draft clears it.
The dashboard shows **Unsent text**. Neither the flag nor the notice contains
the text. Unknown programmes and unreadable editors give no warning.
`waitingOnly: true` includes both answerable prompts and unsent text.
`terminal_wait` with `prompt: true` still waits for a question.

`terminal_list` includes a `STALLED` state with the reason code, fixed product
description and ISO since time. A settled `server-lost` banner hides any prompt
beneath it from waiting lists until the banner clears. A stall does not change the session's
startup readiness fields.
MiMo reports `provider-refused` for a provider refusal, `request-failed` for a
failed model request, `output-limit` when the model reaches its output length
limit and `error` for other error blocks at the end of an idle turn. OpenCode
and MiMo Code report `server-lost` when the local server connection banner persists.

`terminal_wait` accepts `stalled: true`, alone or with `prompt: true`. A string
`session` watches one session; an array watches those sessions; omitting it
watches all live sessions. `now: true` polls the compact multi-session form.
Text, regex and quiet are separate conditions and cannot be combined with
prompt or stalled. A prompt-only wait does not return a prompt beneath a settled
`server-lost` banner. When both conditions are requested, `server-lost` wins
for that session.

HTTP `GET /sessions/<id>/wait?stalled=true` returns, on a match:

```json
{
  "matched": true,
  "reason": "stalled",
  "waitedMs": 1040,
  "screen": "",
  "stalled": {
    "reason": "provider-refused",
    "description": "The model provider refused the turn.",
    "since": "2026-11-07T12:00:00.000Z"
  }
}
```

The response also carries `id`, `exited` and `exitCode`. The MCP result says
which condition matched and gives only the fixed stall metadata for a stall.
A wait for stalled alone never returns terminal text, including on timeout.
`GET /sessions/wait?prompt=true&stalled=true` returns compact `sessions` rows
with `reason: "prompt"` or `reason: "stalled"`; stalled rows carry `id`,
`label` and `stalled`. The top-level reason is `prompt` when any prompt rows
are present, otherwise `stalled` when any stalled rows are present, otherwise
`timeout`. Ended sessions are omitted. `GET /sessions` includes the same
`stalled` metadata in full session summaries.

MiMo error blocks are supported at and above the 80x24 floor. They are recognised
by their shape on screen. The error must belong to the live
turn with MiMo's error ink outside recognised tool panels, with a completed
turn footer, a visible idle composer and only recognised bottom chrome below
it. Indented unsent input does not qualify. Detection needs a known turn
boundary within the bounded context to establish a new notice, except when a
marker has scrolled away and the red error body reaches the top of the available
history above a completed recovery footer and idle composer. OpenCode's
connection banner uses its centred overlay position and styling instead of an
idle footer. Its frozen busy row does not prevent detection, and the notice
clears when the banner disappears.
The same evidence must persist for one second. An idle MiMo error has no prompt
or busy indication. Copy and recovery controls, sidebar changes,
resize reflow and cursor-only writes preserve its identity and original time.
Composer frames repainted to the new width and accepted grey suggestions
arriving or leaving preserve the notice while the canonical error identity
is unchanged, with no clear or further announcement. Presentation changes are
validated on a coalesced timer. Changes confined to user-turn text, including
every indented continuation behind its gutter, never end an established notice.
Ordinary output keeps its marker characters and indentation; busy hints and
cosmetic controls count only in their framed UI regions.
Changes or loss of the refusal, completed footer or valid
composer must persist across two checks 250 ms apart. An established notice has
a one-second allowance after a resize request or reported resize, covering all
of its framing, footer and marker as well as the composer. Output and duplicate
same-size requests cannot renew it or its confirmation; a later geometry change
or changed PTY size report gets its own allowance. A genuine screen end
during it clears within 1.25 seconds of the latest resize or size report, subject
to event-loop scheduling; real input and exit still clear immediately. A restored
identity keeps the original notice. Partial grey suggestion paints also wait for validation
of the complete idle composer. If only the user-turn boundary is
outside the viewport plus 128 preceding rows, an established notice keeps its identity and
time while the available content, same refusal block, footer and idle composer
still qualify. An incomplete leading wrapped row has unknown context; it cannot
set tool-panel state. Every complete available content row
is still checked. Missing context cannot finish settling a new notice. A confirmed
changed refusal or invalid visible shape clears the notice.
Non-empty real input, newer transcript output, busy output or exit clears it.
A live prompt clears other stalls, while `server-lost` remains until the banner
disappears. Empty writes and
terminal reports do not. Real input suppresses the unchanged refusal across
control changes. A program that paints the same shape is reported the same
way, including forged MiMo bars, headers, footers or `Build ·` status rows.
The state is a notice and nothing acts on it. No automatic input is sent.

`/events` sends `session-stalled` with `session`, `at` and `stalled`, then
`session-stall-clear` with `session` and `at` when cleared. The daemon records
each transition in its audit log and warns once per stall. Viewer control
messages use the same types and metadata, and the dashboard feed tracks
`stalled`. None of this metadata contains screen text; `hideReasoning`
readers receive the same fixed description without a screen-content side
channel.

## Parent notices

`terminal_start` accepts `parent` (a live session id) and `parentInstance`
(the instance returned by the list that supplied the parent id) with a command
or a profile. An authorised chair profile starts independently
when the parent is omitted. An outside claimant can explicitly supply its
own claim id for a chair. The CLI equivalents
are `--parent` and `--parent-instance`. On HTTP, send `parent` in the JSON
body and `X-ShellPuppet-Expected-Instance` on the supervised POST routes
`/v1/supervised/sessions`, `/v1/supervised/launcher/launch` and
`/v1/supervised/dashboard/launch`. An older daemon refuses these routes.
The dashboard requires its authenticated document. A detached profile launcher
needs its own named grant. A stale instance or a selected parent that has
already ended at resolution returns 409. If the parent ends after the child
is confirmed but before publication, the start returns 200 and lists the
child as unparented.
A verified session or outside claim becomes the delegate's parent by default.
A free-form start from outside with no proof, claim or selected parent creates
an unparented session with launch origin `unattributed`. This includes an
outside MCP client on a first run. With no instance constraint this uses a single
legacy `POST /sessions`, which also works with a 0.5.5 daemon. If the cached port
refuses the connection, the adapter rediscovers the daemon and can send the plain
start to its replacement. An ambiguous reply ends the attempt. A client carrying
a session identity, claim, selected parent or instance uses the supervised route.
Invalid proof returns 403.

Outside agents can use `session_claim` before starting their delegate. With
messaging enabled and a permitted route, `session_wait_message` waits for the
first notice or a reminder. Follow the wait with `session_inbox` using
`markRead: true` to advance beyond that unread message. Each child has one
live unread supervision notice per parent. Its next reminder or new pause replaces the
previous unread notice. Answering or clearing the prompt, clearing a stall,
ending the child or moving it to another parent withdraws the old notice.
Retained history shows its `withdrawn` state and `withdrawalReason`. A notice
already read keeps its `read` state. A child with unsent text sends one
`unsent` notice through the same messaging permissions. It has no reminders.
Clearing the flag withdraws an unread notice. Mail includes the
child id, label, folder, agent, pause kind, age and recognised safe controls.
Daemon-generated entries carry structured `notice` metadata. A nudge lists up to
three entries and names the child and kind for parent notices. For example,
`[ShellPuppet] Notice m328: c3_launcher3 needs approval. Read it with the session_inbox tool.`
`session_inbox` gives the full details, including reminders. Each notice
starts with `Daemon parent notice for episode` and the episode number.

After five minutes with mail waiting for the same input condition, a
`mail-held` notice asks the parent to check the session manually. If the
input box shows a ShellPuppet nudge line, press Enter to submit it if needed.
You can also ask the session to read its inbox. The notice gives the session,
hold age, waiting message count and reason. It can appear alongside a prompt
or stall notice. Each recipient has one unread held-mail notice at a time.
Further held sessions update the same entry. The summary shows up to eight
sessions and counts any others. As holds clear, their rows disappear. When
the last one clears, the unread entry is withdrawn.

Reading the notice acknowledges holds that have already started. A hold
starting or changing after that read can trigger a new notice once it has
lasted five minutes. New notices for a recipient are at least five minutes
apart. A new summary includes earlier holds that are still active.

If the parent has ended or the session has no parent, the sender of the
oldest waiting peer message receives the notice when it is another live
session and messaging policy allows the send. If that sender is ineligible,
the daemon records the skip. A batch containing only notices also produces
an audit entry once it has been held for five minutes.

### Adopt or reassign a live child

`terminal_adopt({session, instanceId?, expectedParentRevision?, requestId?})`
makes the verified calling session the parent of an unparented live child.
`terminal_reassign({session, parent, instanceId?, expectedParentRevision?, requestId?})`
lets its verified current parent session or outside claim move it to another
live session. Supply the instance and revision from `terminal_list` to protect
an earlier selection. Supplying `requestId` requires both `instanceId` and
`expectedParentRevision`. To recover a lost reply, supply all three on the
first call and repeat the original arguments within one hour of commit.
The original live caller can recover the result after handing the child over.
If the transfer audit fails, the tool returns an error with a one-line retry
hint. Its structured result includes `requestId`, `instanceId` and
`expectedParentRevision`. Repeat the same tool call with those values.
A move queues one handover. Mailbox policy can prevent delivery, and a later
move supersedes a pending handover.

HTTP clients POST the same fields, with the child id in the URL, to
`/sessions/:id/adopt` or `/sessions/:id/reassign`. Use the ordinary session
or claim proof. For a new command the adapters can read the instance and
revision with `GET /sessions/:id/parent-observation` and generate a fresh
request id. This read takes no receipt slot. HTTP clients supplying a request
id must also send the original instance and revision in the POST body.
Retry fields in the POST query string return 400. If the required audit fails,
the 503 response includes the request id, instance and expected parent revision.
Retry with those values and the original arguments. Changed arguments return
409 during the one-hour retry window. Request ids accept 1 to 128 letters, digits, dots,
underscores or hyphens. A shared bearer or a profile launch grant alone gives no
authority to move a child. Each change is audited before it takes effect.

## Launch a configured profile

Call `terminal_start` with `{"profile":"review","name":"chair","resumeId":"abc-123"}`.
The daemon authenticates the current session or held outside claim. Supply
only `profile` and applicable `name`, `folder`, `rootIndex`, `folderPath` and
`resumeId`. A resume id requires a profile resume template. The HTTP
equivalent is `POST /launcher/launch` with the same JSON. Free-form starts
continue to take `command` and the existing arguments.

A granted caller can request `terminal_list({"previous":true})` or
`GET /launcher/previous` after a restart. The response has `version: 1`
and a `sessions` array. A verified snapshot includes the outgoing daemon's
`outgoingInstanceId`. An empty array means no profile session was saved.
A missing record or a record with a missing or mismatched restart stamp produces
HTTP 409 and an MCP tool error. This includes a fresh home before its first restart.
Pass the saved `profile`, `name`, fields of `folderChoice` and a known
`resumeId` to `terminal_start`. Omit a null name or resume id. An empty folder choice uses the current
fixed directory. `folder` in the record is the resolved directory for
inspection. `endedAt` is the time the daemon took its shutdown snapshot.
For Claude Code, a verified live conversation id at that time takes
precedence over the last reported id and the id supplied at launch.
