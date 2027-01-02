# Agent CLI profiles

How the agent CLIs ShellPuppet is used with behave under it: how long each
takes to start, what to wait for before typing, what each asks on first use,
what each shows while it thinks, recipes and the manual smoke checklist.
Timings are machine- and network-dependent: treat them as floors for your
timeout budgets rather than guarantees.

## The one rule

**First paint is not readiness, and a blank screen is not failure.** Some CLIs
below emit *nothing* for tens of seconds while they boot, and any of them can
be slower on a loaded machine. The single biggest
source of false failures in these measurements was snapshotting too early and
concluding the app was broken. Wait on output-only text with a generous
timeout; when a screen stays blank past budget, check the process tree before
concluding anything.

## Measured profiles

Two different numbers matter, and conflating them is how you reach a wrong
conclusion. **First output** is when anything visible first appears.
**Ready** in the table records the first sign of an input box during the
timing runs. It is not a measured guarantee that every start-up frame has passed
or that input will land. A trust question or self-restart can still block
input; the end-to-end checks below separately record verified typing.

Measured 2026-10-29 (Windows 11, Node 22.22.2) through ShellPuppet itself, on a
workstation with other work running. Each CLI was started from a fresh, empty
folder under the default clean session environment, with the variables listed
for it in `agents.passEnv`, and timed from asking for the session: two runs or
more each, shown as a range. Where a first-use question came first, the
table gives its time instead. After answering, wait for the readiness signal and
verify that typed input lands.
Muse Code 1.4.14 was observed on 2026-11-02; its first output time was not
recorded.

