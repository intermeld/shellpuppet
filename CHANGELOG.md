# Changelog

Notable changes to ShellPuppet, newest first. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0 a minor
version may change behaviour, and every such change is listed here.

## [Unreleased]

### Changed

- **Start session** opens the dashboard's profile and folder choices in a panel, leaving more room for your terminals.

### Fixed

- On Windows, Ctrl+J now adds a line in Claude Code without sending the message.
- OpenCode and MiMo Code now send Enter when your message is ready even while the reply is growing or the status display is changing. (Fixes #655)
- ShellPuppet now reports when Hermes asks permission to use a connected tool and keeps the question and choices visible when reasoning is hidden. (Fixes #662)
- At a custom PowerShell prompt on Windows, ShellPuppet now waits for the command to finish repainting before sending Enter, even when the cursor returns to the first input cell.
- On Windows, a session whose output closes just before its program exits now reports the exit code when available, or says the code is unknown. (Fixes #638)
- Text after an emoji now lines up in the dashboard, and ShellPuppet sends Enter when it sees your complete message with emoji. (Fixes #650)
- ShellPuppet now sends Enter for long text it recognises across wrapped rows, in a scrolled input box or from a new paste label with the right line count. (Fixes #639)

## [0.5.31] - 2026-12-31

Dashboard windows on Windows reopen at a usable size after they were minimised (#647). Starting a session and sending a message tolerate a brief file lock, sending text to PowerShell is more reliable, and an interrupted submit is reported as what it is. `key` and `terminal_key` accept Shift, Alt and Ctrl with Home, End, PageUp and PageDown.

### Added

- `key` and `terminal_key` now accept Shift, Alt or Ctrl with Home, End, PageUp and PageDown as well as the arrow keys.

### Changed

- Since 0.5.30, `type` and `terminal_type` also press Enter for a known agent that was started through a launcher. A script that presses Enter itself should now pass `--no-enter`, or `submit: false` to `terminal_type`.

### Fixed

- On Windows, dashboard windows now reopen at a usable size after being minimised, even if maximising them is cancelled. (Fixes #647)
- On Windows, if the daemon launcher checks finish without a suitable folder, ShellPuppet now explains each refusal, reports unset variables and suggests a fix.
- A busy computer is less likely to interrupt prompt detection or hide an agent's answer. ShellPuppet retries an interrupted screen reading with the CPU time left.
- When automatic Enter is off through a launcher, `type` and `terminal_type` now warn if they detect a draft waiting in the agent's input box.
- If a submit check is interrupted after the terminal accepts Enter, ShellPuppet reports the result as unconfirmed and counts the key in the reply and audit.
- On Windows, ShellPuppet now recognises interrupted PowerShell redraws and allows up to ten seconds for each input owner check, keeping the full two seconds for the command echo.
- On Windows, starting a session or sending a message now tolerates a brief file lock while saving its number.
- On Windows, when a dashboard window reaches its saved place a moment late, ShellPuppet now checks again instead of saying that placing it was cancelled.

## [0.5.30] - 2026-12-28

The session list and dashboard show text that was typed but never sent, and how long each screen has stayed unchanged (#229, #285). On Windows, killed sessions no longer leave console hosts behind and the daemon starts faster (#630, #625). New Grok sessions receive messages on their welcome screen (#584), and text typed through a launcher or as a slash command is submitted only when the agent's own input box is ready (#583, #622). Long Claude Code and Muse Code permission questions keep one waiting time and one notice (#616, #629, #635), and Antigravity surveys are reported as questions (#612).

### Fixed

- The README gives the install commands without comments, which Command Prompt would pass to npm as package names. The security model now says that opening a viewer link gives that browser access until the session ends.
- Resizing the terminal while Muse Code asks about a multi-line command now keeps the waiting time and sends the parent session just one notice. (Fixes #635)
- ShellPuppet lists the numbered answers to an Antigravity feedback survey, names the survey in the parent notice and holds mail until the editor returns. The parent can press a digit with `terminal_key`. (Fixes #612)
- On Windows, killing a session now releases its console host even when a child program stays connected briefly. Programs still get answers to terminal queries without an open viewer. (Fixes #630)
- The session list and dashboard now flag text an agent or script left unsent for 30 seconds in an idle input box. The parent gets one notice when messaging allows it. (Fixes #229)
- A new Grok session now receives messages, scheduled prompts and typed text while its welcome screen is showing, whatever the window width or start-up tip. (Fixes #584)
- On Windows the daemon starts faster by launching both PowerShell helpers together while keeping the permission checks in order. A daemon told to stop while it is starting no longer opens its port afterwards. (Fixes #625)
- OpenCode and MiMo Code now receive one Enter when the input box and the selected slash command both match the typed command. A prefix such as `/ex` stays unsent when `/exit` is selected. (Fixes #622)
- A tall Claude Code permission question keeps one waiting age and first parent notice when the command scrolls, folds or wraps and the visible rows still identify the request. This includes width changes with a short permission pattern or a choice that repeats the whole command. (Fixes #616)
- `terminal_type` and `shellpuppet type` now submit through a launcher when the named agent's input box has focus, and explain when automatic submit is off. (Fixes #583)
- `shellpuppet list` and `terminal_list` now show how long each live screen has stayed unchanged and can filter by that age, so you can spot sessions that may need attention. (Fixes #285)
- `terminal_key` and `shellpuppet key` now accept Shift, Ctrl or Alt with any arrow key, including `shift+left` to take back a queued message in Codex. (Fixes #147)
- Opening Messages hides the terminals even when a pane is enlarged. Closing Messages brings back the enlarged pane. (Fixes #365)
- Muse Code permission questions now show all choices and alert the parent session even when a line in the command looks like a menu choice or a divider. (Fixes #629)

## [0.5.29] - 2026-12-27

After a planned restart on Windows, dashboard windows come back on the same display at the same position and size, and sessions keep their places even when closing them all takes longer than 15 minutes (#528, #570). Open questions keep one waiting time and send one notice while the screen around them changes (#544, #558, #471, #322). Muse Code permission questions stay readable with reasoning hidden (#628). Drafts of several lines are sent in Claude Code and Muse Code (#562, #529), and your own keys always reach the agent (#604).

### Fixed

- Muse Code permission questions, commands and choices stay readable with reasoning hidden even when every row fills the terminal width. (Fixes #628)
- MiMo Code now accepts typing over its wrapped grey start hint in narrow terminals and checks the complete draft before Enter. (Fixes #619)
- On Windows, dashboards reopened after a restart return to their previous display, position and size, and maximised windows reopen maximised or fill the screen. On other systems or if placement fails, windows stay on the display where the browser opens them, and `dashboard layout` reports this for each window. (Fixes #528)
- Saved dashboard layouts now remember window size, last normal bounds and maximisation across a clean stop. (Fixes #570)
- Sessions keep their dashboard window and position in the list even if closing them all takes longer than 15 minutes. Run `daemon prepare-restart` before closing the first session to reserve up to 200 places for two hours. (#570)
- Claude Code now receives one Enter for a complete visible multiline draft or a new numbered paste label in a previously empty input box. (Fixes #562)
- Muse Code now submits short multiline drafts, including blank and indented lines, and waits for a growing paste label to reach its exact character count before sending Enter once. (Fixes #529)
- MiMo Code now recognises field padding after a grey suggestion, a typed line or a cleared input. (Fixes #591)
- Claude Code choosers followed by a later turn above the input box no longer restart waiting or send a parent notice. (Fixes #517)
- Claude Code no longer reports a numbered answer above its input box as a waiting question when a scroll hint or an inline chevron is visible. (Fixes #456)
- A viewer resize keeps the waiting age and reminder clock when Claude Code wraps its folder trust question onto another line. (Fixes #322)
- A viewer gaining or losing a row after a wider snapshot keeps the original notice and age when a folded Grok or Muse command still agrees with every visible part. (Fixes #471)
- A Grok approval with a blank row above its title keeps one notice as the activity clock advances, with either a blank or a bar below the choices. (Fixes #558)
- Claude Code keeps one waiting age and parent notice while a permission countdown, queue counter or surrounding activity changes. (Fixes #544)
- `hideReasoning` now hides Grok's thinking block and spinner even when only some rows fill the terminal width. (Fixes #613)
- ShellPuppet cleans up abandoned screenshot profiles after an interrupted process record or a reused process ID, and releases the stop listener when a browser connection times out. (Fixes #603)
- `schedule list` now explains whether a prompt was skipped because the session had displayed nothing yet or because the agent's input box could not be recognised. (Fixes #354)
- Profile launch errors now name the accepted folder field. `dashboard layout --help` explains the live and saved layouts and their options. (Fixes #571)
- Viewer keys and pastes now reach the agent even if ShellPuppet cannot read the input box. The next successful read restores normal input checks, even when a question or shell prompt has replaced the box. (Fixes #604)

## [0.5.28] - 2026-12-25

Claude Code is recognised as ready in every approval mode, and an answer given by number is reported correctly (#598, #596). Long lines with file paths, web addresses or hyphenated words are now sent in Muse Code and Grok (#597).

### Fixed

- ShellPuppet recognises Claude Code's focused input box in every approval mode, even without colour. (Fixes #598)
- ShellPuppet waits for Claude Code's question panel to close before confirming a numbered answer without Enter. (Fixes #596)
- ShellPuppet now sends Enter when a complete draft wraps at punctuation in Muse Code or Grok, including in web addresses, file paths and hyphenated words. (Fixes #597)

## [0.5.27] - 2026-12-24

An idle session now gets up to two reminders for mail it was told about but has not read, and a draft in its input box is left alone (part of #282). Screenshots come back even when Windows is slow to confirm that the browser has closed (#590).

### Changed

- Idle sessions can receive up to two reminders for unread mail, with up to three messages per line. Reminders use the available channel or typed input. Set `messaging.announceUnreadAgain` to `false` to switch them off.

### Fixed

- ShellPuppet now returns a finished screenshot even when Windows is slow to confirm that the browser has closed. (Fixes #590)

## [0.5.26] - 2026-12-24

After a planned restart, sessions return to their own dashboard windows even when they were closed first, and the line that names sessions awaiting relaunch clears as they open (#588). Typed Muse Code commands are sent once and reported correctly, and mail to an idle agent no longer waits when its text appears late (#574). Text typed while an agent shows a question can no longer pick an answer by accident, and Codex reports its folder question at the start (#572, #593).

### Fixed

- Typed text no longer answers an open question by accident, including with explicit submit. A wrapped or cut Claude Code reply field still accepts free text. A menu choice that closes the question is reported as submitted without Enter. Codex waits for its first input box to settle so a later folder trust question is reported. (Fixes #572, #593)
- The refusal on an old Windows build names the first release that works, Windows 10 version 1903. It named version 1809, which is refused. The documentation now says the same.
- Muse Code 1.5.1 checks suggestions above and below the input in colour and monochrome, holding Enter when a selection could change the command. Muse Code, Claude Code, Codex, Grok and Hermes report `submitted` when the input clears or the command opens its own panel. Mail to an idle agent can finish as soon as the complete draft appears. (Fixes #574)
- After a planned restart, the dashboard restores matching sessions to their saved places even if they exited before the stop. Dismiss hides the names shown in that window and keeps their places available. (Fixes #588)

## [0.5.25] - 2026-12-23

A waiting question is reported once and seen at every window size: Grok approvals beside the side panel, and Muse Code and Grok approvals while a window is resized (#576, #580). A person's keys in the viewer come first, and automatic text no longer joins a draft that a person has typed there (#573). Mail to Claude Code is confirmed when its queue hint changes (#579), and the single-session viewer recovers when a file fails to load (#578). Clients check that they are talking to the ShellPuppet daemon before they sign in to it.

### Fixed

- Grok approvals keep one waiting notice as the side panel opens or closes. ShellPuppet can also read answers, hide reasoning and deliver mail beside the panel. (Fixes #580)
- A waiting Muse Code or Grok approval sends one first notice to its parent and keeps its waiting time while the pane is resized or redrawn, including when a long command is shortened or hidden. (Fixes #576)
- Claude Code mail counts as delivered when the queue shows the complete nudge, even if the send or edit shortcut has changed. (Fixes #579)
- The single-session viewer reloads once if a required file fails to load. If it fails again, the viewer shows a message and a reload button. (Fixes #578)
- A person's keys in the viewer come first: text sent by an agent, mail or a schedule waits until the last key shows in the input box. (Fixes #573)
- Clients check that they are talking to the ShellPuppet daemon before they sign in to it.

## [0.5.24] - 2026-12-22

Every supported agent receives mail, scheduled prompts and typed text in its current input box again, including Hermes, OpenCode, MiMo Code, Antigravity and Grok (#548, #555). Typing is safer: text no longer joins a draft that is already in the input box, and automatic Enter waits while a question or menu is open. A repeated prompt or slash command goes in when an earlier copy is still on screen (#569). The first answers of a new OpenCode or MiMo Code session can be read, and hiding reasoning works when Grok fills every row.

### Fixed

- OpenCode and MiMo Code answers can be read before the transcript scrolls, and hiding reasoning leaves the rest of the turn visible. Claude Code answers no longer include a blank line before the summary.
- MiMo Code reports provider refusals and other final errors to the supervising parent even when the cursor is hidden or outside the input box.
- Hermes checks for a late mail echo before the first viewer keystroke and clears only its own exact, unsent line.
- Typed text no longer joins a draft already in the input box. A caller can still add to its own unsent text.
- Automatic Enter waits while a permission question or menu is open. A deliberate Enter can still answer it.
- OpenCode and MiMo Code receive mail and scheduled prompts when shortcuts or status lines change. Enter waits for the whole message and the cursor at its end.
- OpenCode and MiMo Code questions stay visible through status updates. Answers leave out sidebar and tool text.
- MiMo Code accepts input while stars move on the welcome screen, over a grey suggestion and after an interrupted turn.
- Hermes receives idle mail when the cursor rests on the status bar below a titled input box. Hiding reasoning keeps the box and status visible, even with a clipped clock or compression count. (Fixes #548)
- Hermes recognises new suggestions and activity labels, accepts input after a failed request and keeps replies from earlier sessions out of a fresh result.
- Hiding reasoning and reading results work when Grok fills every row to the edge of the window. Before, neither took effect on such a screen.
- After an approval is answered in the viewer, unsent Antigravity mail is sent once within 30 seconds, and later messages are no longer held behind it. (Fixes #555)
- Antigravity and Grok input boxes are found by their frame and cursor, so new status rows no longer hold mail, and Enter is sent only after the complete line is on screen.
- Grok accepts mail after a cancelled turn, and Antigravity's folder trust question shows as waiting for an answer.
- Restoring an enlarged dashboard pane sends one size request, even when the reply to Enlarge arrives late.
- Text sent in several parts stays together while the agent is still drawing it, and the last part is no longer dropped.
- A finished Claude Code answer that shows an old menu or numbered list no longer holds typed text.
- A slash command or prompt typed to Claude Code is submitted even when an earlier copy is still on screen. (Fixes #569)
- Dashboard panes keep their minimum size after a divider is dragged and the window has a fractional width.

## [0.5.23] - 2026-12-22

ShellPuppet works with the current input boxes and panels of Claude Code, Codex, Qoder and Muse Code again. Codex and Qoder receive mail, scheduled prompts and typed prompts, and their answers can be read (#524, #552). The Claude Code plan panel shows as waiting for approval at every window size, and only a deliberate Enter starts the plan (#557). A waiting Grok approval sends one first notice instead of one every few seconds (#558). Claude Code and Muse Code input is recognised when status rows are added below it (#545, #546), and scheduled prompts use a connected session channel.

### Changed

- Scheduled prompts use a connected session channel. When no channel is connected, typed delivery follows the existing channel grace period. Schedule results and audit entries identify the route and unconfirmed channel deliveries.

### Fixed

- The current Claude Code plan panel shows as waiting for approval at every window size. Redraws and resizes keep one waiting request, mail waits until the plan closes, and only a deliberate Enter starts the plan. A typed message still goes in while the plan is open. (Fixes #557)
- Claude Code answers are read beside an open plan, file or diff panel, without the panel's text.
- File and diff panels in Claude Code hold automatic Enter but are not reported as approvals. Mail held behind one names that reason after fifteen minutes.
- Muse Code background tasks no longer make an idle Voice input look busy, and scheduled delivery reports a visible prompt even after recent input.
- Codex receives mail, scheduled prompts and typed prompts in its current ruled input box: when idle, after a long answer, during a turn and when the text spans several rows. Its final answer can be read again. (Fixes #524)
- Notices below the Codex welcome text no longer hold mail. (Fixes #552)
- Codex gets one submit key per paste, at least 1,200 ms after the text, so Enter does not add a line break. Text that was not sent is cleared before a person's reply.
- Qoder receives mail and returns its answers beside its current titled input box, and incomplete input frames hold input.
- When a numbered choice has focus in a Grok permission box with blank rows at its edges, the activity clock no longer restarts the waiting time or triggers repeated first notices. (Fixes #558)
- Scheduled prompts and held mail distinguish an unpainted screen, a missing reader, a screen that cannot be read and a missing input box. A parent receives a notice when a session remains unreadable; an unparented session is recorded in the audit.
- A submitted mail nudge stays unconfirmed after its receipt times out, even if a prompt hides the input box. It is not typed again without evidence that the original line was lost. (Fixes #547)
- Claude Code can receive idle, queued and mail input when monitor counts or custom status text appear below its focused editor. Muse Code keeps an approval available while background task rows change, and clears it after a newer turn or input box. Focus needs the cursor in the editor or a painted caret while the cursor is hidden; a later framed box holds input. (Fixes #545, #546)

## [0.5.22] - 2026-12-19

Release 0.5.22.

Agents, scripts and people can read and change the dashboard layout, and `daemon restart --reopen-dashboards` reopens the saved windows and returns relaunched sessions to their former places. A message read by a session wait is delivered once, an idle nudge whose notice was withdrawn no longer holds later mail, and Grok mail and submit work with its newer footer. Claude Code drafts after a prose question, Hermes with hidden reasoning and Grok permission prompts with a ticking activity row are handled correctly, and on Windows a daemon starts normally when its ownership folder is briefly held open.

### Added

- Agents and scripts can read and change dashboard windows, session order and the new-sessions window using MCP, the CLI or the daemon API. Clean shutdown records the layout, and `daemon restart --reopen-dashboards` reopens the saved dashboards and places relaunched sessions in their former order. Display and position are recorded where available. (#509)

### Fixed

- On Windows, a daemon stops and a new one starts normally when something briefly holds the empty daemon ownership folder open.
- A message read by a session wait is consumed once and cannot trigger a later channel or typed nudge. (Fixes #516)
- Grok mail and direct submit recognise an idle framed input box when the status row is blank and shortcut hints share the footer with the release channel. Running turns, prompts and drafts still hold. (Fixes #523)
- Hiding reasoning in an idle Hermes session keeps the input box, wrapped draft and clipped status bar visible. (Fixes #514)
- A Grok permission prompt keeps one episode, and one parent notice, while the activity row above it changes its timer, spinner or token count. A different command still starts a new episode. (Fixes #515)
- Claude Code's idle input box can hold a multiline draft after a prose question without reporting a waiting prompt or repeatedly notifying its parent. (Fixes #511, #224)
- An idle nudge whose submitted notice has been withdrawn, with no ShellPuppet line left in the input box, no longer holds later mail for ten minutes. An inbox read of that batch still confirms it, including when another message in the batch was withdrawn. Mail that is still waiting is still confirmed only by an inbox read, and a line that may still be in the box keeps the hold. (Fixes #512)
- A screenshot fails promptly when its browser is killed before it is ready, instead of waiting for the whole capture time limit. When the browser does not start, the error details say whether it was still running or had exited and what it reported, without paths or other private data.
- A failed capture after a slow browser start now reports the separate startup and DevTools setup timings, including which commands answered and how much time remained.

## [0.5.21] - 2026-12-18

Release 0.5.21.

Claude Code mailbox nudges no longer depend on the session's status line, and Hermes receives mail when its status bar is clipped, after a skill review, with a full-width draft and on slow machines. Audit entries identify the authenticated credential behind input and nudges. Clients waiting for a planned daemon restart check the replacement's identity before connecting. Windows shell Enter, console host checks, screenshots, configured browser paths and daemon start-up on busy machines are more reliable, and message ids are recovered even when both sequence copies are lost.

### Added

- Input, key, terminal report, resize and daemon nudge audit entries now identify the authenticated credential. HTTP clients cannot claim the dashboard, viewer or daemon actor names.

### Fixed

- On Windows, `--enter` waits for PowerShell to finish redrawing the command when its caret briefly returns to the prompt. If the shared process-name reader is slow, ShellPuppet leaves time for a fallback lookup. It sends Enter after the exact command is visible, the caret reaches its end and a fresh check confirms PowerShell owns the console.
- ShellPuppet can recover mailbox message ids after both sequence copies are lost, even while the daemon is writing its own audit entries.
- Claude Code mailbox nudges recognise the live input box with or without a custom status line, including extra rows and text after a percentage. (Fixes #472)
- A slow filesystem check no longer rules out an explicitly configured browser. ShellPuppet tries the configured binary if the check times out.
- Clients waiting for a planned daemon restart keep polling for the replacement while the old listener closes. They leave discovery cleanup to the restart coordinator and require the replacement's health identity to match its current discovery record before using its credential.
- Startup readiness waits for queued terminal output before reporting a ready session. A question painted during viewer opening or after readiness was reported clears the ready result until the condition holds again, including when a timed menu becomes answerable without another scan.
- A screenshot waits at most one second for its temporary browser profile to be removed. Slower cleanup continues in the background. After a quick daemon restart, a recent leftover profile is removed once its ten-minute guard expires.
- Captures on Windows give the browser up to ten seconds to report its exit, reducing screenshot failures on busy machines.
- Idle Hermes sessions receive mailbox nudges when the status bar is clipped or a skill review creates a skill. The input box and status bar stay visible when reasoning is hidden. (Fixes #474)
- Typing with submit sends Enter in Hermes when the input box wraps text across the full terminal width. ShellPuppet checks the complete draft before sending Enter. (Fixes #480)
- Windows console host checks retry a cancelled WMI query and report when release cannot be confirmed.
- On a busy Windows machine, daemon startup gives the home permission reader up to 30 seconds to finish. Each config ACL reread has its own 10-second limit, including when rereads overlap, and any unexpected reader output rejects the reread. A daemon whose startup fails after it begins listening closes its listener and releases the home. Startup verification errors identify the ACL step, timeout, process exit code or signal without showing private paths.
- An idle Hermes mailbox nudge waits for the input box to repaint before retrying Enter. An unconfirmed attempt expires after 30 seconds and leaves the draft for manual submission. (Fixes #486)

## [0.5.20] - 2026-12-16

Mailbox nudges reach Claude Code more reliably: an idle session gets one Enter, confirmed by its inbox read, a nudge typed during a turn is never typed twice or treated as a person's draft, and a mode line showing a linked pull request no longer holds mail. When a session's input box has held up mail for five minutes, its parent is asked to check it. An unanswered prompt keeps one notice instead of repeating, session and message ids keep counting across daemon restarts, Hermes receives waiting mail after a skill review, Windows shell starts submit at PowerShell's own prompt, and browser captures are safer and recover from start-up faults.

### Added

- When a session's input box has held up mail for five minutes, ShellPuppet asks its parent to check the session and submit the nudge if needed. If there is no live parent, the sender of the oldest waiting message can receive the notice. Each recipient gets one unread summary of its held sessions, with fresh notices at least five minutes apart.

### Fixed

- Claude Code receives mailbox nudges while idle and during a turn when its mode line shows a linked pull request or several activity counts. (Fixes #460)
- Filtered screenshots are withheld if hidden rows cannot all be covered. Capture errors no longer include browser text. A browser retry stops safely if its previous session cannot be cleaned up.
- Browser captures replace a missing launch page and can restart the browser once if it stops answering during page creation. Both steps stay within the original time limit and happen before opening the single-use viewer link.
- Filtered screenshots work on still screens containing no-break spaces, including Claude Code's input box. If the browser rows differ from the frozen screen, ShellPuppet withholds the screenshot and reports the row mismatch. (Fixes #452)
- A mailbox nudge ShellPuppet typed into Claude Code is never treated as a person's draft. After an unconfirmed Enter during a turn it is not typed a second time; a nudge that wraps below a titled input rule is recognised and submitted; a stranded nudge holds later mail for at most ten minutes, with the usual held-mail notice, and no key is sent for it after release. (Fixes #451)
- Message ids keep counting across daemon restarts and skip ids still in use when the count wraps. (Fixes #427)
- Waiting mail reaches idle Hermes sessions after a skill review, including when the footer shows a cold cache or clips the turn time. Hiding reasoning keeps the input box and footer visible.
- Session ids keep counting up across daemon restarts. Using an earlier id tells you that the session has ended and leaves live sessions untouched. (Fixes #426)
- On Windows, `--enter` waits through PowerShell startup messages and submits the command at the shell's own prompt, including when the command or prompt wraps before the declared agent starts. It withholds Enter while another console program has the input. (Fixes #422)
- At an idle Claude Code prompt, ShellPuppet sends one Enter for a mailbox nudge and leaves the editor alone. Only the recipient's inbox read confirms the returned messages, including a read during the paste. If no receipt arrives within 30 seconds, or up to three minutes during a running turn with an empty editor, ShellPuppet holds further nudges. After five minutes on hold, the parent or oldest waiting sender gets a notice. A matching read releases the hold immediately. After ten minutes on hold, the original mail stays available to read without another automatic nudge. (Fixes #449)
- An unanswered prompt keeps one first notice while a footer changes or Claude Code counts down to blocking the request. A temporary wider snapshot and a brief resize back to the same decision rows preserve the notice and waiting age. Terminal soft wrapping also preserves the waiting age. (Fixes #425)

## [0.5.19] - 2026-12-13

A mailbox nudge typed into a Claude Code session is now sent only after its text is in the input box and confirmed by the session reading its inbox, so a stranded nudge line no longer holds later mail. Typing with Enter submits wrapped text in Codex and OpenCode, a Claude Code question above an unsent draft is reported, and daemon startup waits a bounded time for discovery cleanup.

### Fixed

- Typing with Enter now submits wrapped plain-text prompts in Codex and OpenCode, including paths and hyphenated words that OpenCode splits across rows. For a long Codex paste, ShellPuppet waits for the matching character count before sending Enter. (Fixes #423)
- ShellPuppet now reports a waiting Claude Code question and notifies the session's parent when the input box holds a draft, even when the question footer wraps. (Fixes #419)
- Daemon startup waits up to five seconds for discovery cleanup, even if the operating system stops answering a process identity query. The client names the affected home and tells you how to check for ShellPuppet cleanup. A cleanup marker records the process start time so a reused process ID and busy port cannot keep an abandoned home locked.
- During a Claude Code turn, ShellPuppet waits for its mailbox nudge to appear in the input box before pressing Enter. If the recipient reads the mail while the nudge is still in the box, cleanup continues even when no more mail arrives. A person's draft stays untouched.
- At an idle Claude Code prompt, ShellPuppet now waits for the complete mailbox nudge and its end caret before pressing Enter. It confirms each selected message when the recipient reads it from its inbox within 30 seconds of Enter. If a scheduled turn hides the draft, the daemon can retry the restored line without waiting for more mail. Recovery can continue after the ten-minute recovery window. A person taking over the editor ends that recovery. (Fixes #428)

## [0.5.18] - 2026-12-12

A mailbox nudge that Claude Code keeps in its input box after Enter is cleared safely instead of holding later mail, and a person's input reaches the terminal before ordinary daemon writes and before a nudge's Enter for every agent. Typing with Enter at a shell prompt works before the declared agent starts and while PowerShell paints a history suggestion, MiMo receives waiting mail after a long answer, and on Windows a session's console host exits with the session.

### Fixed

- A mailbox nudge that Claude Code kept in its input box after Enter, on an extra newline row or with an invisible character, no longer holds later mail for that session indefinitely. The daemon clears the line only when it can prove the text is its own, checking after each key; otherwise it leaves the input box to the person typing and releases the old attempt after ten minutes. (Fixes #408)
- A person's input now reaches the terminal before ordinary daemon writes. A daemon write waiting for the screen to settle waits at most two seconds and stops as soon as a person types; daemon text queued ahead of the person is withheld, never written after them. Replies and audits for a withheld write give its reason and how much input the terminal accepted. (Fixes #409)
- On Windows, typing a command with `--enter` at a PowerShell prompt now waits for the history suggestion to clear and sends Enter when the complete command reaches the caret. If the suggestion persists, the command reports `line-not-seen` and withholds Enter.
- On Windows, a session's console host now exits when the program finishes, the session is killed or the daemon stops. Each session closes its own terminal pipes, so the daemon never chooses a process to end by its start time.
- Typing with `--enter` at a shell prompt now sends Enter and reports `submitted` before the declared agent starts, including for commands that wrap. (Fixes #398)
- Viewer pastes retain their final Enter and reach the terminal in order before the next command. (Fixes #399)
- Viewer input arriving between a typed body and its submit key takes priority for every agent. Mail and parent notices stay waiting for the next eligible scan. Fixes #406.
- Waiting mail now reaches MiMo after a long answer at narrow and wide terminal sizes. For any session, the audit repeats a continuing mail hold every five minutes. Fixes #400.

## [0.5.17] - 2026-12-10

Mailbox nudges that wrap across Claude Code composer rows are submitted on the first attempt with their full wording, and a nudge refused at a usage limit waits for the notice to clear and then recovers. Claude Code profiles can start through a wrapper script with the mailbox channel, and each message keeps one delivery path, channel or typed, until it is settled.

### Added

- Claude Code launcher profiles can use `mailboxChannelAfter` to pass mailbox channel flags through a wrapper on launch and resume. Closes #397.

### Fixed

- Claude Code mailbox nudges now wait while an active usage-limit notice is visible, then recover their exact idle composer line with one checked retry after the notice clears. Fixes #396.
- Claude Code now submits untouched mailbox nudges on the first attempt when they wrap across composer rows, including notices with their full wording (Fixes #395).
- Open mailbox channels can receive notifications on successive scans while sharing the daemon's per-minute nudge limit.
- Managed mailbox channels wait up to 30 seconds for their feed to attach or reconnect before falling back to typed nudges.
- Mailbox delivery keeps typed submissions on the terminal, honours late channel receipts and prevents automatic replay of uncertain offers. Shell-backed channel profiles validate forwarded argument boundaries, and only a channel profile can set the channel environment switch.

## [0.5.16] - 2026-12-10

A mailbox nudge left unsent in an idle Claude Code composer gets one checked retry and is then cleared, so it no longer holds later mail, and notice nudges to Claude Code fit on one row at the session's width. Direct daemon starts on Windows allow more time for the permission check and for start-up.

### Fixed

- Expired mailbox nudges in an idle Claude Code composer get one checked Enter retry even with invisible characters beside the daemon's line; an unconfirmed line is then cleared so waiting mail can be delivered. Withdrawn notices retain ownership through stale cleanup timeout and clear their exact line without submitting it. Notice nudges shorten to fit a single composer row when their full wording is too wide.
- Windows direct daemon starts now allow separate client permission and spawn-to-health budgets; timeout errors name the client's last observable stage and elapsed time, with daemon permission progress in its log.

## [0.5.15] - 2026-12-09

Mailbox nudges typed while Claude Code is busy are submitted even when their line wraps, and an expired nudge line no longer holds later mail. Windows desktop shortcuts reject unsupported targets at once, and a slow system browser opener gets its full time to report.

### Fixed

- Wrapped mailbox nudges now queue during busy Claude Code turns, and expired untouched drafts are cleared before later mail is delivered.
- Windows desktop shortcuts reject unsupported targets before looking up their volume, avoiding a wait for an unreachable network share.
- A system browser opener that starts slowly now gets its full interval to report whether it opened the viewer.

## [0.5.14] - 2026-12-09

Mailbox nudges recover after an unconfirmed attempt and record why later mail waits, and long prompts that wrap are submitted while the screen repaints. Daemon record cleanup no longer races a starting daemon, Claude Code copy reaches the clipboard reliably, and dashboards recover from failed asset loads.

### Fixed

- Long prompts that wrap in an agent's input box are now submitted even while status lines repaint, and stopped deliveries are shown on the dashboard.
- Discovery cleanup and `daemon stop` now hold publication ownership while removing a stale `daemon.json`, so a concurrent daemon or restart handoff keeps its discovery record. Records carrying restart evidence are preserved during republication.
- Mailbox nudges recover when a turn ends with an empty composer, and the audit log shows typed lines, withdrawn notices and the reason later mail is held.
- The dashboard now recovers the same way when another required script or stylesheet fails to load, rather than leaving its panes empty.
- A dashboard or viewer file that cannot be read now gets an error response instead of an incomplete one, and other requests are unaffected.
- Browser detection now falls back at the lookup deadline even when starting or stopping its helper is slow.
- Copying Claude Code text after a drag or `/copy` now reaches the clipboard reliably, and a missed copy shows a failure notice.

## [0.5.13] - 2026-12-08

Mailbox nudges now reach idle Qoder sessions showing a suggested next prompt, and Hermes cold welcome screens are recognised. A plain agent resize no longer changes a pane a person is watching, dashboards recover from a failed pane script, and Linux kills verify ended sessions reliably.

### Changed

- A plain agent resize is refused while a dashboard or viewer fits the terminal to a person's window. Use a wider snapshot to read more, or pass `hold: true` to keep a fixed grid.

### Fixed

- Hermes welcome screens with an unpopulated context readout now show their welcome text when reasoning is hidden and accept mailbox nudges at an empty suggested prompt.
- Mailbox nudges now reach idle Qoder sessions that are showing a suggested next prompt.
- Dashboard panes assigned while Messages is open now appear when you return to the terminals.
- A dashboard reloads once when its pane script fails to load. If loading still fails, it shows a reload control instead of leaving an empty pane.
- Linux session kills recognise an exited root awaiting reaping instead of reporting it as a survivor.

## [0.5.12] - 2026-12-08

Mailbox nudges now reach agents during a turn through the agent's own queue and can reach an opted-in Claude Code session through a channel. Wrapped drafts and more question menus are recognised, and `daemon stop` reports success only once the daemon's discovery record is cleared.

### Added

- Mailbox nudges can reach an opted-in Claude Code session through a channel, including an outside chair. Managed sessions fall back to typed nudges when the connection drops.
- A name claimed through MCP stays live while its creating connection is open. On disconnect the usual idle period starts.

### Changed

- Mailbox nudges use the agent's queue as soon as its empty input box is available during a turn. Set `messaging.nudgeWhenBusy` to `"hold"` for wake-up only delivery.

### Fixed

- Mailbox nudges recognise the complete draft across wrapped composer rows and retain notice details at narrow pane widths.
- Question menus with four supplied answers now appear as waiting with their visible choices and notify the parent. Clipped menus do the same when exactly one visible choice has focus. Permission dialogs with a highlighted button now show which choice Enter will confirm. An OpenCode question menu padded with trailing spaces is recognised, and a menu that fits on screen reports its focused answer when exactly one label carries the focus colour.
- `daemon stop` clears a standalone daemon's stale discovery record after observing its exit on Windows. A failed removal of `daemon.json` now makes the command report an error.

## [0.5.11] - 2026-12-07

Parent notices now withdraw themselves once their condition ends, each parent has at most one unread notice per child, peer messages come first, and a held approval sends one notice instead of one per screen refresh.

### Changed

- Each parent has at most one unread notice per child. Answering a prompt, clearing a stall, ending the child or changing its parent withdraws the old notice. Peer messages come first in inbox reads and waits, which also report the number of live notices.
- A held Grok approval keeps its waiting age and sends one first notice across timer ticks, repaints, command expansion and resizing. A changed command starts a new episode. Hermes approvals also keep their age while their navigation timer ticks.

## [0.5.10] - 2026-12-07

Sessions can now be adopted by, or reassigned to, another live parent, with an audited handover, and parent notices are worded as notices rather than messages in mailbox nudges.

### Added

- Live sessions can adopt unparented children. Current parents can reassign them by CLI, MCP or HTTP. Each change queues a handover with the original age of any open pause. Mailbox policy can prevent delivery, and a later move supersedes a pending handover. Caller-supplied request IDs require the original daemon instance and parent revision.

### Changed

- Full mailbox nudges identify parent notices where the wording fits and include the child and kind when space allows. The compact Hermes line lists the ids. The inbox gives the full notice and reminder details.

### Fixed

- Mailbox nudges recognise the Antigravity composer when scheduled task rows appear above its footer.

## [0.5.9] - 2026-12-06

Parents now hear when the sessions they started are waiting or stalled, through notices and reminders in their ordinary mailbox, and the session list is framed as a session list rather than terminal screen content.

### Added

- Parents receive WAITING and STALLED notices and reminders in their ordinary mailbox. Outside parents can poll or wait on a verified claim.
- Profile and free-form starts accept a live parent session and an expected daemon instance. The dashboard includes a parent picker.

### Changed

- CLI, MCP and HTTP delegate starts inherit their verified calling session or outside claim. An outside free-form start without credentials for either can start unparented with launch origin `unattributed` and works against a running 0.5.5 daemon. Invalid proof or an invalid parent selection refuses the start. The authenticated dashboard and authorised chair profiles can start independently.
- Lists and parent notices keep the waiting age through a confirmed reflow of an identical decision. Any change to the visible prompt region or an accepted keyboard, mouse or paste chunk starts a fresh age and first notice at the next observation. A parent lost during publication leaves the confirmed child unparented. Failed notice dispositions retry after the prompt clears. The list pairs each scanned question with its own age. Parent, watcher and other metadata updates preserve each dashboard subscriber’s badge. The scanner captures accepted input and reads the current grid again if a resize overtakes the frame. Grok approvals keep every command row recognised by the 0.5.5 reasoning filter, including commands with a variable argument. When a Grok command’s upper boundary has scrolled away, the chooser requires a visible box marker to treat the text as a command. Lists, feed snapshots and notices settle idle claim expiry before reporting parent links, including those of retained completed children.
- A plain CLI or MCP start rediscovers a replacement daemon when the cached port refuses the connection. A lost reply ends the attempt.

### Fixed

- The session list is framed as a session list, not terminal screen content; terminal and peer message results keep their frames.

## [0.5.8] - 2026-12-05

Messages between sessions are framed as peer messages rather than terminal screen content, and terminal results keep their frame. This release also carries 0.5.7's fix for Windows console hosts left running after sessions end.

### Fixed

- Messages between sessions are framed as peer messages, not terminal screen content; terminal results keep their frame.

## [0.5.7] - 2026-12-04

On Windows, the console hosts of ended sessions are no longer left running when clean-up lookups time out on a busy machine: pending releases are retried in one periodic sweep and at daemon stop.

### Fixed

- On Windows, the console host of an ended session is no longer left running when its first clean-up attempts time out on a busy machine. Pending releases are retried together in one periodic sweep and once more when the daemon stops, and `daemon status` shows how many are still pending.

## [0.5.6] - 2026-12-03

Idle Hermes sessions receive message nudges again after newer turn summaries and day-long sessions, a long nudge is shortened so Hermes does not wrap it, and long profile names no longer push the dashboard launcher off screen.

### Fixed

- Hermes uses a shorter mailbox notice when it fits the current pane and the full notice would wrap. It keeps the full notice when both would wrap, so Hermes can submit it across hard-wrapped rows.
- Idle Hermes sessions receive mailbox nudges after turns with grouped tool counts or edited-file line totals, and when the idle footer shows days. The filtered reader keeps these summary and footer rows visible.
- Long profile labels, purposes and folder names now fit within the dashboard header. The profile list shows each label, with the purpose in a tooltip and beside the selected profile.
- On narrow dashboards, the Focus strip shrinks beside the primary pane. The heading, status text and header controls wrap at high zoom, including when the browser uses a wider font. Long unbreakable text in a profile purpose or recent folder can be read by scrolling the focused hint or button.

## [0.5.5] - 2026-11-30

Hermes sessions no longer receive a message line twice while a finishing turn repaints, and a Windows session start that fails on a slow console host check now says it can safely be retried.

### Fixed

- On busy Windows machines, when a session's program fails to start because the console host check takes too long, ShellPuppet now says the start can safely be retried.
- Hermes mailbox nudges no longer paste the message line a second time while a finishing turn repaints its composer, for up to 1.5 seconds after the queue key. A session that stays silent remains eligible for a later delivery.

## [0.5.4] - 2026-11-29

Configuration files that name Windows variables such as ProgramFiles(x86) are accepted again, so live configuration works on Windows, and idle Hermes sessions receive message nudges across rotating placeholders.

### Fixed

- On Windows, environment variable names such as `ProgramFiles(x86)` now work in session and launch profile settings, so the daemon accepts the configuration at startup and applies later edits live.
- Idle Hermes sessions now receive mail across rotating placeholders and initial screens without a welcome banner, and the audit log explains when an unknown composer holds a waiting message.

## [0.5.3] - 2026-11-29

Configuration changes apply to the running daemon without a restart, and message nudges are typed and submitted as one confirmed operation. Wrapped Antigravity drafts are submitted and a separate Codex Enter warns about the paste window.

### Added

- Configuration changes apply to the running daemon without a restart. The daemon validates the whole file, keeps every setting if an edit is rejected, and uses an accepted change from its next use: messaging, schedules, the launch rate, launch profiles and grants, command policy, the session environment, agent readings, prompt dialogs, idle time, audit capture, the viewer and the dashboard. Running sessions keep what they were started with. Only the daemon start wrapper and the MCP adapter settings still take effect at their next start. `shellpuppet daemon status` reports the accepted revision, rejected edits and those two settings.

### Changed

- ShellPuppet types and submits each message nudge in one operation. If the agent leaves the same line visible without confirming it, ShellPuppet presses only the submit key again (Enter, or Tab for a queued Hermes message). If the first submit leaves an empty composer without a signal, the message may be nudged again. The reminder refers to the same inbox message. A person's unsubmitted text holds delivery until the person submits or clears it, and clicks never interrupt a delivery.
- Permission to message is decided when a message is sent: an accepted message is delivered and stays readable even if permissions or the messaging switch change afterwards.
- Waiting notices now stay at the top of dashboard panes and the single-session viewer. Collapse the heading to see the whole terminal. The notice scrolls only when its content exceeds the available space.

### Fixed

- A nudge line left in a composer no longer blocks later nudges, and a message read through a wait while its nudge is being typed no longer strands the line.
- Wrapped text in Antigravity composers is recognised, so typed text and scheduled prompts that wrap are submitted.
- A separate Enter is sent immediately. During the Codex paste window, the key result warns that Codex may absorb Enter and recommends typing with submit.
- A live claim is never told to reclaim its name, on the launcher routes, the event stream or MCP.

## [0.5.2] - 2026-11-27

Mouse movement over a viewer or dashboard pane no longer types stray characters into sessions that use SGR mouse reports, and the local owner can list unread messages by age.

### Added

- The local owner can list unread messages by age without message text in the CLI or dashboard.

### Fixed

- Viewers and dashboard panes now restore the session's mouse encoding when they attach or reconnect, so moving the pointer no longer types stray characters into sessions that requested SGR mouse reports.

## [0.5.1] - 2026-11-26

Message nudge fixes: pointer input no longer holds or aborts nudges, a queued nudge is not repeated, and busy Claude Code sessions with background tasks are nudged. Also default-encoded mouse reports from the viewer and colour kept when the daemon starts from an agent tool shell.

### Fixed

- Sessions started from a daemon launched inside an agent tool shell no longer inherit that shell's `NO_COLOR` through an `"all"` dashboard profile or global passthrough. Explicitly named values remain available.
- Later messages no longer add a second queued mailbox nudge while the first still awaits an inbox read or an idle composer.
- Busy sessions with a background-task count in the mode line can receive queued message nudges.
- Viewer and dashboard panes now forward default-encoded mouse reports to the session byte-for-byte.
- SGR mouse and focus reports no longer hold or abort message nudges; an aborted nudge retains and audits its line, retries only when its original draft and unread messages are proven safe, and frees later nudges after all messages named by a stale line have been read.

## [0.5.0] - 2026-11-26

Submit by default for known agents, dashboard Auto fit, a confirmed daemon stop, a configurable launch allowance and fixes for Hermes, Codex and dashboard panes.

### Added

- `launcher.launchesPerMinute` sets the dashboard and granted session launch allowance from 1 to 60 starts per minute. It defaults to eight and updates when configuration changes.

### Changed

- New CLI and MCP clients now submit by default for listed built-in agents whose launched program matches the agent. Explicit false types only. Written Enter reports `unconfirmed` until a turn-correlated agent acceptance event exists; legacy response fields remain available.

### Fixed

- A delayed Enlarge fit no longer runs after the same dashboard pane is restored, preventing a duplicate take of its restored grid.
- Explicit submit to Codex is no longer withheld as "not seen" in fast mode, whose footer adds a word the check did not accept, or while a slash command suggestion is shown above the input.
- Auto fit now fits an above-floor dashboard pane when its live grid controller leaves. An explicit unheld resize lasts until a real layout change, deliberate Fit or later controller grid choice, including across a pane reconnect. A reconnecting pane registers its layout before fitting and retries one stale layout refusal.
- Dashboard pane headers keep a fixed height when labels, purposes or launch details are long. Truncated text and status remain readable through hover titles or the pane menu, including a visible cue for waiting and below-floor states. Narrow panes place extra controls in a scrollable menu so actions remain reachable in a short Focus strip.
- After a Hermes turn, waiting messages can be nudged when the completed summary lists extra activity and the grey footer clips a timer.
- Waiting time and stall alerts restart after input to a held prompt, including when the next prompt has the same question and choices. Redraws without input retain the timer.
- Codex recognises a repeated short prompt in its live composer when an earlier copy belongs to a completed turn. Grok recognises a padded welcome footer after typed send hints appear.
- Hermes welcome screens with hour and minute footer clocks now allow message nudges and exact wrapped drafts to be submitted.
- `daemon stop` waits for a new standalone daemon's process to exit before
  reporting success, or reports teardown still in progress after 65 seconds.
  An authenticated preflight keeps that guarantee when the shutdown response
  is lost. A requested restart hold survives a timeout after an accepted response.
- Shutdown cancels wider reads before session tree teardown. Temporary growth
  cannot apply to a removed session, including a Windows resize deferred until
  first output.

## [0.4.2] - 2026-11-25

Copying from programs that use OSC 52, recovery of a lost outside claim, submit outcome reporting and a launch allowance fix.

### Fixed

- Programs can copy text with OSC 52 for two seconds after you press the primary pointer button, type a character or use a supported editing or navigation key in the focused viewer or dashboard pane. Pasting ends that window. Hold Shift and drag to select text even when the program handles the mouse.
- The CLI and MCP show recovery advice alongside the existing claim error. A conflict on a held outside name gives both recovery commands. A request marked as coming from inside a session can read or release its outside claim without extending its idle time.
- A dashboard or granted session launch that fails to start no longer uses up the per-minute launch allowance. A pending start reserves a slot, a confirmed start is charged for sixty seconds, and a failed or cancelled start releases its slot at once.

### Added

- Explicit submit can report the result of the existing checks as `submitted`, `withheld` with a reason, or `unconfirmed`. If the reporting marker would exceed the request size limit, the client sends the original input.
- Recover a lost outside claim with `msg claim <name> --replace` or `replace: true` on `session_claim`. The new claim receives pending messages and any launch grant on the name. The daemon must write the audit entry before it can replace the claim and invalidate the old proof.

### Changed

- `audit.captureContent: true` no longer records typed input; it captures recognised terminal reports only. Typed input audit entries record their length, and requests with the reporting marker also record the outcome.

## [0.4.1] - 2026-11-24

Fixes for dashboard windows and for intermittent tests.

### Fixed

- Opening or reloading a dashboard window no longer disconnects another window once eight are open: a document proof is kept while any dashboard feed or session stream still uses it. At most eight unused proofs are kept, with 256 in total, and a new page gets a 503 with recovery instructions when every slot is in use. Revoking or replacing the credential still closes every feed and stream.
- Dashboard proofs are compared in constant time in the launch and grid-transfer paths, and a session stream echoes a subprotocol only when dashboard authentication admitted it.
- Intermittent tests: notice placement is checked against the delivered rows and deadlines, browser setup has its own readiness budget, and session identity reports are written atomically.

## [0.4.0] - 2026-11-23

Scheduled prompts for named sessions, a Hermes module and start folders in
session listings, with fixes to restart records, wrapped Codex lines and
Windows starts.

### Added

- `terminal_list` and `shellpuppet list --json` show each session's absolute start folder in `cwd`.
- Scheduled prompts for named sessions with UTC cron, live configuration reload and a read-only `schedule list` command.
- Hermes Agent: a module for Hermes sessions (agent label `hermes`): reasoning hidden from filtered reads, its replies, menus and command approvals recognised, idle and draft composers proven before typed Enter or a message nudge, and a message queued with Tab while Hermes is busy.

### Fixed

- `shellpuppet previous` records the conversation a Claude Code session switched to with `/resume`: the ShellPuppet MCP server reads its Claude process's own session record and reports the live id; when it cannot, the launch id is kept.
- Codex: a typed line or message nudge that Codex wraps at spaces, path separators or punctuation is recognised (using the same Unicode 15.0 line-break rules Codex uses), so Enter is sent once the complete draft is visible; text outside Latin-1 still has Enter withheld.
- Windows daemon starts from the Start menu shortcut and through a start wrapper: program lookup works whatever the case of the PATH variable, a failed start is logged and shown, the wrapped daemon no longer opens a console window, and wrapped restarts stay under the start lock and survive their starting client closing.

## [0.3.0] - 2026-11-21

Several dashboard windows, messages between sessions, session names and
roles, launches from sessions, and many reading and nudging fixes.

### Added

- Designate one dashboard window for agent and CLI starts, start profile
  sessions in their own window, drag panes between windows, and open empty
  windows with New window. Pop out now creates an ordinary dashboard window.
- Messages between sessions ([ADR-010](docs/decisions/ADR-010-messages-between-sessions.md)),
  off until switched on with a `messaging` section in `config.json` that says
  who may message whom. Named participants send and read messages through
  daemon routes, MCP tools (registered only while messaging is on) and CLI
  commands; outside callers take a claim on a name. Messages wait in a
  bounded in-memory mailbox; send results and outboxes show delivery states;
  idle outside claims lapse and their unread messages are marked not
  delivered. Audit and event records never hold message text.
- Type a fixed, rate-limited nudge line into a supported session when a
  message waits for it, through the normal input queue, naming the
  `session_inbox` tool. Before Enter the daemon rechecks the screen, the
  waiting messages and the terminal size. Idle Claude Code, Codex, Qoder,
  Muse Code, OpenCode, MiMo Code, Grok Build and Antigravity composers are
  recognised; Claude Code, Grok Build, Muse Code and OpenCode sessions are
  also nudged while they work, once the composer is free, so the line is
  queued. A program whose composer cannot be read is left alone.
- Show owner-wide messages in the dashboard with session and group filters,
  safe text display and unread counts on panes.
- Give each session its own instance identity and secret
  (`SHELLPUPPET_SESSION`), verify its client calls, and show parent sessions
  in lists and the dashboard feed.
- Name sessions: a Name box in the dashboard launcher, numbered repeats, and
  renaming live sessions, which updates the pane and the messaging address
  together. Sessions show a chair or delegate role; chair is set only by a
  launch profile, and messaging groups can match by role.
- Let named sessions and outside claims granted in `launcher.sessionLaunch`
  launch owner-configured profiles, including a conversation to resume.
  Before a restart the daemon saves its live profile sessions and known
  conversation ids for a granted supervisor to relaunch (`shellpuppet
  previous`), and active launcher claims survive orderly restarts. Daemon
  records on Windows are owner-only, and claim proofs are stripped from
  child environments.
- Read a clipped terminal dialog at a wider grid with `terminal_snapshot` or
  `snap --wider`, then return the grid and dashboard control to their
  previous state.
- Show a session that stops on an error from its model provider as stalled,
  in session lists and the dashboard, wake `--stalled` / `stalled: true`
  waits for it and tell its supervisor. Recognised: MiMo refusals, output
  limits and failed requests, other idle error blocks (including long ones
  whose marker scrolled away), and a persistent OpenCode or MiMo Code
  server connection loss.
- Opt in to waiting for a delegate agent's known ready signals at start, with
  early returns for questions and exits and a time limit that leaves the
  session running.

### Changed

- Agent-specific knowledge (reading signatures, prompt shapes and dialogs,
  Muse's input rules) now lives in one module per harness under
  `src/agents/`, as ADR-006 describes. Prompt detection still runs every
  harness's shapes in every session, so a prompt painted by a program running
  inside an agent is still caught.
- Sessions resolve their agent once from the explicit agent or the program
  name, falling back to `generic`; lists and start audit entries show it.
  Starting Muse by its program name applies its input rules as an explicit
  agent does.
- The dashboard's profile list shows each profile's purpose in brackets after
  its label.
- A failed screenshot says which capture step failed, how long each step took
  and what state the browser was in. It never includes the picture.
- Session identity is checked on client-token WebSocket upgrades, and daemon
  audit records stay free of inherited caller identity.

### Fixed

- Submit a launch command typed at a shell prompt before the agent starts;
  once an agent's composer is on screen, wait for a typed line or paste
  placeholder to settle and send Enter only with proof that the composer
  holds exactly that line, with at most one safe retry.
- Never type an unconfirmed message nudge twice; a pending line is submitted
  with the submit key alone once the composer shows it exactly once, and is
  left for the person if they have typed since. Nudge again when a new
  message arrives after an unanswered nudge, and let one recipient's failure
  not stop the others.
- Show the Windows folder picker in front of the dashboard when Browse is
  clicked.
- Keep full-screen sessions alive when a wider read grows the grid after an
  earlier shrink, and stop text from a wider layout lingering past the right
  edge after a full-screen program's grid narrows.
- Bound viewport repair after a resize and end only the affected session if
  terminal rendering fails; repair missing rows after a scrolled screen grows,
  a terminal emulator fault that could stop the daemon on the next output;
  keep ending sessions and closing panes safe while their last output is
  still being drawn.
- Keep waiting alerts and other notices clear of the prompt they announce and
  steady while a terminal repaints.
- Dashboard grid control: a pane takes its grid when the controlling window
  releases it during a move to another window, the human's grid survives
  socket loss, reload and reconnects, Auto fit retries after a lost request,
  and screens below the 80 by 24 floor stay wholly visible with consistent
  text after font or display-scale changes.
- Prompt and dialog reading: Grok Build permission boxes (edit-pattern
  actions, wrapped commands, a question scrolled off the screen) keep their
  choices and command rows while reasoning stays hidden; OpenCode and MiMo
  Code question panels clipped by the terminal height report the visible
  choices; Muse Code's tool-action and two-choice command approvals read as
  waiting; Qoder suggestions and drafts no longer read as choices.
- MiMo refusals are recognised on narrower screens and with modern footers,
  grey suggestions and expandable tool panels, and stay stalled when the
  screen narrows and widens.
- A message wait for `from` set to a name now returns.

## [0.2.1] - 2026-11-05

Safer planned restarts, and a dashboard fix for windows that close.

### Added

- `daemon stop --hold` pauses automatic starts during a planned rebuild;
  `daemon restart` keeps the start lock through the replacement start and
  makes clients wait for the replacement while the old daemon is stopping.
  Clients identify the replacement by its daemon instance id, use a fixed
  wait bound, and resume starts if the process performing a restart has gone.

### Changed

- `/health` also returns the daemon's instance id, so a client can tell a
  replacement daemon from the one it was talking to.

### Fixed

- A dashboard window that has just closed can no longer claim its panes back
  with a late roster. Its panes stay with the windows still open, while a
  duplicate window for the same screen and a reloaded window stay eligible.

## [0.2.0] - 2026-11-04

The dashboard: every session as a pane, across more than one screen, with
launch profiles to start sessions from it.

### Added

- `shellpuppet dashboard` opens the dashboard in ShellPuppet's isolated browser
  profile and prints whether a window opened, never the URL or grant. The
  daemon's dashboard opener never falls back to the default browser: a window
  that cannot open revokes the grant and fails the command, with a message
  naming `viewer.browserPath`.
- The dashboard page shows passive terminal panes from the live session feed.
  Auto uses an even grid while panes meet the 80 by 24 floor, then a large
  pane and strip; Grid and Focus are available too. Pin, reorder, attention,
  navigation with a configurable shortcut, text size, Fit, Enlarge and Restore
  work in the page. Layout
  and font changes leave the PTY grid alone; deliberate geometry acts take
  it. Covered and scrolled-off panes disconnect until visible again. Browser
  WebSockets that omit both Fetch Metadata headers work with the exact Origin
  and page proof checks.
- The dashboard page's human controls. Terminal mode types into the focused
  pane. The configurable `Ctrl+Shift+A` prefix enters navigation and is not
  sent to the session; `Ctrl+\` is not that prefix. Kill is one menu action
  away from the pane header, not a header icon, and sends one
  `DELETE /sessions/<id>` with the dashboard cookie and the page proof. That
  kill is audited as `dashboard`. The same cookie still cannot shut the daemon
  down, mint a viewer link, take a screenshot, read the environment report,
  start an arbitrary command, or call an HTTP input or key route. The page
  lists profiles from `GET /dashboard/profiles` and starts one with
  `POST /dashboard/launch`: a profile name and, where the profile offers
  folders, a folder name. It never sends a command. The response's `open`
  value adds the pane (`grid`), focuses it (`focus`) or pops it out
  (`window`). Pop out opens that pane in its own window at
  `/dashboard#pop=<id>`, with no grant in the URL. The window can be made
  full screen, and closing it returns the pane to its place in the grid.
  Restart is offered only for a session this page started from a profile, and
  it repeats that profile and folder. Copy session id copies the id only.
  An ended pane stays until it is dismissed or the existing reap removes it.
  Mode, order and pin stay in `localStorage`. The profile and folder a start
  used stay there too. Nothing is written to the daemon home or to
  `config.json`.
- The dashboard can assign panes across several windows. It asks for screen
  permission only on an Allow screens click, opens at most one window per
  click, places granted windows in each screen's available rectangle and
  offers an unplaced window when placement is unavailable. A blocked popup
  leaves its button available. Browser windows share the dashboard cookie,
  coordinate their roster and pane assignment over `BroadcastChannel`, and
  return panes when a window closes.
- The dashboard's launch API can start a session from a profile you write in
  `launcher.profiles` in `config.json`, and from nothing else. `GET
  /dashboard/profiles` lists the profiles and any entry that did not load;
  `POST /dashboard/launch` takes a profile name and, when the profile offers
  them, one folder name. The body cannot supply a command, arguments, a path
  or an environment value. Global policy and the profile's own allow and deny
  lists see the real command before the Windows shell wrap, and the command
  is resolved to the file that runs. The route accepts eight starts in any
  sixty seconds and refuses at thirty-two live sessions
  when `policy.maxSessions` is unset; a configured cap replaces that number.
  Sessions start clean, plus the names a profile lists in `envFromDaemon`,
  copied from the daemon's environment. The response and the audit line carry
  the names, never the values. The started session's id and the profile's
  `open` value are returned. An invalid profile is named in `daemon.log` and
  left out, and its siblings still load. With no launcher, the dashboard is
  watch-only. A profile's `command` is resolved
  to an absolute executable before the session starts (a bare name on `PATH`
  only, never the session's folder; a relative path with a separator from the
  profile's folder); one that cannot be resolved refuses the launch and starts
  nothing, and the audit records the resolved file beside the written command.
  The route takes only `application/json`, answers malformed JSON with 400 and
  an oversized body with 413, and audits a missing or foreign `Origin` as
  `origin`. `envFromDaemon` copies only variables the daemon's environment
  holds as strings, and a variable reserved for a connected feature's
  credential never reaches a session. The page's start control comes later.
- New sessions open in the dashboard by default. The daemon opens one isolated
  dashboard window when needed and waits for it to connect before trying another.
  If the window cannot open, the start still succeeds and returns a viewer link.
- `shellpuppet desktop` starts or reuses the daemon and opens the dashboard only
  when no dashboard page is connected. `desktop --install` adds or updates a
  per-user Start menu shortcut on Windows or an application launcher on Linux;
  `--uninstall` removes it. A redeemed dashboard grant leaves the address bar
  and history, and a page without a valid cookie explains how to start again.
- Muse Code 1.4.14 has a built-in agent signature for filtered reasoning,
  latest-turn answers, its workspace trust menu and its approval menus, with
  two or three choices, in stages, at any width and with long commands that
  wrap. An empty composer showing Muse's hint is read as empty, so results
  return the answer above it, and typed text not yet sent is reported as
  `prompt-typed`. An approval menu whose heading is not bold counts as a
  question once it has stayed unchanged for 1.5 seconds, because Muse draws
  it a moment before its keys work. Text sent with a final Enter is written
  first and the Enter 400 ms later, because Muse ignores an Enter that
  arrives with the text; later input, keys and resizes wait behind it.
  Versioned `muse-bin` executables are recognised, as are sessions started
  with `agent: "muse"` through a launcher script.
- `daemon.startWith` runs a configured wrapper when a missing daemon starts.
  An optional environment condition and direct overrides support clients
  already running under a secrets tool. Daemon status reports whether its
  start was wrapped. Windows wrappers must be executable programs rather than
  batch files, and failed wrapped starts clean up the spawned process tree.
  Daemon starts are now serialised per ShellPuppet home through a local
  endpoint that the operating system releases if the starting client dies;
  other clients, `daemon stop` and `daemon restart` wait for a pending start.
- Dashboard launch profiles accept `"envFromDaemon": "all"` to pass the
  daemon's environment to sessions a person starts from that profile.
  Connected feature credentials, ShellPuppet's own variables, `NODE_OPTIONS`
  and malformed variable names stay out;
  client-token starts are unchanged.
- A profile with `"cwd": "ask"` may set `"folders": "any"` to accept an
  existing local folder chosen by path or the desktop picker. Its dashboard
  box offers recent paths and configured root folders together. The picker
  requires the dashboard credential and page proof, allows one dialog at a
  time, and times out after ten minutes.
- Focus and Grid pane boundaries can be dragged or moved with the keyboard.
  Grown panes fit on release; shrunken panes keep their terminal grid. Track
  sizes survive a reload in their own window and reset with Auto or Grid.
- `terminal_wait` can watch for prompts across every live session or a chosen
  list, returning compact waiting details without screens. `now: true` polls
  once. `terminal_list waitingOnly: true` and `shellpuppet list --waiting`
  expose the same view; `shellpuppet wait --prompt` accepts no id or several.
  Filtered views omit question and options. Single-session waits retain their
  existing response.
- Auto fit is on by default in the dashboard. It remembers the toggle and
  refits visible panes after layout or window changes settle, respecting the
  80 by 24 floor and geometry held by another client.
- One remembered dashboard text size control applies to every pane and window.
  `dashboard.fontSize` sets its initial size when the browser has no saved choice.
- Dashboard error banners have a Close button and close on Escape outside a
  terminal. A valid shortcut clears a previous shortcut error.
- Dashboard profiles can offer immediate folders from `folderRoots` alongside
  named folders. The page filters choices, starts the selected one on Enter,
  and keeps recent folders per profile for one-click starts. The daemon
  validates real paths at launch and refuses escaped or removed folders.
- The dashboard has its own one-use grant, which lives for five minutes and is
  minted only by the daemon. `POST /dashboard/open` (client token) mints it and opens
  the page in the isolated browser profile, never the default browser. The grant is not returned to the
  caller. A top-level navigation to `GET /dashboard` redeems it for an
  `HttpOnly` `sp_dash` cookie. That cookie may open the dashboard page,
  `GET /sessions` and `/dashboard/events`. Each accepted navigation embeds a
  fresh proof. `GET /sessions` requires `X-ShellPuppet-CSRF`. The events
  socket requires the `sp-csrf` subprotocol. While that socket is open, a
  session start does not open a per-session viewer window.
- A dashboard pane opens `/sessions/<id>/stream` with the `sp_dash` cookie and
  the `sp-csrf` subprotocol, under the same Origin and Fetch Metadata rules as
  `/dashboard/events`. The dashboard credential is always passive, whatever
  the query says: the pane adopts the session's grid, does not take it on
  connect, and does not inherit it when another socket leaves. A `resize`
  without `take` is ignored. A `resize` with `take: true` (what Fit, Enlarge,
  Focus and Restore send) sets the terminal size, clamped at 400 by 150,
  tells every watcher, and is audited as `dashboard`. Keystrokes on that
  socket are audited as `dashboard`. `drive=0` is the opt-out for a viewer or
  client-token socket only, and `drive=false` is not a spelling. The echoed
  subprotocol names the dashboard credential; a client token on the same
  request selects none. A read-only viewer cookie does not become a dashboard
  credential. The cookie still does not open `/events`, a raw start, a
  shutdown, a screenshot, a viewer mint, or an HTTP input or key call.
  `DELETE /sessions/<id>` is the kill, and it needs the document proof.
- `hideReasoning` now covers screenshots and session lists, including their CLI
  commands. Screenshots blur and dim reasoning rows in the image and replace
  their row text. Filtered lists omit waiting prompt questions. Filtered waits
  report questions and options only from their filtered screens, and prompt
  stall logs omit question text. MCP instructions explain when to use the flag.

### Changed

- Root folder listing uses asynchronous reads and omits dot-prefixed folders,
  links and common Windows system folder names. The Windows Hidden attribute
  is not read. Folder picker helpers run from fixed system paths and are
  cancelled on timeout or daemon shutdown. A mapped drive letter may still
  name a network drive.
- Dashboard panes fill their tile at the 400 by 150 grid cap.
- Dashboard panes fill their tile at the 400 by 150 grid cap. Auto fit refits
  after a settled outside resize, but follows a client that resizes again
  within ten seconds. Followed and held grids scale down to 6 px, then scroll
  when still larger than the pane. Shift+wheel and horizontal wheel movement
  scroll the pane while plain wheel reaches the terminal. Focus and typing
  keep the scrolled view steady, and the guidance note wraps. Text
  stops growing at 40 px; Fit restores the chosen text size.
- Renamed `viewer.launchMode: "none"` to `"no-window"`; `"none"` remains an alias for existing configurations.
- node-pty 1.2.0-beta.18 creates a Windows session's program only once its
  ConPTY output worker has connected: a few hundred milliseconds after the
  spawn returns, and five seconds at most, a bound node-pty adds.
  The start contract is unchanged from the outside: a start still answers
  only once the program exists, so the `pid` in a start response (over HTTP,
  `terminal_start` and `shellpuppet start --json`) is the program's real pid,
  never 0. A start whose program Windows could not create fails as before
  the upgrade (HTTP 500, "Failed to start session", with Windows' code in
  the message). A start whose output worker never connected in those five
  seconds fails with the same status and shape and a message that says so;
  under node-pty 1.1.0 such a start waited instead. Either way no session is
  left behind, and none is listed while the start waits. A kill of a session in its first moments waits the same
  way before its process tree is ended, and the daemon's shutdown kills
  every tree only once every program exists, so a teardown is still awaited
  and verified.
- node-pty now ships Linux prebuilt binaries (glibc, x64 and arm64), so a
  compiler is needed only where none matches (another architecture, or musl
  in place of glibc). `npm install -g --allow-scripts=node-pty shellpuppet`
  stays the documented Linux install, and where no prebuilt matches it is
  still what builds node-pty.
- The variables a caller may name at start are listed in config `envNames`, at
  the top level, read by both `terminal_start`'s `envNames` and `shellpuppet
  start --env-name`. A config that still uses `mcp.passEnv` passes nothing and
  is reported.
- When the daemon answers a request with its catch-all 500, the line it
  writes to `daemon.log` holds the error's stack and the request's method and
  path. The query, the headers and the body are left out: a query can carry a
  viewer grant, and a header the client token. For an absolute-form target
  the path is logged without the scheme and authority.
- An overrun of a built-in signature's regular-expression time budget, dialog
  or agent, is logged as `signature set aside`, with nothing to change: it is
  tried again in a minute. An overrun of an entry from config is a
  `CONFIG PROBLEM` that asks for simpler patterns.
- On Windows, a start with `shell: false` (`--no-shell`) is refused with a
  400 unless the command resolves to an `.exe` or a `.com` file. A `.cmd`,
  `.bat`, `.ps1` or extensionless script is refused, and so is a path whose
  file name contains `:`, which names an alternate data stream. The 400 for
  a script says to run it through the shell or to name its interpreter. A
  command that contains a path separator and is not absolute is resolved
  from the session's working directory, and that absolute path is what is
  checked and started. A bare name is found on PATH.
- A session started without `cwd` starts in the folder of the client that
  asked for it: `terminal_start` sends the MCP server's working directory and
  `shellpuppet start` the shell's, and a relative `cwd` is taken from there. A
  direct `POST /sessions` with no `cwd` starts in the user's home directory.
- The auto-started daemon runs in the user's home directory, so it holds no
  client's folder open (on Windows, a folder a process runs in cannot be
  deleted or renamed).

### Fixed

- `terminal_wait` and `shellpuppet wait` with `debounce` now settle once the
  condition holds continuously, even when a busy timer keeps repainting.
- Dashboard relayouts now settle session and window assignments before taking
  pane grids, avoiding intermediate resizes when sessions move between windows.
- Dashboard windows return sessions promptly when a window or its session feed
  closes. A late roster from a closed feed cannot reclaim them, while a
  reconnected or reloaded dashboard joins the share again. Documents with the
  same screen ID share sessions separately.
- `terminal_wait` and `shellpuppet wait` with `hideReasoning` now match text and
  regex only on the filtered screen.
- Filtered screenshots repair extra replay text left by terminal serialisation
  after a wrapped row is deleted, so the frozen browser picture matches the
  daemon's rows on active inline screens.
- Direct Windows starts (`--no-shell` or `shell: false`) now preserve literal
  arguments which begin and end with double quotes and contain spaces.
- Dashboard windows retain their session share through slowed browser timers,
  hand sessions back on close, spread overflow by readable capacity and refit
  panes in the window that receives them.
- `terminal_screenshot` and `shellpuppet screenshot` with `hideReasoning` now
  work on screens that keep changing, such as an agent's running timer or an
  idle animation: the picture is taken of the same frozen screen the filter
  read, instead of failing with "The screen changed". The CLI help lists
  `--hide-reasoning` for `screenshot`.
- `hideReasoning` now hides reasoning lines that the terminal wrapped onto
  further rows, on every reader (snapshot, last lines, find, wait, result and
  screenshots). A wrapped row always belongs to the line it continues, so a
  long answer keeps all of its rows.
- A dashboard window keeps driving its sessions' grids when a pane briefly
  reconnects after a relayout, such as Enlarge and Restore or another session
  closing, instead of falling back to following. Every grid take is
  acknowledged, so a pane never repeats a take, and a session that exits on
  its own releases its grid owner.
- Windows starts now retry once when node-pty 1.2.0-beta.18's ConPTY output
  worker misses its connection bound, after the failed console host is confirmed
  ended and node-pty's worker-disposal interval has passed. A start cancelled
  during either attempt fails, and other start failures are returned without retry.
- Dashboard profiles using `envFromDaemon: "all"` no longer inherit agent CLI
  session markers from the process that started the daemon; `SHELLPUPPET_HOME`
  remains available to the launched session.
- Root folder lists omit dot-prefixed directories and common Windows system
  folder names. Rooted launches fill `{folder}` and record the selected folder
  in the start audit.
- A Windows console host that is already gone when cleanup lists it is now
  logged at info level. A session kill can leave no host for the later list;
  ambiguous matches and failed cleanup still warn.
- A daemon on Windows no longer crashes when two sessions end at the same
  moment. `node-pty` is pinned to 1.2.0-beta.18 (the beta VS Code pins,
  `^1.2.0-beta.18` in its `package.json`, checked 30/10/2026): its exit
  watchers once removed their terminals from a list every terminal shares
  with no lock (microsoft/node-pty#921, fixed by #922 in 1.2.0-beta.13), and
  one unlucky pair of exits could end the whole daemon with every session it
  was running. The mutex arrived in 1.2.0-beta.13; the pin is beta.18.
  Windows needs ConPTY for every session now: Windows 10 version 1809
  (build 18309) or later, as node-pty requires; on an older build a start is
  refused with the minimum named, where node-pty 1.1.0 fell back to winpty.
- Every MCP result frames all text read from a terminal (screens, prompt
  questions and options, results) as untrusted data, between boundary lines
  that carry a random value drawn fresh for each result, so a program cannot
  print the closing line. A line on screen that imitates a boundary is shown
  with a leading backslash. This covers the single-session and multi-session
  waits, both list forms and `terminal_result`.
- On Windows, the console hosts queued in one batch are ended by one
  asynchronous PowerShell, off the daemon's thread, so the daemon keeps
  answering `/health` and its other sessions while that call runs. The
  process is ended only by the handle opened, by reading it, before the name
  and creation-time checks, and only when it is still the listed host. A call
  that omits the creation time is refused and leaves the process running.
- A viewer's waiting and connection notices sit in the half of the terminal
  away from its cursor, scroll within at most one third of its height, and let
  clicks through to the terminal. Its identity strip keeps a fixed height, so
  badge changes do not resize the session. A repaint of the same prompt keeps
  its waiting age and stall alert; a short redraw gap does not clear it, while
  a prompt still missing after one second clears without waiting for the next
  five-second scan. (#41)
- OpenCode and MiMo Code question menus now report their wrapped question and
  numbered choices as a waiting prompt. The menu survives `hideReasoning`, and
  filtered session lists omit its question text.
- On Windows, a waiter for console-host cleanup now waits for every running
  batch when process lists overlap. Finishing one list no longer reports the
  queue settled while another session's host is still being checked.
- On Windows, a session's console host (`conhost.exe`, or `OpenConsole.exe`
  when that is the host in use) is ended after the session ends, whether its
  program exited or the session was killed, instead of running until the
  daemon exits; a long-lived daemon with many sessions held one host, about
  8 MB, for each. The session records the time immediately before and after
  its spawn, during which the host is created; after the end, one list of the
  daemon's children names the host whose creation time falls in that exact
  window, and ends that one process. Sessions that end within a few
  hundred milliseconds share the list. The list is a short-lived PowerShell
  `Get-CimInstance` that compiles nothing; it is on no path a caller waits on,
  and takes about ten seconds. Zero or several hosts in the window, or a list
  that fails or times out, ends nothing. The daemon's own pseudoconsole handle
  stays open until the daemon exits, and the host is given no
  CTRL_CLOSE_EVENT.
- A dialog signature, built-in or from config `prompts.dialogs`, whose
  pattern runs past the regular-expression time budget is set aside for a
  minute and then tried again, as an agent signature is. The budget is
  wall-clock time, so on a loaded machine an ordinary pattern can overrun it
  once. Each overrun is reported in `daemon.log`.
- On Windows, a resize made before a session's first output, by a viewer or
  `terminal_resize`, is dropped when the session's program has ended by the
  time that output arrives, and the daemon and its sessions keep running.
  A resize asked for once the program has ended, before the session's exit
  has followed, is answered over HTTP and `terminal_resize` with the 409 a
  session that has exited gets. A viewer's is not answered, so a page whose
  window does not fit the grid does not ask again; the session's exit follows
  within about a second.
- `shellpuppet daemon status`, `daemon stop` and the stop half of `daemon
  restart` never start a daemon. When the daemon has gone between being found
  and being asked, `status` reports `not running` (`{ "running": false }`
  with `--json`), and `stop` reports it as not running. Every other verb
  still starts a daemon in place of one that has gone. The start half of
  `daemon restart` is the one start that verb makes.
- The viewer window and the screenshot browser are started with switches,
  documented in Chromium's source, that ask the browser to make no background
  requests of its own: background networking, component updates, built-in
  extensions' background pages, default apps, Domain Reliability, sync,
  metrics and crash reports, the variations seed, proxy auto-detection, the
  Optimization Guide's hints and models, and network time queries. A fresh
  Chrome still contacts a few of its services that these switches do not
  reach (design §5 says which).
- Screenshot browser profiles no longer pile up. Each capture's profile
  folder is made in `capture-profiles` in the ShellPuppet home; one that
  Windows will not let go of as the capture ends is tried again after 30
  seconds and after 5 minutes, and the daemon removes what is left as it
  starts: folders with a capture's name, untouched for 10 minutes.
- The daemon answers `/health` and every request while it detects the browser
  for the viewer window, which it begins as it starts. The paths
  chrome-launcher checks first are tried by file access alone. On Windows
  that list is chrome-launcher's whole search, so no further lookup runs. On
  macOS and Linux the rest of the lookup runs in a child process, and a
  lookup that times out, crashes or prints something other than a JSON list
  is logged once. The browser found is the one chrome-launcher ranks first.
- `hideReasoning` never hides a question the program is waiting on. The rows
  the prompt detection claims for that question, and the border rows beside
  them, stay, for every signature. Grok's own rules also stop on the box's
  question row (`│  > `, two spaces between the bar and `>`), its command rows
  and its option rows, so the box keeps those even when detection claims
  nothing. The composer row is `│ >` with one space, and it is not that
  question. A numbered list in the reasoning is not claimed when a question
  with nothing below it is the only reason it looked live and the list sits
  inside a reasoning block that began above the question. A one-line reasoning
  summary drawn between a question and its options stays hidden. The older
  Grok box, whose command is plain bar text above the radios, keeps that run
  when a bare bar or a reasoning start closes it off from the reasoning above
  and the run carries command evidence: the box's `│  > ` question row, a
  `$`, or a `:` continuation. The limits: a row shaped as a Grok option
  (`1 (○)`, `2 (•)`) stays even when the reasoning drew it, because the
  signature keeps that shape when detection claims nothing; a filled radio
  inside another program's reasoning stays, because that glyph is what shows
  a selector is live; a blockquoted numbered list drawn as `│  > 1.` stays,
  because that row is also the box's question row and a sign-in marker; a
  letter menu at the end of a reasoning block stays, because its letter keys
  are what show a selector is live and dropping the claim would hide a real
  one; a run of plain bar text stays with the reasoning when nothing closes
  it off, or when it carries no command evidence, because that run is the
  same shape as the reasoning. A wait result carries the question and the
  options. The rows the filter uses are not part of it.
- On Windows, a session whose input pipe refuses a write once its console
  host has gone (`write EAGAIN`), or whose output worker or output socket
  fails, has the failure logged once, and the daemon and its other sessions
  keep running.
- On Windows, a session's kill ends the session's processes with its tree
  kill alone. node-pty's own kill ends no process and starts no helper
  process, so it never ends a process, or a whole console of them, found by a
  pid the session's program no longer holds, and it cannot stop the daemon by
  failing to start one.
- On Windows, a session that ends because its output socket failed, while
  its program runs on, ends that program and its tree at once and logs it.
  Its `exitCode` stays null. The viewer, the list and the 409 say the session
  ended because its output failed, not that the program exited. A kill, the
  reap and stopping the daemon walk the tree of any such program whose end has
  not been seen.
- An error on a connection whose WebSocket upgrade the daemon refused, or a
  connection the daemon's HTTP server could not accept, leaves the daemon
  running; the second is logged.
- On Windows, input or a key sent over the API to a session whose input pipe
  has failed is answered with a 409 that says so and to kill the session and
  start it again (a session that has already exited still gets the 409 that
  says it exited).
- On Windows, a viewer typing into a session whose input pipe has failed is
  told once, and one that opens afterwards is told as it connects; the page
  says that the session's input has failed and to kill it and start it again,
  and nothing typed there is written, audited or logged.

## [0.1.0] - 2026-10-30

The first public release.

### Added

- A per-user daemon that owns real terminal sessions: a real PTY (ConPTY on
  Windows) rendered through a real terminal emulator, listening on
  `127.0.0.1` only and shared by every client the user runs on the machine.
- An MCP server with twelve tools (start, snapshot, type, key, wait, find,
  result, list, resize, screenshot, viewer-url, kill) and a CLI with a verb
  for each, spelled `snap` for the snapshot. A tool refuses a parameter it
  does not define, naming it.
- Reading an agent CLI without its reasoning: `terminal_snapshot`,
  `terminal_find` and `terminal_wait` take `hideReasoning`, and
  `terminal_result` returns the answer that ended the latest turn and nothing
  else. Signatures for Claude Code, Codex, Qoder, OpenCode, MiMo Code, Grok
  and Antigravity are built in, and config `agents.signatures` adds others.
  `terminal_start`'s `agent` (CLI `--agent`) names the CLI a session runs. A
  session with no signature is refused, never shown unfiltered.
- Waits on text, a regular expression, quiescence or a permission prompt,
  with a time budget on caller-supplied patterns so one pattern cannot stall
  the daemon.
- Detection of permission prompts in driven agent CLIs, and of the select,
  multi-select and confirm steps drawn by `@clack/prompts` (the create-vite
  and `sv create` wizards, MiMo Code's folder-trust question), with sessions
  that sit on one flagged and the viewer badged.
- Permission dialogs that a program draws inside its own screen, with its
  choices as a row of buttons, recognised by signature: OpenCode's and MiMo
  Code's are built in, and config `prompts.dialogs` adds others without a
  release.
- Variables from the client's own environment passed into a session it
  starts, only those a person has listed: per agent CLI in config
  `agents.passEnv`, which a session started as that agent receives with
  nothing named at start, and for other programs in config `mcp.passEnv`,
  named at start (`terminal_start` `envNames`, `shellpuppet start
  --env-name`). Names are recorded; values never appear in tool results, the
  CLI's output, logs, the audit trail or the viewer.
- `shellpuppet start --no-viewer` opens no viewer window, for a short scripted
  session nobody needs to watch; `viewer-url` still gives a link to it.
- Sessions start with a clean environment: a minimal functional set rather
  than the daemon's whole environment, which is whatever the client that
  auto-started the daemon had (ADR-008).
  - Config `sessionEnv` adds names to it, or with `"passthrough"` hands on
    everything. Under passthrough the daemon names the credential-shaped
    variables it passes on, in `daemon.log` and `daemon status`, and never
    shows their values.
- A browser viewer on the same session for a human to watch and type into. A
  window opens when a session starts, and the caller is given a link only when
  none opened, or on request. Viewer links work once and expire after five
  minutes; read-only links are enforced by the daemon; the human's window sets
  the grid unless the session holds it.
- Screenshots of the viewer through a headless Chromium-family browser.
- Installs under npm 12, which runs a dependency's install scripts only when
  allowed:
  - ShellPuppet has no install script of its own. It restores the execute bit
    on node-pty's macOS helper itself.
  - On Linux, install with `--allow-scripts=node-pty` so that node-pty is
    built.
  - When node-pty cannot open a terminal, starting a session says what to do,
    and the daemon keeps running.
- Token authentication, `Host` and `Origin` checks, a command policy
  (allowlist or denylist), an audit log that keeps a viewer's automatic
  terminal replies apart from what people type, and a kill that ends the
  whole process tree.
- No telemetry, usage reporting, crash reporting or update checks, and no
  outbound path at all: nothing leaves the machine unless a person sends it or
  switches it on.

## [0.0.1] - 2026-08-25

A placeholder that reserved the package name. It contains no functionality;
install 0.1.0 or later.
