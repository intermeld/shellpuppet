# ADR-009: The dashboard and sessions you start yourself

**Status:** Accepted
**Date:** 2026-10-31
**Decided by:** Red Eagle Tech (product owner)

## Context

The single-session viewer lets a person watch and type into a terminal an
agent started. A person also needs one place to see every session, start a
session themselves, and spread sessions across screens. A dashboard that can
start and kill sessions needs wider authority than a viewer link, while the
client token must remain outside the browser.

## Decision

- **One dashboard, one daemon.** `shellpuppet dashboard` opens one document in
  ShellPuppet's isolated Chromium profile. Native xterm.js panes share the
  single-session viewer's terminal client. The daemon still owns every PTY;
  the dashboard adds no outbound connection. Each session appears in one
  window only, including when panes are assigned to other screens.
- **A browser credential for this dashboard.** This is not a user sign-in:
  there is no login, password or account. `shellpuppet dashboard` mints a
  one-use grant and opens the dashboard in its own browser profile; the page
  exchanges the grant for a cookie that works only for the dashboard on that
  machine; every request then carries the cookie and a proof that it came
  from the dashboard page. The grant and URL are not printed or returned to
  an agent. A failed isolated-window launch revokes the grant and fails the
  command, without opening the normal browser.
- **Limited browser authority.** The dashboard cookie may list and open all
  sessions, type, resize, kill, and start named launch profiles. It cannot
  start an arbitrary command, shut down the daemon, mint viewer links, take
  screenshots, read the environment report or hold a grid. Configuration
  supplies profiles; an empty launcher is the default. First-run guidance is
  worked example profiles in the documentation only. Nothing adds profiles
  to `config.json` or detects programs on `PATH`.
- **Prove dashboard requests.** The cookie is `HttpOnly`, `SameSite=Strict`
  and scoped to `/`. The daemon checks the allowed `Host`, Fetch Metadata and
  matching `Origin` where required. Each authenticated document load receives
  a fresh proof. Mutations put it in `X-ShellPuppet-CSRF`; browser WebSockets
  put it in their subprotocol. A missing `Origin` is allowed only on specified
  document navigations and same-origin reads. The client token's existing
  HTTP and WebSocket rules remain. The security model records the wider
  same-origin risk.
- **Profiles, policy and environment.** A launch names a configured profile
  and, when offered, one named folder. A profile with `cwd: "ask"` may set
  `"folders": "any"` to allow a typed or picked local folder path. Other
  profiles continue to accept offered names only. The page cannot supply a
  command, arguments or environment value. Global and profile policy check
  the real command before any Windows shell wrap. The launch route accepts
  at most eight starts per sixty seconds and at most thirty-two live sessions
  when `policy.maxSessions` is unset; a configured cap takes its place.
  Client-token starts keep their existing limit. Sessions start with the
  clean environment, plus variables explicitly named by that profile in
  an `envFromDaemon` array; values are never returned or logged.
  The owner also decided that a profile may set `envFromDaemon` to `"all"`
  to pass the daemon's whole environment to its dashboard-started sessions.
  A connected feature's reserved credential stays out of sessions under
  ADR-007, including on this path.
- **Any folder by owner choice (2 November 2026).** The dashboard remembers
  five recent paths per profile in its browser profile and offers root folders
  in the same path box. Browse asks the daemon to show the operating system's
  folder picker through an authenticated, proof-protected route. The daemon
  resolves a free path and requires an existing directory on a local drive.
  Anything able to use the dashboard credential can start an `any` profile
  in any local folder. Profile authors must grant this authority deliberately.
- **Fill, then focus.** Auto arranges panes in an even grid while each can
  hold at least 80 by 24 cells, then uses a large pane and a strip. That
  floor is confirmed before release by reading and typing in the shipped
  agent CLIs at that size, and raised to the smallest size that proves
  readable if it fails. Grid and Focus are explicit modes. New sessions
  append; attention marks a pane without moving it. A configurable
  `Ctrl+Shift+A` prefix enters navigation and is consumed by the page.
  Pin and reorder are deliberate gestures. The dashboard remembers mode,
  order and pin in its isolated browser profile. (Order moved to the daemon:
  see the amendment of 18 December 2026.)
- **Resize visible tracks.** A pointer drag or keyboard arrow moves the Focus
  boundary or a Grid row or column boundary. Home resets that direction.
  The boundary stops at the readable pane minimum or the strip minimum.
  With Auto fit on, a release fits only panes that grew; panes that shrank retain
  their grid unless they fall below the floor, when they also fit to 80 by 24.
  With Auto fit off, release keeps the grid until Fit is pressed.
  Boundaries announce their current track size in pixels.
  Each window keeps its own track sizes for the session and resets them on
  Auto, on Grid again, or when its pane count invalidates them.