| CLI | First output | Ready, or first question | Notes |
|---|---|---|---|
| Claude Code 2.1.312 | **1.8 to 3.3 s** | ready at **2.1 to 2.8 s** | Loads the MCP servers configured for it as it starts. Its footer reads `? for shortcuts` in the default mode and names the mode otherwise. |
| Codex 0.165.0 | **0.5 to 0.6 s** | ready at **0.5 to 0.6 s** | The fastest to a usable composer. |
| Muse Code 1.4.14 | not measured | ready in about **5 to 25 s** | Wait for its composer below `Voice input (Alt+V to start)`. The submitting Enter can be swallowed on every turn; if the prompt remains in the composer, press Enter again. |
| Antigravity 1.4.10 | **1.4 s** | trust question at **1.4 to 3.6 s** | Asks for trust on first use in a folder. |
| Qoder CLI 1.1.81 | **22 to 23 s** | ready at **24 s** | Paints nothing for over 20 seconds while it loads the MCP servers configured for it, and input typed while it settles is **silently discarded**. In-TUI suggestion panels can steal focus after tasks; `escape` resets. |
| OpenCode 2.0.26 | **0.6 to 5.7 s** | ready at **7 to 12 s** | Showed an update notice beside its composer on both runs. |
| MiMo Code 0.1.16 | **6.2 to 6.4 s** | trust question at **6.2 to 6.4 s** | Asks for trust on first use in a folder. |
| Grok 1.0.70 | **1.2 to 1.3 s** | ready at **1.2 to 1.3 s** | Wait on its input box: the `Shift+Tab` hint under it is not always drawn, and runs that waited on the hint did not all see it. |
| Goose 1.41.0 | **0.4 s** | not reached | Stopped at a configuration error about its provider key and keyring on the measuring machine, where Goose is not set up. Run `goose configure` first; a key it reads from its environment has to be passed in (it has no agent signature yet, so through config `envNames` and `terminal_start`'s `envNames`). In July, configured, it painted nothing for about 29 s while starting its MCP extension fleet of 89 processes; budget 90 to 150 s cold. |

Gemini CLI is not installed on the measuring machine. In July, at
version 0.52, it printed an update banner at once, then auto-updated and
restarted itself mid-session, and then failed authentication on the test
account, as described below.

**Timings are not stable across machines or runs.** OpenCode's first output
ranged from under a second to nearly six between two runs here. Budget
generously: a wrongly low timeout is indistinguishable from a hard failure.

### Verified end-to-end through ShellPuppet (2026-07-31)

Each of the four CLIs measured then (Qoder, Grok, Gemini CLI and Goose) was
driven by ShellPuppet's own CLI through start, wait, snapshot, arrow keys,
verified typing and tree-kill:

- **Arrow-key navigation confirmed objectively**: in Qoder the
  `❯` marker moved 1 → 2 and back; in Gemini the `●` marker walked 1 → 2 → 3
  and back. Asserted by regex against the rendered screen.
- **`type --verify` succeeded on all four**, including into Qoder and Goose
  once their load windows had settled.
- **Tree-kill is decisive.** Goose's fleet was enumerated before killing:
  **90 processes alive before, 0 after.** Qoder, Gemini and Grok left no
  survivors either.
- `goose --version` through the daemon-side shell wrap printed `1.41.0` and
  exited 0, so the direct-ConPTY-spawn hang class is handled.

### End-to-end micro-task through the MCP tools (2026-07-31)

Checklist item 7, driven the way real use looks: **Claude Code → MCP `terminal_*`
tools → Qoder CLI**, with a human watching the browser viewer live.

Task: read a 12-line JSONL audit sample, write a dependency-free Node
summariser, run it, report the counts. Qoder (v1.1.10, GLM-5.2) completed it
in roughly two and a half minutes of wall clock, asking permission for the
file write and the `node` run; both were approved with `terminal_key enter`.
Its answer was verified independently against the fixture: 12 events, with
`cli: 4`, `mcp:claude: 5` and `viewer: 3`. So the run was *correct* rather than
merely plausible. The whole session appears in `audit.log` attributed to
`mcp:claude-code`.

Timings for this run: trust prompt at ~4 s, usable prompt **~26 s** after
trusting (23 MCP servers, 14 skills loaded), first agent output ~5 s after
submitting, task complete ~90 s later.

**`type --verify` reads typed text the way an input box wraps it.** A
234-character prompt wrapped across two rows in Qoder's input box, and the
40-character needle straddled the line break. OpenCode draws a border down
its input box and, on a wide screen, a side panel on the same rows; Grok draws
a border on both sides. A comparison that counted any of these would report
`false` for text that had landed perfectly, and an agent trusting that
`false` would retype and **duplicate its input**. OpenCode also draws a long
line only once it has worked through every keystroke: measured at about 7 ms a
character, so a 300-character prompt appears about 2.2 s after it is typed.
Verify allows longer the longer the text.

Two behaviours worth knowing, neither a fault:

- **Long prompts may still need `escape` before retrying.** Wrapping does not
  upset `--verify`, but genuine swallowed-input windows are real (see the
  Qoder row above).
- **A connected browser viewer writes into the PTY on its own.** xterm.js
  answers terminal capability queries (device attributes, cursor position)
  and reports focus to a program that asks for it, and those replies travel
  back through the viewer socket. The daemon passes them to the program and
  files them in `audit.log` as `viewer` `report` entries with their kind, not
  as `input`, so they leave the "last input" indicator alone. Expect a few at
  connect time, one set per connected viewer. On Windows, where ShellPuppet
  uses its bundled console host, the daemon answers the capability queries
  itself, once and with or without a viewer, and writes no `report` entry for
  them. The viewer then sends only focus, mouse and colour reports.

### Gemini CLI authentication is account-dependent

On the test account Gemini reached its auth screen and reported:

> *"This client is no longer supported for Gemini Code Assist for individuals.
> To continue using Gemini, please migrate to the Antigravity suite of
> products."*

This is a Google product change affecting that account, **not** a ShellPuppet
fault: the TUI renders and responds to keystrokes normally right up to that
screen. On such an account Gemini cannot complete the checklist until it is
migrated, or an API-key / Vertex AI path is configured.

## Readiness and idleness regexes (use these, do not invent them)

Driving an agent CLI needs two different signals, and neither is `quiet`:
an agent that is thinking still paints spinners and streaming output.

- **Readiness** means the program has drawn its input box or shown a recorded signal.
- **Idleness** means the agent has stopped working and wants input again or is
  waiting for you to answer a permission prompt.

Hand-rolling these per session is the most repetitive part of driving an
agent, and getting them wrong is how a prompt gets typed into a loading TUI
and silently discarded. Start from this table.
The implemented module signals are pinned to captured screens, mostly
finished-turn screens. A program may still be starting when its signal
appears. A footer may also appear in help, loading or question screens.
Recognised questions block readiness when you opt in to waiting.
Verify typed input after the condition holds.

For an agent CLI with a signature, `terminal_result` says when a turn has
finished; the table is for knowing when to type, and what blocks it. The
daemon's prompt detection flags these questions in the viewer and through
`terminal_wait`'s `prompt`. Each one quoted was seen on the CLI's own screen,
and each is pinned by a test of the detection from a captured screen, except
Antigravity's: its permission questions are numbered choosers of the shape the
detection reads, with no captured screen in the tests yet. A question
described rather than quoted has not been captured.

| CLI | Ready (wait after start) | In a folder it does not trust yet | Blocked on permission |
|---|---|---|---|
| Claude Code | its focused `❯` input box between two rules, with or without colour | `Is this a project you created or one you trust?` | not yet captured |
| Codex | `Ask Codex` | not seen | `Would you like to run the following command?` |
| Muse Code | `Voice input (Alt+V to start)` above the `❯` composer | `Do you trust this workspace?` | `Would you like to run the following command?` with `Stage 1/1` or another stage count |
| Antigravity | `? for shortcuts` | a trust question | `Run this command?`, `Accept this file edit?`, `Allow creation of this file?` |
| Qoder CLI | `Type your message` | `Do you trust the files in this folder?` | `Allow this command to run?`, under `Permission Required` |
| OpenCode | `ctrl+p` | not seen | `△ Permission required` |
| MiMo Code | `ctrl+p` | `Is this a project you created or one you trust?` | `△ Permission required` |
| Grok | its input box, `│ >` | `Do you trust the contents of this directory?` | a chooser whose choices include `Yes, proceed` |
| Goose | `( O)>` | not seen | not yet captured |
| Gemini CLI | `Type your message` (July, 0.52) | a trust question (July) | not yet captured |

In the timing runs above, Antigravity and MiMo Code asked in a fresh folder
and Claude Code, Qoder and Grok did not, so a trust they hold for a parent
folder may carry over.

Antigravity 1.6.1 draws its folder trust question with two aligned choices,
a `>` pointer and navigation and confirmation keys below. Moving the pointer
preserves the waiting time and the parent notice.
Antigravity's other permission questions are numbered choosers, as are Codex's,
Qoder's and Grok's; OpenCode and MiMo Code draw a bordered permission dialog
that the daemon recognises by its title. Their question menu is recognised by
its `↑↓ select  enter submit  esc dismiss` footer and `Type your own answer`
choice. Four supplied answers put the custom answer on row five of the list.
When the footer falls below the viewport, the question and at least two
consecutive numbered choices must be visible, with exactly one choice
highlighted. The options or their descriptions must reach the bottom row.
The measured orange and dark blue gutters frame a `Questions` heading.
The violet gutter frames the question directly. The clipped rule checks the
panel's default colours. A fitting menu can also be read in other themes.
Earlier transcript and idle chrome can remain above a clipped menu. Live busy
chrome prevents detection. Only visible choices are reported.
On a permission dialog, the focused button takes the gutter's colour as its
background. A unique highlight places a selection marker before its label.
Every session runs
every module's prompt shapes and dialogs in the existing detection order,
including a known agent session forwarding a child program's prompt. Input,
resize, settling and reading still follow the session's own resolved module.

**Empty composer.** Claude Code, Codex, Qoder CLI and Muse Code can tell an
empty composer from a draft. Empty means a bare composer, or that module's
exact placeholder drawn in the placeholder's own ink: Claude Code's
`Try "write a test for <filepath>"` in dim ink, Codex's
`Ask Codex to do anything` in dim ink, Qoder CLI's
`Type your message or @path/to/file` in grey (`#95958f`), and Muse Code's
`Start a message with ! to run a shell command yourself` in grey (`#676c74`).
The same words in any other ink are a draft. For Codex, Qoder CLI and Muse
Code, any other words are a draft too, including words drawn in the
placeholder's ink. Claude Code also offers a suggested next prompt in that
same dim ink, so a Claude Code composer whose words are all dim counts as
empty; words in typed ink are a draft. Custom status lines do not affect Claude
Code mail delivery, except that a status line row that copies one of Claude
Code's own footer rows exactly may hold mail until the session reads its inbox.
Claude Code, Qoder CLI and Muse Code read a draft that continues on later rows
and stop at the frame. Codex 0.174.0
draws full-width grey rules above and below its input box. For plain text,
typing with submit checks the entire box and the cursor on its last row.
Drafts whose first non-whitespace character is `/` use the ordinary composer
checks in both Codex layouts. A long plain-text paste can appear as
a single coloured placeholder giving its character count. ShellPuppet waits
for the new placeholder to settle and sends Enter once. The older unframed
composer ends at its shortcuts hint or model status. Before sending Enter
for a known line, ShellPuppet checks that every
Codex composer row spells that line at the current input width. Codex can
treat an early Enter as a pasted line break. ShellPuppet waits at least
1,200 ms after typing mail, a scheduled prompt or direct input before sending
the submit key. It checks the draft again on the current screen at that point.
Codex 0.171.0 leaves two cells for the prompt and one at the right edge. A Windows drive
prefix or a directory ending in a slash can finish a row when the next piece
would overflow. Without an expected line, continuation text leaves the reader
waiting. Mailbox delivery needs 1,500 ms of quiet in the empty composer during
a running turn. A prompt, dialog or settled stall holds the message.

Grok's square framed input box can have a blank status row and a release
channel at the right of its footer. After a turn, the shortcut hints share
that footer row. At start-up the channel can appear alone or beside the build
version. At some widths the welcome panel starts five spaces in, just like
an unfinished answer. In that layout ShellPuppet checks the panel borders,
shortcuts and footer. The gaps between the panel and the sides of the input
frame must agree to within one cell. Delivery requires a visible cursor at
the start of the empty input. When the welcome menu takes focus, Grok Build
2.0.25 hides the cursor and shows `Type a message…` in the box.

The start-up tip can wrap onto a second row. Its wording and punctuation
do not affect delivery to an idle editor. As text appears, Grok can hide
the welcome panel and leave the tip and channel in place. The send keys
can also replace the channel and the right bar can move one cell inwards.
For mail and scheduled prompts, ShellPuppet checks the exact line and the
cursor at its end before sending Enter. For directly typed prose in Grok,
OpenCode and Qoder, it compares every row after removing the frame and
continuation indent. A word break can hide a single space.

If the top has scrolled out of the box, every visible character must agree
with the end of the text and the cursor must follow it. This needs a quiet,
empty box before typing. In Grok the prompt marker can stay on the first
visible row. The reader checks for an upwards marker or a scroll bar that
starts below the top and reaches the bottom of the input.

In Grok, OpenCode, MiMo Code and Qoder, an editor that fills the available
height can also explain a missing prefix. Only recognised controls and status
rows count towards that height. Otherwise ShellPuppet wraps the entire text
at the editor width. At least five rows and 200 visible characters must
match the final rows of that wrap, including every break. OpenCode and MiMo
Code can measure a word together with the space or punctuation that ends it,
so a word can move down although its letters would still fit. ShellPuppet
accepts either layout for these two, applied to the whole text. Without this
evidence ShellPuppet leaves the text in the box and withholds Enter.
Fully visible text keeps the editor's usual retry behaviour. A scrolled
draft or a paste label can authorise only one Enter.

On Windows, Grok drops emoji above U+FFFF, such as U+1F337, as they are typed
into its input box. The box then differs from the text that was sent, so
ShellPuppet withholds Enter. Emoji up to U+FFFF, such as U+2705, arrive.

A visible turn needs its own completion row. A timed cancellation in Grok
2.0.25 closes the turn for input. A live spinner or cancel control still
signals work in progress. Status and notice rows outside
the frame do not remove readiness. During a turn, the cancel control and
`Enter:send now` on the empty editor allow another message to queue.

| Busy composer | Submit | Visible confirmation |
| --- | --- | --- |
| Codex 0.172.0 | Tab when the typed line shows `tab to queue message` | The line follows the arrow under `Queued follow-up inputs`. Enter steers the current turn. |
| Antigravity 1.5.25 | Enter | A `▸` row above the input shows the line and the immediate-send hint. |
| MiMo Code 0.1.17 and 0.1.18 | Enter | The message row appears above the input with `QUEUED` beneath it. Tab changes mode. |
| Qoder CLI 1.1.100 | Enter | The line appears under `Queued (press ↑ to edit):`. |

The daemon waits for the matching queue entry before marking mail as nudged.
Codex can paint its dim `Worked for` line above a long answer. When that line
scrolls away, an empty ruled editor alone cannot prove the turn has ended.
Mail set to `hold` and scheduled prompts set to `skip` wait for the latest
completion or the initial welcome. The completion can begin `▸ Worked for`
or `  Worked for`, with or without a clock time.

With the queue policy the daemon can type into the settled empty editor.
After at least 1,200 ms it checks the complete line at the caret and checks
again before Enter. A queue hint below the editor calls for Tab. A current
`Working` row without the hint holds submission. When both signals are
absent the daemon uses Enter, even if wrapping its own line pushed the
completion or welcome off screen. Direct typing with submit withholds Enter
while either signal is present. Each paste gets at most one submit key.
After Tab, only the matching queue entry confirms the mail, including when
the entry wraps onto a second row. The first scan after 30 seconds ends an
unconfirmed attempt. If the exact draft and end caret still belong to that
paste, the daemon clears the line with Ctrl-U and makes the messages available
for a fresh delivery. It leaves other text alone. The same check protects a
viewer's reply when a turn changes.

When an Antigravity approval hides the receipt after Enter, the daemon
observes the batch until the matching queue entry or an empty editor returns.
If you answer the chooser in the viewer before the daemon presses Enter,
the daemon checks the original line across all rows and requires the cursor
at its end. Recovery lasts up to 30 seconds from your answer. A settled
empty idle editor or other typing ends it early. Focus changes leave it
intact. Unsent messages remain eligible. The restored editor determines
whether Enter queues the line or sends it immediately. The daemon presses
Enter once and marks those messages as nudged without waiting for a receipt.
They remain unread in the inbox. The daemon leaves any retained line alone.
Cron rows sit outside Antigravity's ruled input and do not remove readiness.

Antigravity, MiMo Code and Qoder require the terminal cursor at the empty
editor's insertion point before typing and the complete typed line at the end
of the draft before Enter. An unchanged Qoder placeholder or suggestion cannot
confirm that its paste arrived. In Codex and Qoder, the daemon clears a late
unsent mail or scheduled line before a viewer types only if it can still
verify the whole line and its end caret.

For all four harnesses, if a busy paste ends before a submit key is sent, the
daemon waits up to two more seconds for a fresh view of the editor. It clears
its exact, focused text with Ctrl-U before passing on the person's input.
If it cannot establish ownership in time, it releases input and records
`nudge-aborted` with reason `cleanup-timeout`. The mail stays waiting.
The agent decides when to read its queue. The wake-up only choice
(`messaging.nudgeWhenBusy` set to `"hold"`) keeps a nudge waiting until idle.

MiMo Code 0.1.18 draws its welcome box eight columns from each side of a
narrow terminal. With both margins and the complete frame visible, ShellPuppet
recognises a box as narrow as 30 columns between the margins. The start hint
`Type your message... (type / for commands)` can wrap at a space. Every
visible character must be grey (`#808080`), with the caret on the first cell
and no other content. Other wrapped text, including a suggestion ending in
`(Tab to accept)`, holds input. After a direct write over the verified hint,
only spaces may remain on its old second row. The complete typed text and
the caret at its end must still match before Enter. If the mode line below
the box also wraps (below about 50 columns with the default model),
ShellPuppet cannot recognise the box, so it types a direct message but
withholds Enter.

OpenCode reads the Build or Plan composer up to its right edge, including when
the standard sidebar shares those rows. In OpenCode 2.4.5, a path in a typed
plain-text prompt can wrap after a slash, backslash or hyphen when the next
part would overflow. Drafts whose first non-whitespace character is `/` use
OpenCode's ordinary composer checks. For a bracketed paste into a quiet,
empty box, the OpenCode and MiMo Code readers recognise `[Pasted ~1 lines]`
and the same label with other line counts.
It must be new, occupy the box alone and give the exact line count. The
cursor can follow the label directly or after one space. On the MiMo Code
start screen, moving stars outside the editor do not disturb the check.
Qoder's `[Pasted Text: 1200 chars]` label must give the exact character count,
with the cursor immediately after the label. Counts cannot confirm hidden words.
On the welcome screen, the entire
`Ask anything… "<suggestion>"` hint must use the default grey (`#808080`).
A theme that changes the hint colour keeps the welcome nudge waiting. A custom theme
that draws ordinary text in the default hint grey defeats the hint check, so the
welcome nudge is supported with the default theme only. The
welcome footer can show a connected or failed MCP server count beside the version.

After a turn, a blank input needs the cursor at the start of its first row.
Spaces drawn in typed ink count as a draft. Before Enter, the input rows
must spell the full nudge with each wrap explained by the input width.
OpenCode 2.3 queues during a turn when the empty composer has settled for
1,500 ms and the eight progress cells precede the live `esc interrupt`
control in its footer colours. The progress cells can animate during that
period. A draft or a panel holding focus keeps the message waiting.

The screen cannot show whitespace a person typed once OpenCode has repainted it, nor
whether a wrap in a line the daemon did not write is a space or a newline. A
space-only draft can therefore be read as empty after a resize, and the nudge is
then typed after those spaces. The check before Enter proves only the daemon's own
line: any other input after it stops the submit.

Two Qoder specifics worth knowing:

- Its **folder-trust prompt** (`Do you trust the files in this folder?`)
  appears on first use in a directory and blocks readiness. Start with
  `waitReady: true` so the call returns either ready or with the question.
- It shows a **task counter** while working (`Tasks 3/7 completed`). Waiting
  on `Tasks\s+7/7`, or on your own known total, is a reliable "finished"
  signal for a multi-step job, and far better than guessing a timeout.

**`ready: true` is not a readiness signal on its own.** When you pass no
`readyText`/`readyQuiet` and do not ask for `waitReady`, nothing is checked, and `terminal_start` says
so explicitly (`readyReason: not-tracked`). Only `condition-met` is
affirmative.

**`quiet` and `readyQuiet` need a first paint.** Silence from a program that
has not drawn anything yet is "still starting", not "quiet": the condition
holds only once something is on screen and output has then stopped for the
given time. A `quiet` wait on a CLI that is still loading keeps waiting, and
if it times out the result says the program has not painted anything yet.

### Hermes Agent

Hermes Agent v0.23.3 was measured on Windows on 21 and 22 November 2026,
at 105 columns by 37 rows. The first-use confirmation was also captured at
105 by 34. The executable selects `hermes` automatically. Use that label
when starting it through a wrapper.

Gold rules enclose the echoed question and the cream reply headed `☤ Hermes`.
The filtered reader keeps both, along with labelled memory, search, terminal
and clarification output. It hides the dim reasoning blocks, the spinner
caption and transcript rows whose source is unclear. A result needs a
completed turn and the idle composer.

The grey input rules, usage footer and cursor identify the composer. Rotating
suggestions such as `Explain this error and how to fix it` appear in italic
grey or dark gold. The initial composer can sit near the top of the screen
or below earlier output, with blank rows beneath its footer. Typed input
uses the default foreground or cream. Enter
requires the exact draft through its final cursor position, including
wrapped rows. During a turn, Enter redirects it. ShellPuppet queues a nudge
with Tab after the empty redirect hint settles and the typed line appears.
A populated queue or a change of input state holds delivery.

When viewer input interrupts a mail paste, ShellPuppet checks the first
viewer write for a late echo. It sends Ctrl-U only if the editor shows
exactly the unsent mail line with the cursor at its end. The viewer's
keystrokes go through immediately even when the echo has yet to appear.

The first-use confirmation, four-choice command approval and single-question
clarification each have a measured selection and footer. The reader also
follows the Hermes drawing code for connected tool approvals, compact panels,
numbered clarifications and slash confirmations. Filtered reads keep the
visible part of a recognised question, including its choices and controls.
Use deliberate keys to answer a panel. A numbered shortcut can act
immediately, so ShellPuppet holds mail and typed submissions. When a
question has lost its controls and a complete editor appears beneath it,
ShellPuppet waits for ten seconds of stillness before using the editor.
Each submission checks the screen afresh. A repaint starts the wait again,
even for an identical question. Ordinary replies need no extra wait.
The captures established no stall signature.
Chat help documents the id printed on exit and the `--resume SESSION_ID`
argument. A child environment variable for that id remains unverified.

## Long waits: know your client's own timeout

`terminal_wait` accepts up to 300,000 ms, and this page tells you to budget
generously. But **an MCP client may impose its own, shorter call timeout**.
The bundled MCP client times out at 60 seconds and discards a late answer.
Other clients can background a call instead. Observed
2026-08-01: a client that backgrounds tool calls at 120 s turned every
`timeout: 240000` wait into an asynchronous notification.

That observed client delivered the result later. A client that cancels or
gives up may lose the answer instead. Keep waits below the client's budget,
or increase that budget for a longer explicit wait.

`terminal_start` with `waitReady: true` uses a **30,000 ms** default limit,
or `readyTimeout` for that call, capped at **300,000 ms** like other waits.
Thirty seconds covers the recorded Qoder 24 s and Muse 25 s starts while
leaving room within a 60-second client budget for discovery, process creation
and viewer opening. A longer explicit wait needs a longer client budget,
including that overhead. If the client gives up, the session still exists
and `terminal_list` shows it, even if the answer was lost. MCP cancellation
stops that call's polling, leaving the session and readiness tracking running.
A limit ending is not a failed start: the session keeps running, with
`readyReason: pending` until the original five-minute tracking deadline.
It becomes `condition-met` if the signal holds without a question, or
`never-held` when tracking ends without it or the program exits. A timeout
at that deadline can already report `never-held`; its message says tracking
has ended. A question recognised by prompt or dialog detection returns at
once with its question and choices, and makes readiness pending even if
the signal appeared earlier during viewer opening. Answer it before waiting
again; guarded tracking can then mark the session ready within its original
deadline. The `terminal_wait` default remains 60,000 ms.

## Reading a session without the agent's reasoning

`terminal_result` and `hideReasoning` read each CLI's screen by its signature
(`src/agents/`, interpreted by `src/core/reasoning.ts`), measured on these versions at their default
settings:

If your model's safety checks flag reasoning read off another model's screen
(Claude models at present), pass `hideReasoning: true` on every reading call:
snapshot, wait, find, list and screenshot. Leave it off when the full screen
is needed. A filtered screenshot obscures hidden rows in the image and replaces
their returned text; a filtered list omits waiting prompt questions.

| CLI | Measured | Reasoning drawn on screen | What `hideReasoning` leaves out |
|---|---|---|---|
| Claude Code | 2.1.312 | None: a spinner while it thinks | Nothing |
| Codex | 0.165.0 | None; its commentary before tool calls is a message, kept | Nothing |
| Muse Code | 1.4.14 | A live reasoning summary line | The summary; answers, tool status and questions stay visible |
| Qoder | 1.1.80 | A Thinking block behind a `│` bar, in italics, kept after the answer | Every Thinking block |
| Hermes Agent | 0.23.3, Windows classic interface | Dim reasoning blocks and a live spinner caption | Reasoning, the spinner caption and unclassified transcript rows |
| OpenCode | 2.0.26 | A spinner and collapsed thought label by default | The heading and barred text of an open thought |
| MiMo Code | 0.1.16 | A collapsed thought label by default | The heading and indented or muted text of an open thought |
| Grok | 1.0.70 | A Thinking block behind a `│` bar while it thinks, collapsed to `♦ Thought for Ns` | The live block and the spinner's label |
| Antigravity | 1.4.10 | A one-line summary, `○ Thought for Ns (…)`, and the subject in the spinner | Both |

Claude Code and Codex have no reasoning block in their signatures. If a new
version or setting draws reasoning, it will stay visible until the signature
is replaced. `terminal_result` also says which prompt its answer follows.
Check it is the one you sent. Grok and Antigravity identify an answer from its
position and indentation regardless of the terminal's foreground colour.
Grok still requires a `Worked for` row below the answer.

OpenCode and MiMo Code can fill every row of a short session to the right
edge before any text scrolls. When the terminal marks the whole input box
as one wrapped line, the reader checks the complete box and uses its width
and padding to recognise separate rows. A long prompt or reply that runs
on to the next row stays together in the result. A filtered screen keeps
the physical row positions so the same text is hidden in screenshots.

On wide screens Grok can draw a panel to the left of the conversation.
ShellPuppet follows the vertical divider through every row to the controls
and reads the approval or input box on its right. Opening or closing the
panel leaves a waiting approval's notice and waiting time unchanged.

Grok can fill any row to the right edge, even a blank one. The terminal then
marks the next row as a continuation. ShellPuppet recognises the thinking
block by its bar and the spinner by its prefix, even with that mark and no
input box on screen. Grok replaces the input when it asks permission.
A complete box above the input with a matching key strip keeps its question,
marked commands, choices and borders as transcript text. It cannot take an
answer. Plain bar text and partial boxes stay hidden.
A wrapped reply that resembles a thinking row or a
panel divider followed by one can also be hidden. A spinner-shaped row
inside a long reply can stay hidden on screen even when the closing
`Worked for` row lets `terminal_result` return the whole reply.

Start a session with the CLI's own command and nothing more is needed. When it
runs through a shell, a wrapper or a launcher script, name it:
`terminal_start` with `agent: "codex"`, or `shellpuppet start --agent codex
pwsh`. A newer version that draws its screen differently can need a
replacement signature (`configuration.md`).

An unmatched program is recorded as `generic` with a fallback source and has no
reading, so filtered reads and results are refused. A configured reading named
`generic` remains valid when explicitly selected or matched by its programs.

## Recipes

When starting an agent CLI to delegate work to, opt in to its module's known
ready signals, then verify your typing:

```
shellpuppet start --wait-ready --label qoder qodercli
# If the result names a question, answer it first, then:
shellpuppet wait <id> --text "Type your message" --timeout 60000 --debounce 2000
shellpuppet type <id> "your prompt" --verify      # retry after `key <id> escape` if not verified
```

For MCP, use `terminal_start` with `command: "qodercli", waitReady: true`.
The result says ready, waiting for an answer, exited, or started but not ready
yet. On an affirmative result, type with verification. Qoder's module
requires its ready text to hold for two seconds because it discards input
while settling. This matches the recorded 22 to 23-second first paint and
24-second readiness observation; it does not measure a maximum input-discard
window. In every Claude Code approval mode, ShellPuppet checks for the caret
inside the box. Suggestions and status text can vary. The box can accept
input while a first message from the command line runs.
Muse requires the `❯` composer below its voice-input hint.
Grok uses `│ >`. Caller `readyText` or `readyQuiet` overrides the
module signal. A shell or unknown program needs one of those explicit
conditions; no ready signal is guessed. Goose and Gemini have no module yet,
so use their recorded text explicitly, for example
`shellpuppet start --wait-ready --ready-text "( O)>" --ready-timeout 150000 goose`.
Give the caller a budget longer than that explicit wait; for MCP the default
60-second client budget is too short for a 150-second readiness wait.

Without the switch, starts return immediately as before. Dashboard launches
and launch profiles never wait and do not accept `waitReady` or `readyTimeout`.
A person can see the session and type as soon as it starts.

- **Wait on text that only appears in output, or pass `matchAfterInput`.**
  Waiting for text you just typed matches the echo of your own input in
  0 ms. `--match-after-input true` (MCP: `matchAfterInput: true`) ignores
  matches at or before that echo, which is what you want whenever the
  pattern describes the output you asked for.
- **`--prompt` never hands back the prompt you just answered.** It counts as
  answered until the screen has been seen without it, so the natural loop
  (wait → answer → wait) gets the next question, not the last one on a
  screen the TUI had yet to repaint. If the wait times out saying the prompt
  has not changed since your input, the input probably did not land:
  snapshot, then retry the answer.
- **Goose:** `--timeout 150000` on the first wait; prefer `goose run -t "…"`
  for non-interactive work.
- **Qoder:** answer the folder-trust prompt on first use in a directory;
  `--verify` every prompt you type, and treat a failed verify as "press
  `escape`, wait, retry".
- **Muse Code:** it can think for minutes before its first tool call. Wait for
  the busy line to clear before reading `terminal_result`; a `◆ Worked for`
  line is optional. In 1.4.14 the submitting Enter was swallowed on every
  observed turn, including `/exit`. A second Enter submitted. In 1.5.5 the
  count in `[Pasted Content N chars]` grows as the paste arrives. A character
  outside the basic plane counts once and CRLF counts twice. Only the final
  count in an otherwise empty editor can authorise one Enter. `terminal_result` reports
  `prompt-typed`, and a wait returns `prompt-typed`, when Muse is idle and text
  remains in the composer. Check the input and any selected completion
  before pressing Enter again. For a slash command the daemon sends one
  Enter only when the caret follows the exact draft and any marked choice
  matches it. Muse Code 1.5.1 marks the selected command in bold in the
  prompt's colour. With room below, the list sits inside the Voice input
  rules. At 80x24 during or after a turn it can sit directly above the
  upper rule. Commands start after two cells in the rule's ink. Their
  descriptions align in the ink of the words `Voice input`, sometimes
  with a cell or two in another colour. The selected token uses bold
  prompt ink and the other commands use the draft's ink. If colours
  coincide or are absent, the columns still identify a possible list
  and a single clear mark is required. Missing or conflicting
  marks and an incomplete frame hold Enter. The list appeared 15 to 95 ms
  after the echo in the recordings. Muse keeps the usual 400 ms minimum,
  including for a command without suggestions. If a list disappears,
  Enter still needs a matching selection. Mail waits behind the draft.
  For an idle mail delivery Muse must show the whole line with the caret
  at its end before the daemon sends Enter. An unchanged hint cannot
  confirm the paste.
  Answer shell approvals one stage at a time with `Allow this stage once`.
  Between stages Muse ignores keys for about a second. If a staged menu is
  still on screen after an answer, answer it again. Never choose
  `Always allow in this workspace`.
  A client passes `agents.passEnv.muse` only if its build knows Muse; restart an
  MCP server session started before the Muse signature was added.
- **Expect the human's window to set the grid.** The viewport watching a
  session drives its size, so `cols`/`rows` at `start` say where to *begin*
  and a browser window of a different shape will reshape it (design §5). This
  is deliberate: the alternative would leave the human's viewer unable to fill
  its own window. Their header shows the grid, with `(following)` when another
  viewport is driving it and `(fixed)` when nothing may.

  **Ask for `hold` when a reflow would invalidate the run**: when you compare
  output against a known width, or lay out a fixed frame. `terminal_start`
  takes `hold: true`, `terminal_resize` takes it too and
  `shellpuppet start --hold` / `shellpuppet resize <id> 120 34 --hold` are the
  CLI forms. A held session refuses viewports outright; session state exposes
  it as `geometryHeld`. While a dashboard or viewer fits the grid to a
  person's window, a plain `terminal_resize` is refused. Use
  `terminal_snapshot` with `wider` for a temporary read at a larger size.

  A viewer sizes nothing until the daemon has told it the session's grid and
  who drives it (design §5). If a grid changes when you did not expect it to,
  check `terminal_list` for `watchers`.

## Manual smoke checklist (@manual, not runnable in CI)

These need real credentials and minutes of wall-clock; run them by hand per
release and record timings back into the table above. For each agent CLI you
drive:

1. `shellpuppet start --label <cli>-smoke <cli>`: note the time to first
   frame (`wait --regex "." --timeout 150000` and read `waitedMs`).
2. Snapshot after paint: the UI renders sanely (borders, colour, no garbling).
3. Send `key <id> down` / `up`: the selection marker moves.
4. Type a trivial prompt with `--verify`: the text lands (for Qoder, after the
   trust prompt and once the status bar settles).
5. Watch in the viewer window, or open a link from `viewer-url`: it mirrors
   live, typing from the browser reaches the session and the input-source
   indicator flips.
6. `kill <id>`, then confirm no `<cli>` processes survive
   (`Get-Process`/`ps`), including MCP-server children.
7. One end-to-end micro-task per release candidate.

Record: first-frame time, any new swallowed-input windows, any prompt changes
(trust dialogs, update banners) that recipes should mention.

## Conversation ids in restart records

A profile launch keeps the id supplied at launch. When a verified child
ShellPuppet client contacts its daemon, the built-in agent module can read
the conversation marker that the agent exported to that client. A later
observed id takes precedence. The daemon excludes every conversation id inherited
at launch. When Codex keeps its inherited thread id and exports a new session
id, the daemon uses the new session id.

| Agent | Marker read when the agent provides it |
|---|---|
| Claude Code | `CLAUDE_CODE_SESSION_ID` |
| Codex | `CODEX_THREAD_ID`, falling back to `CODEX_SESSION_ID` |
| Grok | `GROK_SESSION_ID` when present, including in a hook that calls ShellPuppet |
| Muse | Explicit resume id only. No verified conversation marker is known. |

When ShellPuppet's MCP server runs directly under Claude Code, it reads
`sessionId` from `<config dir>/sessions/<process.ppid>.json` at start and
watches that one file for changes. The config directory is `CLAUDE_CONFIG_DIR`
or `~/.claude`. A 30-second poll recovers missed changes and replaced files.
The configured directory, its `sessions` child and the PID file must be
ordinary paths without links or junctions; the file must have one hard link
and be no larger than 64 KiB. Only a validated `sessionId` is reported over
the authenticated client request. No process listing or command line is read.
Links above the configured directory are part of the user's own filesystem
layout and are followed.

A valid live id, including one equal to an inherited environment marker,
records the conversation selected with `/resume`. If the file
is missing or invalid, the daemon keeps the last reported id, then the launch
id, then `null`. It never opens transcripts or looks up an id at shutdown.
