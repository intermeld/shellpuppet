# Roadmap

What's being worked on now, what comes next and what's further off, without
dates. This page states intent, and it moves as work lands and as feedback
arrives; the commitments the project makes are in [VISION.md](VISION.md). An
idea that becomes agreed work appears here before it ships. If something you
need is missing, say so: [SUPPORT.md](SUPPORT.md) says where.

## Shipped

The [CHANGELOG](CHANGELOG.md) lists every release, and the README says
[what to expect from the latest one](README.md#day-one).
Releases carry npm provenance through trusted publishing from the first.

- **One window for all your sessions** (0.2.0). A dashboard that holds the
  sessions as panes, spreads them across screens, and lets you pop out a pane
  into its own window. Each pane shares the single-session viewer's terminal
  client. See
  [ADR-009](docs/decisions/ADR-009-dashboard-and-sessions-you-start-yourself.md).
- **Sessions you start yourself** (0.2.0). Start a session from the
  dashboard's launch profiles and work in it, then hand it to an agent over
  MCP or let one join you: a session is the same thing whoever started it.
- **Several dashboard windows** (0.3.0). One window takes new starts; drag
  panes between windows; open empty windows; Pop out makes an ordinary one.
- **Messages between sessions** (0.3.0). Any named session can message another,
  whatever agent runs in either; messages wait in a mailbox the daemon keeps and
  are read with an inbox tool, and a free composer gets one fixed line saying a
  message is waiting. Off until you switch it on, with who may message whom in
  your configuration
  ([ADR-010](docs/decisions/ADR-010-messages-between-sessions.md)).
- **Session names, roles and identity** (0.3.0). Each session has its own
  identity and parent, a name you can change, and a chair or delegate role.
- **Launches from sessions** (0.3.0). A session or claim you grant can launch
  your profiles, and relaunch the sessions a restart ended.
- **Sessions that stall, noticed** (0.3.0). A session stopped on a provider
  error is shown as stalled, wakes stalled waits and tells its supervisor.
- **A module per agent CLI** (0.3.0), internal: what is specific to one program
  lives in its own module in this repository
  ([ADR-006](docs/decisions/ADR-006-per-agent-modules.md)).
- **Scheduled prompts** (0.4.0). Set a UTC schedule for a named session in your
  configuration; changes apply without a restart. Choose whether to skip a busy
  turn or queue the prompt when the agent supports it. The audit records the
  daemon's own input.
- **A Hermes module** (0.4.0). Reading, prompt detection and nudges for Hermes,
  an agent meant to run for a long time.
- **Live configuration** (0.5.3). Changes to your configuration apply to the
  running daemon without a restart.
- **Submit by default** (0.5.0). Text typed for a known agent CLI is
  submitted and the outcome reported, with each agent's module deciding when
  its composer is ready.
- **Auto fit** (0.5.0). Dashboard panes follow their window's size.

### Releases

The [CHANGELOG](CHANGELOG.md) has the full notes for each one.

- **0.5.31** (2026-12-31). Dashboard windows that reopen at a usable size, steadier starts and sends on Windows, and more keys with Shift, Alt and Ctrl.
- **0.5.30** (2026-12-28). Unsent text and quiet sessions shown in the list, no console hosts left behind on Windows, and messages for new Grok sessions.
- **0.5.29** (2026-12-27). Dashboard windows and sessions back in place after a restart, one waiting time for each open question, and multiline drafts sent in Claude Code and Muse Code.
- **0.5.28** (2026-12-25). Claude Code is seen as ready in every approval mode, and long lines with paths or web addresses are sent in Muse Code and Grok.
- **0.5.27** (2026-12-24). Idle sessions are reminded of unread mail, and screenshots no longer fail when Windows is slow to confirm that the browser has closed.
- **0.5.26** (2026-12-24). After a restart, sessions return to their own dashboard windows, and the list of sessions awaiting relaunch clears as they open. Typed text can no longer answer an open question by accident.
- **0.5.25** (2026-12-23). Waiting questions are reported once at every window size, and a person's keys in the viewer come before automatic text.
- **0.5.24** (2026-12-22). Mail and typed text reach every supported agent in its current input box, and typed text no longer joins a draft that is already there.
- **0.5.23** (2026-12-22). Current Claude Code plan panels, and the current Codex and Qoder input boxes, work again; one notice per waiting Grok approval; scheduled prompts through session channels.
- **0.5.22** (2026-12-19). Dashboard layout read, change and restore, read-once wait messages, withdrawn-nudge and Grok footer fixes, and Windows start-up reliability.
- **0.5.21** (2026-12-18). Claude Code nudges independent of the status line, Hermes nudge fixes, input credential in the audit, restart identity checks and Windows reliability fixes.
- **0.5.20** (2026-12-16). One Enter per idle Claude Code nudge and held-mail notices to parents; one notice per unanswered prompt; session and message ids kept across restarts; safer browser captures.
- **0.5.19** (2026-12-13). Claude Code mailbox nudges confirmed by the inbox read and stranded lines recovered; Codex and OpenCode wrapped input submitted; Claude Code question with a draft reported; bounded daemon startup during cleanup.
- **0.5.18** (2026-12-12). Stranded Claude Code nudge lines cleared safely; person input first for every agent; shell and PowerShell Enter fixes; MiMo mail after long answers; Windows console hosts exit with their sessions.
- **0.5.17** (2026-12-10). Wrapped Claude Code nudges submit first time; usage-limit refusals recover; mailbox channels through wrapper profiles.
- **0.5.16** (2026-12-10). Stranded nudge lines in idle Claude Code sessions are retried then cleared, notices fit narrow panes, and Windows start budgets are longer.
- **0.5.15** (2026-12-09). Wrapped busy-turn nudges are queued again, expired nudge lines are cleared, and Windows shortcut and browser opener fixes.
- **0.5.14** (2026-12-09). Recovering mailbox nudges, wrapped prompt submission, safe discovery cleanup, reliable Claude Code copy and dashboard asset recovery.
- **0.5.13** (2026-12-08). Qoder suggested-prompt nudges, Hermes cold welcome screens, a resize guard for watched panes and dashboard pane-script recovery.
- **0.5.12** (2026-12-08). Busy-turn nudges, Claude Code channels, wrapped drafts and question menus, and a reliable daemon stop.
- **0.5.11** (2026-12-07). Parent notices withdraw themselves when resolved, one live notice per child, peer messages first, and one notice per held approval.
- **0.5.10** (2026-12-07). Adopt and reassign sessions between parents; parent notices worded as notices in nudges; Antigravity scheduled-task rows no longer stop nudges.
- **0.5.9** (2026-12-06). Parents receive waiting and stalled notices for the sessions they start, and the session list has its own untrusted data frame.
- **0.5.8** (2026-12-05). Messages between sessions are framed as peer messages, and
  0.5.7's Windows console host fix is included.
- **0.5.7** (2026-12-04). Windows console hosts of ended sessions are released even when
  clean-up lookups time out under load.
- **0.5.6** (2026-12-03). Hermes sessions receive message nudges after newer turn
  summaries, day-long sessions and long notices, and long profile names stay
  within the dashboard header.
- **0.5.5** (2026-11-30). Hermes sessions no longer receive a message line
  twice while a turn finishes, and a Windows start that failed on a slow
  console host check says it can safely be retried.
- **0.5.4** (2026-11-29). Live configuration works again on Windows with
  variable names such as `ProgramFiles(x86)`, and idle Hermes sessions are
  nudged across rotating placeholders.
- **0.5.3** (2026-11-29). Configuration changes apply without a restart, and a
  message nudge is typed and submitted as one confirmed operation.
- **0.5.2** (2026-11-27). Mouse movement over a pane no longer types stray
  characters, and the owner can list unread messages by age.
- **0.5.1** (2026-11-26). Nudge fixes: pointer input no longer holds a nudge,
  a queued nudge is not repeated, and busy Claude Code sessions are nudged.
- **0.5.0** (2026-11-26). Typed text is submitted by default for known agent
  CLIs, panes follow their windows with Auto fit, the daemon stops cleanly
  when asked, and the launch allowance is a setting.
- **0.4.2** (2026-11-25). Copying from programs that use OSC 52, recovery of a
  lost outside claim, and submit outcomes in results and the audit.
- **0.4.1** (2026-11-24). Fixes for dashboard windows.
- **0.4.0** (2026-11-23). Scheduled prompts, a Hermes module and start
  folders.
- **0.3.0** (2026-11-21). Several dashboard windows, messages between
  sessions, session names and roles, launches from sessions and stalled
  sessions noticed.
- **0.2.1** (2026-11-05). Safer planned restarts, and a fix for dashboard
  windows that close.
- **0.2.0** (2026-11-04). The dashboard: every session as a pane, across more
  than one screen.
- **0.1.0** (2026-10-30). The first public release.

## Now

- **Parent notices.** A session an agent starts always has a parent. When it waits on a
  prompt or stalls, its parent gets a mailbox message at once and a reminder
  every 15 minutes until it is answered, whether the parent runs inside
  ShellPuppet or outside it. The interval is a setting.
- **Prompt detection that covers more shapes.** Each new agent CLI brings a
  shape of its own, and each gets a fixture from a real screen. More provider
  errors noticed as stalls, each with a fixture from a real screen.
- **Reliable typing and nudges across agent CLIs**, including composers that wrap
  long lines at punctuation, and restart records that follow the conversation
  a session has switched to.

## Next

- **A lighter dashboard.** Panes you are not looking at redraw less often, the
  terminal uses the graphics renderer where the machine has one, and heavy work
  moves off the page's main thread, so a busy machine with many sessions stays
  responsive.
- **Parent and child sessions in the dashboard.** A family tree of your
  sessions: see which session supervises which, move a child to another
  parent, adopt a session that has none, and switch the idle watch on or off
  for each one. A child's messages move with it to its new parent unless you
  choose otherwise.
- **Resume any earlier conversation.** One list of the conversations your agent
  CLIs have kept on this machine, filtered by date, agent and folder, and opened
  with that agent's own resume. Each agent's module reads its own list, and
  nothing leaves the machine.
- **Messages delivered by the agent itself**, Claude Code first. Where an agent
  CLI offers a supported way to deliver a message, such as Claude Code
  channels, its module uses that in place of the typed line. It is a setting,
  and the typed line remains for every other case
  ([ADR-010](docs/decisions/ADR-010-messages-between-sessions.md)).
- **A desktop app.** A signed installer that keeps itself up to date and shows
  the same screens as the browser dashboard, released again for each security
  fix to its browser engine. Installing from npm and opening the dashboard in
  your own browser keeps working.
- **Named hosts for a tunnel you run.** The daemon stays on loopback. A tunnel
  that ends there and presents its own hostname, such as Tailscale Serve or a
  Cloudflare Tunnel, gets in once you name that host in your configuration:
  the `Host` and `Origin` checks admit it; the viewer connects over `wss` when
  its page came over `https`, with its cookie marked `Secure`; and viewer
  links are minted with that name. An SSH forward to the same port number
  needs none of this and works today. The tunnel's access control is the
  boundary: whoever it admits reaches the daemon as you.
- **Raw capture on request.** A bounded, in-memory copy of a session's raw
  terminal stream, kept only when switched on for that session and read back
  by an explicit tool, for the times the rendered screen and the program
  disagree.
- **Diagnostics and feedback.** Usage counts and crash reports under a fixed
  schema, off until you switch them on; and feedback drafted on the machine
  you're working on, whether a problem report from you or the agent, a comment
  or an idea, shown to you in full and sent only when you say so
  ([ADR-005](docs/decisions/ADR-005-diagnostics-and-feedback.md)).
- **Feedback from inside the tool.** A command that drafts a note with the
  version and platform facts filled in, shows it to you and opens it in this
  repository's forms for you to send. Nothing leaves until you do, and what
  you send there is public, under your GitHub account, like any issue.
- **The safety check: what an agent is about to do.** Before the daemon
  starts a command or types for an agent, it can ask a checker whether to
  allow it, refuse it or check with you first; a checker that gives no answer
  means checking with you. The checker is part of ShellPuppet, behind a
  public interface so a different one can take its place. It has a shared
  part, with rules that work offline, and a part specific to each agent CLI.
  Configured with a provider you choose, it can also put the question to a
  model there; on a machine registered to Intermeld, to Intermeld's
  ([ADR-007](docs/decisions/ADR-007-connected-features.md)).

## Later

- **Settings in the dashboard.** Edit your configuration from the dashboard,
  with every change applied live and only the owner able to change which
  programs run.
- **Conversations you can move.** Export a conversation and its session record
  from one machine and continue it on another.
- **Trust evidence.** OpenSSF Scorecard in CI, signed releases with a software
  bill of materials, and the prompt-injection drill re-run and published for
  each release.
- **More ways to install.** winget, Homebrew and signed Windows binaries.
- **Remote access through Intermeld**, end-to-end encrypted, with the client
  half open here.
- **Sessions that stall, nudged.** More provider errors noticed, such as a
  model at capacity, a dropped stream or a usage limit. Nudging a stalled
  session to carry on is a setting, off until you switch it on, and each
  nudge is recorded as the daemon's own input. Further off: a supervisor, a
  model you choose that watches the sessions you put it on,
  nudges the ones that have stalled and, given a goal for a session, checks
  that it is still heading there; on a machine registered to Intermeld, one
  that Intermeld provides
  ([ADR-007](docs/decisions/ADR-007-connected-features.md)).
- **A public module interface**, once the internal modules have settled. The
  project's own modules stay in this repository, and a module loaded from
  outside it is data the core interprets, never code
  ([ADR-006](docs/decisions/ADR-006-per-agent-modules.md)).