- **The terminal changes size only on a deliberate act.** A dashboard pane
  adopts the session grid without driving it when it connects. Auto fit is
  on by default and is the person's continuing choice to fit each pane after
  layout, window, text size, font load or display-scale changes, subject to the
  readable floor and any geometry hold. This includes visible unheld Focus
  main panes, which refit to their own space and are never pulled down to the
  shared floor. The first takeover in another window or viewer leaves the
  pane following until Fit, Enlarge or a drag on that pane with Auto fit on
  takes it back while that controller is live. An above-floor pane with Auto fit
  on also fits when its controller leaves and no valid reservation remains.
  A reservation that expires without a connected controller does not trigger
  an automatic fit in an already open follower. An unowned session still
  receives its initial fit. An unheld HTTP, MCP or CLI resize keeps its grid
  until that pane's next layout change, a deliberate takeover or a later
  controller grid choice. Once that controller leaves, an above-floor pane
  can fit again. A reconnecting pane registers its layout on its new socket,
  but that registration does not undo an explicit resize missed while disconnected.
  Turning Auto fit off makes layout, window, font load and display-scale changes
  fit the displayed text
  without changing the grid or the saved text preference. An uncapped grid
  shrinks only as far as needed below the remembered text size and recovers
  that size when it fits again. Owned grids at a configured column or row
  limit retain their larger-text fitting rule.
  Fit, Enlarge and Restore take geometry control and resize the real terminal; Restore sends
  the previous grid above the floor or 80 by 24 below it when Auto fit is off.
  Restore cancels any queued Enlarge fit on the same pane.
  Each pane has Enlarge and Restore. Focus gives one
  session most of the window. The browser's full-screen key can make the
  dashboard full screen. An enlarged or focused pane also resizes the real
  terminal to fit when the person takes control. The single-session viewer's
  geometry rule and read-only enforcement remain.
- **Consistent text below the floor (6 November 2026).** A pane is below the
  floor when 80 by 24 cells do not fit at the person's chosen text size.
  Every such pane the dashboard sizes receives exactly 80 by 24 cells.
  Text is measured afresh, independently of its previous size. The smallest
  of the largest sizes that fit those panes is shared by all visible panes
  below the floor in that window. Text may fall below the person's choice
  and below 6 px so the whole screen remains visible. Panes above the floor
  keep their own fit. A held or followed grid stays unchanged and uses the
  shared text size if it fits, otherwise the largest size that shows its
  whole screen. The header keeps its floor note. Growing above the floor
  restores normal fitting.
- **Windows and placement.** A pane's Pop out control opens that session in
  its own movable, full-screen-capable window. It leaves the grid and returns
  when that window closes. This uses the same multi-window support as panes
  assigned to other screens: one click opens at most one window, and an
  unavailable screen-placement API falls back to a window the person moves.
  A profile's `open` setting is `grid` by default, or `focus` or `window`.
  It can therefore open a supervising session focused or popped out while
  sessions it starts appear in the grid. Dashboard windows fill their readable
  capacities in stable creation order, including windows opened separately.
  Once all are full, further sessions are spread in proportion to capacity.
  A window that closes releases its sessions promptly; slowed browser timers
  alone do not remove it from the roster. Auto fit runs in a window that
  receives a session.
- **Handoff and attention.** An agent joins a person-started session through
  the existing list and session tools; Copy session id helps the handoff.
  Prompt attention uses a badge and title count, with no sound, operating
  system notification or automatic focus change. Kill is one menu action.
  Ended panes remain until dismissed or reaped on the existing grace period.

## Alternatives considered

- Giving the browser the client token would expose free-form start, shutdown
  and viewer-grant minting. Widening a viewer cookie would lose its
  per-session boundary.
- A free command field would permit arbitrary starts under the default
  allow-all policy. A named shell profile still grants shell access when a
  person explicitly configures it.
- Mirroring every session in every window wastes readable space. Assigning
  each session to one window lets each screen fill to its readable capacity.
- A separate port would not isolate cookies, which are not scoped to ports.
  A single multiplexed stream would also couple sessions' backpressure.

## Consequences

- The design specifies the dashboard routes, document proof, pane geometry,
  launch profiles, screen assignment and shared viewer client. The security
  model states its authority and residual risks.
- A dashboard cookie at `Path=/` is presented across this origin. Script
  running in any page the daemon serves could use it to act on every live
  session and start configured profiles. `HttpOnly` keeps the value out of
  script, but does not prevent script from making authenticated requests.
- Parent and child sessions are the next step, outside this build. Each
  daemon-started session will receive its own id as `SHELLPUPPET_SESSION`.
  A ShellPuppet MCP server or CLI inside it can record that id as the parent
  of sessions it starts. The dashboard can then group and tag children and
  jump to a parent's waiting children, whichever agent supervises, without
  changes to agent CLIs.

## Amendment, 20 November 2026

Issue #176 replaces automatic screen placement with manual placement. New
window opens an empty dashboard. Pop out opens an ordinary dashboard and
moves the selected session there. A user can drag panes between windows.

The daemon owns the window roster, pane assignments and one designation for
agent and CLI starts. A profile launch belongs to its launching window. If
the designated window closes, the most recently focused surviving window
takes over. The dashboard feed authenticates each window and publishes its
assignment. Browser broadcasts continue to carry display preferences.

## Amendment, 18 December 2026 (#509)

The ordered assignment is daemon state, exposed through the authenticated
layout API, MCP tools and CLI. A removal sends its session to the designated
window. A close returns sessions in order. The person's gestures take effect
immediately and cancel pending agent changes. The existing client token and
dashboard document proof supply authority. Profile launches still follow
ADR-011. Record layout changes, refusals and restore outcomes in the audit.

Every clean shutdown records the arrangement in the private home. A planned
restart with `--reopen-dashboards` reopens those dashboards empty and replaces
saved predecessor entries as sessions are relaunched. The file remains
editable while stopped. The switch is independent of `viewer.launchMode`.
The initial release records observed display and position where available.
Automated screen placement follows later because browser and compositor
support varies. See the architecture design for recovery and operation details.
