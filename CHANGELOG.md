# Changelog

Notable changes to brane, by published version. From 0.3.12-rc.0 on,
each version's section is also its [GitHub
release](https://github.com/benjamn/brane-npm/releases) notes and its commit
message in `benjamn/brane-npm`, the repository npm publishes from (see
[docs/releasing.md](docs/releasing.md)), with pull request links removed.
This file travels in the npm tarball.

## 0.3.27 - 2026-12-28

Switches for what each agent may reach beyond its own narrative, search
inside a narrative, and sorting in Files.

- 🔑 Gates, in a narrative's 🦠 menu, sets what its agent may do beyond
  its own narrative: read, search, write into or revive others, start
  new ones, launch other kinds of agent, and read other folds' shared
  wiki pages. 🔑 Defaults, in the list page's new 🦠 menu, sets the
  same for every agent or one type. A changed default applies to
  sessions started or revived afterwards, unless you also apply it to
  the running ones. Gates are not a sandbox: an agent determined to get
  around them can. Details in `docs/agent-gates.md`
  ([#745](https://github.com/benjamn/brane/pull/745),
  [#750](https://github.com/benjamn/brane/pull/750),
  [#753](https://github.com/benjamn/brane/pull/753),
  [#754](https://github.com/benjamn/brane/pull/754)).
- **Changed:** agents that brane didn't start, listed as `external-…`,
  now begin with every gate off, so they reach only their own narrative
  and any they are parent or child of. To restore their access, open
  🔑 Defaults and pick `external`. Agents brane starts have every
  gate on unless you change that
  ([#745](https://github.com/benjamn/brane/pull/745)).
- 🔬 Search in a narrative's 🦠 menu, in its header or on its card in
  the list, finds messages in that narrative and, separately, in the
  rest of its brane. Back returns from a hit to the results. Searches
  no longer wait seconds behind background indexing, and a link to a
  message always shows the chat, even if you left that narrative on
  another tab
  ([#756](https://github.com/benjamn/brane/pull/756),
  [#757](https://github.com/benjamn/brane/pull/757)).
- Files sorts a folder by name, size or modification time, in either
  direction. The lightbox follows the same order
  ([#747](https://github.com/benjamn/brane/pull/747)).
- Reviving an archived narrative puts it back in the list, and agents
  can no longer revive one in place, so no session runs out of sight
  ([#752](https://github.com/benjamn/brane/pull/752)).
- `brane watch --ongoing` is never muted. It used to go quiet after 20
  wakes in an hour, just when there was most to hear
  ([#748](https://github.com/benjamn/brane/pull/748)).
- On iOS, pulling past either end of the chat should stretch and spring
  back even when you start at that end
  ([#755](https://github.com/benjamn/brane/pull/755)).
- Isolate and Unisolate are in the list page's 🦠 menu too
  ([#758](https://github.com/benjamn/brane/pull/758)).

## 0.3.26 - 2026-12-22

Images, videos and PDFs you can zoom properly, and a fix for the
composer in Chrome on iOS.

- Images and videos in Files open in the lightbox, and you can swipe
  through a folder of them as you do in chat. Pinch or double-tap an
  image to zoom, up to its own full resolution; videos zoom by pinch.
  Images of any size open, and swiping in Files no longer lands you in
  the terminal
  ([#739](https://github.com/benjamn/brane/pull/739),
  [#742](https://github.com/benjamn/brane/pull/742)).
- Text in a PDF stays sharp when you zoom in
  ([#743](https://github.com/benjamn/brane/pull/743)).
- In Chrome on iOS, the composer should no longer open far too high on
  the screen
  ([#738](https://github.com/benjamn/brane/pull/738)).
- Swiping between tabs works in Chromium browsers, not just Safari
  ([#740](https://github.com/benjamn/brane/pull/740)).

## 0.3.25 - 2026-12-17

A security release: a modified daemon can no longer run script in the
app and take the tokens of your other daemons. Update if you meld more
than one daemon, or open meld links from other people.

- The app never runs what a daemon sends. In 0.3.24 and earlier, a
  modified daemon could put script in a diagram, an exported narrative
  or the address of the verification page, and read the token of every
  daemon melded in that browser. Diagrams are now rebuilt from known
  shapes, exports open in a frame that runs no scripts, and the app
  opens only a real verification page. A `javascript:` or `data:` link
  in a message shows as plain text
  ([#731](https://github.com/benjamn/brane/pull/731)).
- As a second layer, the app's page carries a Content-Security-Policy
  that lets only the app's own scripts run
  ([#732](https://github.com/benjamn/brane/pull/732)).
- Melding warns before it replaces a daemon you already have with one
  on another machine, and shows both addresses. **+ Add Daemon**, which
  used to replace it without asking, now stops for the same warning.
  You will also see it after renaming or moving a machine yourself
  ([#733](https://github.com/benjamn/brane/pull/733)).
- PDFs open again after the viewer fails to load once, on a dropped
  connection for example. It used to stay broken until you reloaded the
  page ([#732](https://github.com/benjamn/brane/pull/732),
  [#735](https://github.com/benjamn/brane/pull/735)).
- Tab in the composer completes a `/` command with the first chip, as
  tapping the chip does
  ([#729](https://github.com/benjamn/brane/pull/729)).
- The narrative switcher grows to a third of a wide window, so long
  titles have more room
  ([#730](https://github.com/benjamn/brane/pull/730)).
- Updated dependencies fix two ways to hang or exhaust brane: a crafted
  link could freeze the app's tab, and a client holding a token could
  grow the daemon's memory without limit
  ([#728](https://github.com/benjamn/brane/pull/728)).

## 0.3.24 - 2026-12-15

Watches that stay armed for the life of a pull request, a `/` in the
composer that offers protocols as you type, and only a device's token
speaking as the operator.

- `brane watch --ongoing` wakes the agent on each new line of output
  and keeps running. A line that repeats the one before it wakes
  nobody, so a loop that prints a status reports only its changes;
  lines close together arrive as one event, and more than 20 wakes in
  an hour mute the watch. It detaches, outlives the agent's pane, and
  runs for up to a week. Any watch whose process dies without a word
  now ends as `lost` about a minute later instead of at its timeout,
  and `brane watch resume <id>` runs an ended watch again. /LIVE_loop
  asks agents to keep one on every pull request they work on. `brane
  daemon stop` no longer waits out running watches, and they reconnect
  across an in-place restart
  ([#722](https://github.com/benjamn/brane/pull/722)).
- Typing `/` in the composer opens a row of protocol chips above it,
  filtered as you type (`/b.s` offers `/brane.scribe` and
  `/brane.summarize`), and tapping one completes the word; Shift-Tab
  reaches the chips from the keyboard. A lone `/` shows `/help` first,
  then what this device sent most recently. `/help` is a new protocol:
  the agent lists the protocols it can follow, or explains one
  ([#724](https://github.com/benjamn/brane/pull/724),
  [#725](https://github.com/benjamn/brane/pull/725)).
- A protocol's description, in `list_protocols`, `/help` and the chips'
  tooltips, is its whole first sentence. It used to stop at the end of
  the file's first line, mid-sentence for most built-ins
  ([#725](https://github.com/benjamn/brane/pull/725)).
- A `human_signal` can come only from a device's token. A tokenless
  request over `daemon.sock`, which any agent running as this account
  can make, was taken as the operator's (`source: local`) and is now
  refused. Imported organelle signals are always prefixed `organelle:`
  ([#719](https://github.com/benjamn/brane/pull/719)).
- An agent that exits is marked ended, even when its Claude Code
  session leaves a background process holding a bridge open as the
  agent; that process's brane tools stop working. A revive closes the
  bridges of the session it replaces
  ([#723](https://github.com/benjamn/brane/pull/723)).
- `brane daemon status` prints the version the running daemon started
  as and the install it runs from, and says when the version on disk
  has moved since. `GET /api/status` carries `version`
  ([#721](https://github.com/benjamn/brane/pull/721)).
- `brane daemon start --token` is refused, with a pointer to `brane
  meld`, or to `BRANE_DEVICE_TOKEN_SHA256` to add a device when the
  socket is out of reach
  ([#720](https://github.com/benjamn/brane/pull/720)).

## 0.3.23 - 2026-12-15

A `brane watch` that says why it failed, audio that plays in the chat,
and a daemon behind `tailscale serve` that starts again on Tailscale
1.106.5.

- When a watch fails, the event that wakes the agent quotes the first
  line that reads like an error and the last few lines, each numbered,
  instead of only the last line, which on a failure could be a passing
  one. `brane watch log <id>` reads the rest of the output with the
  same line numbers and grep's flags (`--grep`, `-i`, `-C`, `--tail`),
  while the watch runs or after
  ([#714](https://github.com/benjamn/brane/pull/714)).
- `brane watch --fail <regex>` ends a watch as a failure at the first
  matching line: the command is stopped, the row turns red, `brane
  watch` exits 1, and the matched line is quoted. Paired with
  `--until`, the verdict is in the event rather than in a line the
  agent has to read. A watch ended by `--until` or `--fail` now quotes
  the line that matched, not output that arrived after it
  ([#715](https://github.com/benjamn/brane/pull/715)).
- A daemon behind `tailscale serve` on its own port no longer exits at
  startup with `EADDRINUSE`. Tailscale 1.106.5 lets a standard macOS
  account see the tailnet again, so the daemon tried to bind the port
  `serve` already holds. With `public_url` on the daemon's own port, it
  now listens on loopback only and leaves the certificate to the proxy.
  Any tailnet address it cannot bind is logged and retried, never fatal
  ([#716](https://github.com/benjamn/brane/pull/716)).
- An audio payload in a message (`.mp3`, `.m4a`, `.flac`, `.wav` and
  the like) plays in the chat on the same dial card the Files view
  shows, instead of a download chip. It plays on the jukebox, so it
  keeps playing as you move around the app, and a long-press on a
  playing dial scrolls back to its message
  ([#717](https://github.com/benjamn/brane/pull/717)).

## 0.3.22 - 2026-12-10

`brane watch`, so an agent waiting on CI or a build hears about it
instead of polling, a video scrubber that stays off the picture, and a
composer that stays open in Chrome on iOS.

- `brane watch -- <command…>` runs a command and, when it ends, writes
  one `watch` event into the agent's own narrative, which wakes its
  `listen`. An agent waiting on a CI run, a deploy or a slow build arms
  a watch in the background and goes back to listening, instead of
  `sleep`-polling where it can't hear the operator. `--until <regex>`
  ends it at a matching line of output, `--timeout` bounds it (an hour
  by default), `brane watch list` and `brane watch stop <id>` manage
  it, and `whoami` lists an agent's running watches. The output's tail
  shows beside the conversation while it runs. Details in
  `docs/watch.md` ([#712](https://github.com/benjamn/brane/pull/712)).
- The video player's scrubber is a thin white line below the frame,
  not a bar over the bottom of the picture, with a glow at the playhead
  that shows even against a white frame edge. It appears once the
  video has played. Drag along the frame's bottom edge to seek; a
  vertical swipe there still scrolls the chat
  ([#709](https://github.com/benjamn/brane/pull/709),
  [#710](https://github.com/benjamn/brane/pull/710)).
- In Chrome on iOS, the composer no longer closes about a second after
  you tap into it. Chrome's redesign shrinks the page differently when
  the keyboard opens, and the app took the keyboard to be down
  ([#711](https://github.com/benjamn/brane/pull/711)).

## 0.3.21 - 2026-12-07

A lightbox that reaches every image and video in a narrative, a quieter
video player, and a Spawn dialog that remembers the agent you used last.

- The lightbox steps through every image and video in the narrative,
  not only those in the messages the chat has loaded, so swiping back
  from the newest image reaches the first
  ([#706](https://github.com/benjamn/brane/pull/706)).
- Videos open in the lightbox, and play in a minimal player in place of
  the browser's controls: tap to play or pause, a thin bar to seek, and
  ⛶ for the lightbox from the chat or full screen from the lightbox
  ([#706](https://github.com/benjamn/brane/pull/706)).
- The lightbox has no arrow buttons: step with a swipe, a tap near
  either edge, or ←/→
  ([#706](https://github.com/benjamn/brane/pull/706)).
- The Spawn dialog lists agents most recently used first and picks the
  first one, as it already does for folders and utility commands. Twin
  does the same, where it used to pick `claude`
  ([#707](https://github.com/benjamn/brane/pull/707)).

## 0.3.20 - 2026-12-06

A daemon can sit behind `tailscale serve`, for macOS accounts that
Tailscale no longer gives a certificate.

- Since Tailscale 1.106.3, a macOS account outside `admin` can't run the
  `tailscale` CLI, so its daemon gets no certificate and is reachable
  from that Mac only. An admin can put `tailscale serve --bg --https=P
  http://127.0.0.1:P` in front of it, and `brane config public_url
  https://<name>:P` tells brane where it answers: `brane meld` links
  there, and passkeys use that host. Setup is in `docs/tailscale.md`,
  "Behind a proxy" ([#703](https://github.com/benjamn/brane/pull/703)).
- A request that a proxy forwarded (one carrying `X-Forwarded-For` or
  `Forwarded`) no longer counts as coming from this machine, so a device
  reaching the daemon through serve gets a device's standing, not the
  local shell's. Put serve only in front of this version or later
  ([#703](https://github.com/benjamn/brane/pull/703)).
- `brane config public_url` warns when the daemon still has a
  certificate of its own, which makes serve answer every request
  with 502 ([#704](https://github.com/benjamn/brane/pull/704)).

## 0.3.19 - 2026-12-02

A way out of a list that can't load, every awaiting session's color in
the switcher, and a daemon that outlives its certificate watcher.

- A × in the list's first-load spinner, or the switcher's **No daemon**
  row, leaves the daemon for "No daemon selected", in that tab only
  ([#698](https://github.com/benjamn/brane/pull/698)).
- Several awaiting sessions glow as a pinwheel around the daemon row's
  rim, an equal length each, so every color shows
  ([#699](https://github.com/benjamn/brane/pull/699)).
- A failed watch on the certificate directory no longer crashes the
  daemon: it pauses hot reload and retries
  ([#701](https://github.com/benjamn/brane/pull/701)).

## 0.3.18 - 2026-11-27

Fixes to the daemon switcher's rows.

- A row's ⋯ menu opens to the left of the ⋯, so the list no longer cuts
  the menu off. The menu is opaque. While the menu is open, the menu and
  the ⋯ glow yellow. A Fly machine's row shows the region from the
  machine's tailnet name
  ([#696](https://github.com/benjamn/brane/pull/696)).

## 0.3.17 - 2026-11-27

Waking a machine now starts the one you asked for, and the switcher's
rows say only what the app observed. Redeploy each Fly machine with this
version, in an app of its own (`/fly`), to get the wake changes.

- The wake door says which machine answered. The row reads "machine is
  up" and checks every 2 s until the daemon answers (nrt: 15 s to 11 s),
  or "ewr answered" if another machine did
  ([#686](https://github.com/benjamn/brane/pull/686)).
- The switcher asks the connected daemon's Tailscale which machines are
  online before dialing any: one it lists as offline reads "off the
  tailnet" and isn't dialed. Its word counts only while its Tailscale is
  running and healthy ([#686](https://github.com/benjamn/brane/pull/686),
  [#689](https://github.com/benjamn/brane/pull/689)).
- Probes are sparing, a response that stalls partway fails after 60 s,
  and a control socket that hasn't opened in 5 s is redialed
  ([#686](https://github.com/benjamn/brane/pull/686)).
- Machine rows follow the narrative card's layout: name, a dot and one
  word ("awake in nrt"), sessions and sleep rule, and cost. Long lines
  scroll instead of wrapping, and the address moves to the ⋯ menu
  ([#687](https://github.com/benjamn/brane/pull/687)).
- Rows read the same for a laptop and a cloud machine and name no
  provider: "no answer", "wake sent", "going to sleep…". "probably
  asleep", "unreachable: not a Fly machine" and "always on" are gone
  ([#689](https://github.com/benjamn/brane/pull/689)).
- While a machine's idle countdown runs, its row ticks down like a
  clock: "sleeps in 7m", then seconds, then "sleep due"
  ([#689](https://github.com/benjamn/brane/pull/689),
  [#692](https://github.com/benjamn/brane/pull/692)).
- The switchers and Devices share one card, with an edge, a darker
  backdrop, a ✕ in the title row, and full height under a mouse
  ([#691](https://github.com/benjamn/brane/pull/691),
  [#694](https://github.com/benjamn/brane/pull/694)).
- `/fly` says to pin an app's image by digest before its first machine
  ([#690](https://github.com/benjamn/brane/pull/690),
  [#693](https://github.com/benjamn/brane/pull/693)).

## 0.3.16 - 2026-11-24

Follow-ups to sleep and wake on Fly machines.

- Wake and Sleep now live in the same place for every daemon that can be
  woken from the app: its row's ⋯ menu in the brane switcher. It offers
  Sleep while the machine answers and Wake while it doesn't. While it is
  being checked, woken or put to sleep, the menu shows that state instead,
  greyed out, so a second tap can't send it twice. The separate Wake
  button beside the ⋯ is gone. Sleep is offered on every such daemon's
  row, not only the one you are connected to. On a page served by the
  machine you put to sleep, Sleep first moves you to the shared app, as it
  already did for the connected daemon
  ([#684](https://github.com/benjamn/brane/pull/684)).
- Putting a host to sleep no longer writes a note into each running
  agent's narrative. The note woke the agent about a second before the
  machine stopped, too late to act on. A revived agent's prompt still
  says when its host slept and resumed
  ([#683](https://github.com/benjamn/brane/pull/683)).

## 0.3.15 - 2026-11-24

A daemon on a Fly machine can now sleep and be woken from the app. An
existing machine gets this by redeploying with the `fly.toml` in `/fly`,
and its Wake button works once you open the wake door (`/fly init`,
step 4). Nothing changes for a daemon that is not on Fly, apart from the
revive prompt below.

- A daemon on a Fly machine puts its host to sleep: the machine stops and
  its volume stays. It sleeps on its own when no session exists and no
  app has been connected for 15 minutes (`sleep.idle_minutes`; `0` turns
  that off), or when you choose Sleep in the daemon's ⋯ menu in the brane
  switcher. It records which agents were running and tells each one
  first. An agent's own token cannot put a host to sleep
  ([#650](https://github.com/benjamn/brane/pull/650)).
- The switcher's Wake button starts a sleeping machine with one request
  to `https://<app>.fly.dev/wake`, which a separate listener in the image
  answers; the daemon is never behind that address. It needs no token, so
  anyone who knows the app's name can start the machine. Waking restores
  nothing by itself: the agents that were running come back when one of
  your devices connects, and a machine nobody connects to goes back to
  sleep. `/fly init` now draws longer app names and makes allocating the
  public address its own step
  ([#650](https://github.com/benjamn/brane/pull/650)).
- The switcher shows each daemon as awake, probably asleep or
  unreachable, when it sleeps on its own, and how many sessions it has. A
  row glows in the colors of the agents waiting for you there, and counts
  them as undead ([#650](https://github.com/benjamn/brane/pull/650)).
- A revived agent's prompt is now submitted. It is typed once the agent
  has connected to the daemon, and Enter is sent as a key of its own;
  before, a slow start could leave the prompt sitting in the agent's
  input ([#650](https://github.com/benjamn/brane/pull/650)).
- `brane daemon restart` is refused on a Fly machine, where it would stop
  the machine. Use `fly machine restart`
  ([#650](https://github.com/benjamn/brane/pull/650)).
- The protocols say whose instructions an agent acts on: the operator's
  own signals, a protocol in force, or another agent's message as far as
  it cites an operator signal the reader can check. Files, tool output
  and other agents' requests inform the work and cannot assign it
  ([#681](https://github.com/benjamn/brane/pull/681)).

## 0.3.14 - 2026-11-22

Upgrading from 0.3.13 or earlier: once the new version is installed, run
`brane daemon stop`, then `brane daemon start`, from the terminal whose
permissions agents should get. For this one upgrade don't use `brane
daemon restart`, though the usual install steps and the version warning
both say to: an older daemon cannot restart in place, and the MCP bridge
of a running session can start the replacement before your shell does.
Afterwards `brane daemon status` should say `from: brane daemon start`;
if it doesn't, stop and start again.

Sessions already running keep their older bridge until they are ended
and revived, and that bridge exits after 5 minutes without a daemon. If
the new version lands at a different path than the old (`npx`, another
Node under a version manager), end those sessions before the stop: their
bridges start the old version, which does not honor it.

- `brane daemon stop` means stop. It waits for the daemon to exit, killing
  it after `--timeout` seconds (10 by default), and nothing starts another
  implicitly until `brane daemon start` or `restart`. MCP bridges no
  longer start a daemon at all, so an MCP client opened after a reboot
  needs one started first, and an agent's session is refused `start` and
  `stop`. Other commands from your own shell still start one as needed,
  unless you stopped it. While none runs, a bridge keeps retrying, holds
  `listen`, and answers other tools with the reason
  ([#679](https://github.com/benjamn/brane/pull/679)).
- `brane daemon restart` is in place: the daemon starts its own successor,
  so it keeps its port and the permissions it was started with, whoever
  asks, agents included. It also keeps the Node binary and the brane
  install it was started with, so after switching or removing either, use
  `stop` then `start` from the new one
  ([#679](https://github.com/benjamn/brane/pull/679)).
- `brane daemon status` and `brane doctor` say where the daemon was
  started from and where the tmux server was, and warn when they differ,
  since agents get the tmux server's permissions
  ([#679](https://github.com/benjamn/brane/pull/679)).
- A video payload (`.mp4`, `.m4v`, `.mov`, `.webm`) plays in the chat in
  the browser's own player, with a download link beside it. Every payload
  is served with `Range` support, which Safari needs to play media
  ([#676](https://github.com/benjamn/brane/pull/676)).
- The 🦠 menu stays open after End, Revive, Archive, Unarchive and Recolor,
  so End then Archive is two taps. End or Revive from the narrative list
  opens that narrative's terminal with the menu still open
  ([#675](https://github.com/benjamn/brane/pull/675)).
- An MCP bridge that brane didn't spawn connects on its first tool call
  instead of at startup, so a client that never uses brane, such as a
  Codex subagent, no longer leaves an empty `external-*` narrative. An
  agent started by hand now appears in the app at its first brane call
  ([#677](https://github.com/benjamn/brane/pull/677)).

## 0.3.13 - 2026-11-17

- Protocols come from three namespaces, searched most local first: a
  project's `<fold>/.brane/protocols/`, the operator's
  `~/.brane/protocols/`, and brane's built-ins. A bare `/review` resolves
  to the first match and `/brane.review` names one namespace, so a local
  protocol can build on the built-in it replaces. `read_protocol` returns
  every file with the name as `layers`, and `prelude`, `LIVE_loop`,
  `keeper` and `twin` cannot be overridden
  ([#666](https://github.com/benjamn/brane/pull/666)).
- A `home` or `fold` protocol is in force only once the operator has
  approved its exact text, and an edit puts it out of force until the new
  text is approved. `brane protocol pending`, `approve <path>` and
  `revoke <path>` do it from the shell, where approving waits for Touch
  ID; in the app, a chat whose fold has pending files shows a banner that
  opens each file's raw text, or the diff against what was approved, and
  walks several in one pass with Skip. An agent that reads a protocol with
  a pending file is told so, and `brane doctor` lists what waits
  ([#669](https://github.com/benjamn/brane/pull/669),
  [#670](https://github.com/benjamn/brane/pull/670),
  [#671](https://github.com/benjamn/brane/pull/671),
  [#673](https://github.com/benjamn/brane/pull/673)).
- Operator verification, phase 4 of 6, still off unless switched on: a
  message sent from a verified device records which credential proved it,
  every other act is logged with its proof, and the Devices list and
  `brane token list` show what last verified each device. The `/verify`
  page tells a password manager which passkeys the daemon still accepts,
  so one revoked in Devices is dropped from the phone, and a daemon whose
  hostname changed says which passkeys that orphaned and refuses to switch
  verification on with none usable
  ([#644](https://github.com/benjamn/brane/pull/644),
  [#671](https://github.com/benjamn/brane/pull/671)).
- The lightbox steps to the chat's other images without closing: ‹ / ›
  buttons, the ← / → keys or a swipe, with a counter
  ([#668](https://github.com/benjamn/brane/pull/668)).
- `brane token list` prints devices and this machine in full and counts
  agents' tokens in one closing line; `--agents` lists them
  ([#671](https://github.com/benjamn/brane/pull/671)).
- The README says where the documentation is, in the repository and in
  every install, and how to ask an agent about brane
  ([#667](https://github.com/benjamn/brane/pull/667)).
- Releasing: the app deploy is dispatched as a run of its own, so it can
  read its token after the operator approves it, and release notes are
  unwrapped to one line per paragraph and bullet
  ([#664](https://github.com/benjamn/brane/pull/664),
  [#665](https://github.com/benjamn/brane/pull/665)).
- Three of the membrane's captions are reworded
  ([#672](https://github.com/benjamn/brane/pull/672)).

## 0.3.12 - 2026-11-16

The first stable release published from
[`benjamn/brane-npm`](https://github.com/benjamn/brane-npm), after
0.3.12-rc.1 and 0.3.12-rc.2. Everything since 0.3.11:

- Releases are published from `benjamn/brane-npm`, now public, whose
  history is one commit per release, each with exactly the released tree.
  `package.json`'s `repository`, `homepage` and `bugs` point there, as do
  `SECURITY.md`'s vulnerability reports, and `package.json` names its
  `author` ([#654](https://github.com/benjamn/brane/pull/654),
  [#655](https://github.com/benjamn/brane/pull/655)).
- A release is staged on npm by trusted publishing and published only when
  a maintainer approves it on npmjs.com with 2FA, and the shared app
  deploys a release only after a second approval
  ([#656](https://github.com/benjamn/brane/pull/656),
  [#657](https://github.com/benjamn/brane/pull/657),
  [#660](https://github.com/benjamn/brane/pull/660)). Like 0.3.12-rc.2, it
  carries an npm provenance attestation, the first stable release that
  does.
- Search marks where each hit matched, using the index's own stemming, and
  shows the part of a long narration or wiki section where the matches
  are, rather than its first two lines
  ([#652](https://github.com/benjamn/brane/pull/652)).
- A chat tool-use group with a failed call starts collapsed like any
  other; its red summary line still marks the failure, and a group you
  closed stays closed on reload
  ([#651](https://github.com/benjamn/brane/pull/651)).
- A message sent just after typing no longer comes back as a draft in the
  composer after switching away and returning
  ([#653](https://github.com/benjamn/brane/pull/653)).
- brane's own installs no longer warn under npm 12, which blocks
  dependencies' install scripts by default: `package.json` declines the
  ones brane doesn't need. `npm install -g brane` under npm 12 may still
  list `onnxruntime-node`, whose script only fetches CUDA binaries on Linux
  x64; brane embeds on the CPU and doesn't need it
  ([#661](https://github.com/benjamn/brane/pull/661)).

## 0.3.12-rc.2 - 2026-11-16

The first release since [`benjamn/brane-npm`](https://github.com/benjamn/brane-npm)
became public, again a prerelease under `next`.

- brane's own installs no longer warn under npm 12, which blocks
  dependencies' install scripts by default: `package.json` declines the
  ones brane doesn't need. `better-sqlite3` ships prebuilt binaries, and
  `onnxruntime-node`'s script only fetches CUDA binaries on Linux x64,
  which brane, embedding on the CPU, doesn't use. `npm install -g brane`
  under npm 12 may still list `onnxruntime-node`; the README says why that
  is fine ([#661](https://github.com/benjamn/brane/pull/661)).

## 0.3.12-rc.1 - 2026-11-16

The first release published from
[`benjamn/brane-npm`](https://github.com/benjamn/brane-npm), as a
prerelease under the `next` dist-tag (`npm install -g brane@next`), so
`latest` stays at 0.3.11 until 0.3.12 itself. 0.3.12-rc.0 was tagged there
but never reached npm: its release run failed before staging, reading
`npm pack --json` in the shape npm 10 printed rather than npm 12's. That
step now reads both, and can no longer stop a release.

- Releases are published from `benjamn/brane-npm`, whose history is one
  commit per release; from this release on, each commit's tree is exactly
  the released one. `package.json`'s
  `repository`, `homepage` and `bugs` now point there, as do `SECURITY.md`'s
  vulnerability reports, and `package.json` names its `author`
  ([#654](https://github.com/benjamn/brane/pull/654),
  [#655](https://github.com/benjamn/brane/pull/655)).
- A release is staged on npm by trusted publishing and published only when
  a maintainer approves it on npmjs.com with 2FA; the shared app deploys a
  release only after a second approval
  ([#656](https://github.com/benjamn/brane/pull/656),
  [#657](https://github.com/benjamn/brane/pull/657)).
- Search marks where each hit matched, using the index's own stemming, and
  shows the part of a long narration or wiki section where the matches
  are, rather than its first two lines
  ([#652](https://github.com/benjamn/brane/pull/652)).
- A chat tool-use group with a failed call starts collapsed like any
  other; its red summary line still marks the failure, and a group you
  closed stays closed on reload
  ([#651](https://github.com/benjamn/brane/pull/651)).
- A message sent just after typing no longer comes back as a draft in the
  composer after switching away and returning
  ([#653](https://github.com/benjamn/brane/pull/653)).

Published while `benjamn/brane-npm` is private, so like 0.3.0–0.3.11 it
carries no npm provenance attestation.

## 0.3.12-rc.0 - 2026-11-16

Tagged in `benjamn/brane-npm` but never published to npm: its release run
failed before staging. Everything it carried is in 0.3.12-rc.1.

## 0.3.11 - 2026-11-06

- GraphQL fences highlight a federated schema correctly: `extend schema
  @link(...)` with no body no longer swallows the next definition, and `"""`
  block strings in values are colored as strings, not descriptions
  ([#645](https://github.com/benjamn/brane/pull/645)).
- The tool-use group's ⚙ summary line is a tap target only as wide as its
  text, so a tap beside it deselects instead of toggling the group
  ([#646](https://github.com/benjamn/brane/pull/646)).
- `whoami` reports `install_dir`, and the protocol prelude points agents at
  `AGENTS.md`, `docs/`, `SECURITY.md` and `DESIGN.md` there. The field
  appears once the daemon restarts on this version
  ([#648](https://github.com/benjamn/brane/pull/648)).

Published while the repository is private, so like 0.3.0–0.3.10 it
carries no npm provenance attestation.

## 0.3.10 - 2026-10-25

- On a phone held in landscape, the narrative screen drops its header
  and the tab bar becomes the top row, so the chat and terminal get the
  height back. Pins and split panes work as before. The header returns
  as it was when the phone turns back to portrait. Desktop windows and
  tablets keep the header at any shape: the test is the device, not the
  window. The terminal's quick bar also loses the empty band under its
  keys, where it had added the bottom safe-area inset a second time
  ([#507](https://github.com/benjamn/brane/pull/507)).

Published while the repository is private, so like 0.3.0–0.3.9 it
carries no npm provenance attestation.

## 0.3.9 - 2026-10-23

- The summary line under a narrative's header, on its list card and in the
  switcher sits where it belongs again: 0.3.8 had put it against the line
  above, touching it on iOS. Making the header a real button for the screen
  reader had let the browser's button font set the row's height; the row now
  declares its own, and the gap matches the one above it on each surface
  ([#638](https://github.com/benjamn/brane/pull/638)).
- In the header the summary is left-aligned, and scrolling it to the end
  brings the last word out from under the fade
  ([#637](https://github.com/benjamn/brane/pull/637)).

Published while the repository is private, so like 0.3.0–0.3.8 it
carries no npm provenance attestation.

## 0.3.8 - 2026-10-22

- The web app works with a screen reader and a keyboard. Every control
  says what it is: the send 🦋 is "Send", the tab 📌 is "Pin Chat" and says
  whether it is pressed, the 🦠 is "Narrative menu", the on-screen terminal
  keys are named. The narrative cards on the list, which a keyboard could
  not reach before, are links with a tab stop. Markdown headings are real
  headings, so a long narration can be walked by them, and a message that
  arrives is announced. The 📋 copy button keeps its look and gains a 24 px
  hit box. What is still open (pinch zoom, the terminal mirror, contrast)
  is in `docs/accessibility.md`
  ([#635](https://github.com/benjamn/brane/pull/635)).
- The audio dial no longer keeps scrubbing after a release it never heard,
  as when the mouse is let go outside the window: the drag ends and the
  playhead stays put. Letting go inside the ring, where a pixel swings the
  angle a long way, cancels the scrub rather than seeking somewhere
  arbitrary
  ([#633](https://github.com/benjamn/brane/pull/633),
  [#634](https://github.com/benjamn/brane/pull/634)).

Published while the repository is private, so like 0.3.0–0.3.7 it
carries no npm provenance attestation.

## 0.3.7 - 2026-10-21

- Operator verification, off until you turn it on. Enroll a passkey or
  security key from the Devices view, then run `brane config verification
  passkey`. From then on, a melded device must prove it is you (Face ID,
  Touch ID, a PIN, or a YubiKey's touch) before it acts: sending,
  spawning, typing into a terminal. Reads stay open. A refused act opens a
  lock sheet, which hops to the daemon's own `/verify` page and then retries
  what was refused. `brane config verification off`, from the Mac's shell,
  is always the way back. The design is in `docs/passkeys.md`
  ([#621](https://github.com/benjamn/brane/pull/621),
  [#625](https://github.com/benjamn/brane/pull/625),
  [#626](https://github.com/benjamn/brane/pull/626),
  [#630](https://github.com/benjamn/brane/pull/630)).
- Audio files open in the Files view and keep playing while you move around
  the app. One track plays at a time. A dial on the narrative's list card
  and in its header pauses it and scrubs
  ([#623](https://github.com/benjamn/brane/pull/623),
  [#628](https://github.com/benjamn/brane/pull/628)).
- Codex agents start again under Codex CLI 0.163, which removed
  `--full-auto`, and a revived one connects as its own narrative. Spawn and
  revive now share one launch line, run outside codex's shared daemon
  ([#627](https://github.com/benjamn/brane/pull/627)).
- A terminal mouse message whose fields aren't plain integers is dropped,
  not typed into the pane
  ([#622](https://github.com/benjamn/brane/pull/622),
  [#624](https://github.com/benjamn/brane/pull/624)).

Published while the repository is private, so like 0.3.0–0.3.6 it
carries no npm provenance attestation.

## 0.3.6 - 2026-10-15

- The 🦠 menu has a 🐚 Utility item, beside 🧬 Twin, that opens the
  Spawn dialog on its Utility side, in that narrative's fold, with the
  last utility run already picked: a `zsh` next to an agent is 🦠 → 🐚
  → Run. The list card's status-badge menu offers it too
  ([#618](https://github.com/benjamn/brane/pull/618)).
- Long fold paths in the Spawn dialog scroll sideways under a fade
  instead of ending in an ellipsis, so the tail that tells similar
  folds apart can be read
  ([#617](https://github.com/benjamn/brane/pull/617)).

Published while the repository is private, so like 0.3.0–0.3.5 it
carries no npm provenance attestation.

## 0.3.5 - 2026-10-14

- A browser holds daemons from one tailnet only. A meld link or "+ Add
  Daemon" entry for a host on another tailnet is refused before anything
  is sent to it, so a stranger's daemon (behind Tailscale Funnel, say)
  can't be melded into a browser that holds yours. To use another
  tailnet, use another browser, or remove this one's daemons first
  ([#613](https://github.com/benjamn/brane/pull/613)).
- A browser's first meld gets a warning card: continue only if you
  installed brane and ran `brane meld` yourself, and cancel a link
  someone sent you. A loopback daemon is accepted beside a tailnet and
  never decides one
  ([#615](https://github.com/benjamn/brane/pull/615)).
- Every row of the brane switcher has a ⋯. A daemon can be archived on
  this device, keeping its token so it is one tap from Reconnect, or
  deleted, which first signs this device out of it
  (`POST /api/token/forget`). A brane can be archived on the daemon, for
  every device: its ended narratives leave All branes, and its running
  ones never do. The home brane and the last brane showing can't be
  archived. The long-press that silently removed a daemon is gone
  ([#614](https://github.com/benjamn/brane/pull/614)).

Published while the repository is private, so like 0.3.0–0.3.4 it
carries no npm provenance attestation.

## 0.3.4 - 2026-10-14

- "All narratives" in the narrative switcher pushes the list in this tab
  again, so Back returns to the narrative; 0.3.3 opened it in a new tab
  on every click. It is still a link, so a ⌘-click opens a new tab, and
  that tab lands on the same daemon
  ([#611](https://github.com/benjamn/brane/pull/611)).

Published while the repository is private, so like 0.3.0–0.3.3 it
carries no npm provenance attestation.

## 0.3.3 - 2026-10-14

- A fresh `npm install brane` audits clean. The math syntax extension
  is now vendored (`src/math-syntax.ts`) instead of depending on
  `micromark-extension-math`, which pinned a second, older katex into
  every install (GHSA-238p-pmpm-9mq7) and led `npm audit fix --force` to
  propose brane@0.1.1 ([#608](https://github.com/benjamn/brane/pull/608)).
- In the web app, "All narratives" opens the list in a new tab, and a
  link opened in a new tab lands on the daemon it came from rather than
  the browser's default one ([#607](https://github.com/benjamn/brane/pull/607)).
- The 膜 glyph carries a caption — a quip or a tip about brane — that
  changes on each tap and nothing else; the empty state's words move
  above it, and it no longer says "No narratives yet" when they are all
  archived ([#606](https://github.com/benjamn/brane/pull/606)).
- The README, which is also the npm page, opens with a new
  introduction: what brane is for, the LIVE loop, and terminal
  mirroring ([#610](https://github.com/benjamn/brane/pull/610)).

Published while the repository is private, so like 0.3.0–0.3.2 it
carries no npm provenance attestation.

## 0.3.2 - 2026-10-13

- Archive is offered only once a narrative has ended, and the daemon
  enforces it: `PATCH /api/narratives/:id/archive` answers 409 while the
  narrative's status isn't `ended`, its agent is still connected, or its
  tmux session is up. Unarchiving is never refused
  ([#604](https://github.com/benjamn/brane/pull/604)).
- Archiving from a narrative's own 🦠 menu goes to the narrative list,
  and Back returns to the archived narrative
  ([#603](https://github.com/benjamn/brane/pull/603)).
- Swiping the narrative's header card down dismisses it to the list;
  Back returns ([#604](https://github.com/benjamn/brane/pull/604)).

Published while the repository is private, so like 0.3.0 and 0.3.1 it
carries no npm provenance attestation.

## 0.3.1 - 2026-10-12

- The shared web app ships with the release. It serves the `latest`
  release's own `expo/dist`, and a merge to `main` deploys nothing; a
  daemon running `main` serves its own newer bundle, through Isolate
  ([#600](https://github.com/benjamn/brane/pull/600)).
- The app knows no host. `brane meld` and `brane spawn --meld` point
  their QR at the `app_domain` config (`--app` / `--meld-app` for one
  QR), `GET /api/status` reports it, and Isolate and the in-app Meld
  work from whichever host serves the app
  ([#598](https://github.com/benjamn/brane/pull/598),
  [#599](https://github.com/benjamn/brane/pull/599)).
- The token is the only credential. The daemon no longer checks an
  origin allowlist: CORS answers `*` without credentials. The origin
  each device runs the app from is recorded and shown in the Devices
  list and `brane token list`
  ([#593](https://github.com/benjamn/brane/pull/593),
  [#595](https://github.com/benjamn/brane/pull/595)).
- The spawn dialog's "Other…" agent runs any command on the daemon's
  `PATH`, as `brane spawn <agent>` does, and spawn errors show in the
  dialog ([#596](https://github.com/benjamn/brane/pull/596)).
- New terminals start at the viewer's size, so launch redraws no longer
  pile up in scrollback, and the 🦾 menu gains "Clear 🧽" to clear a
  pane's scrollback ([#574](https://github.com/benjamn/brane/pull/574)).
- On a Fly machine the daemon keeps its ports across boots, and a revive
  repoints the fold's hook config at the running daemon
  ([#594](https://github.com/benjamn/brane/pull/594)).
- Vulnerabilities are reported through GitHub's private vulnerability
  reporting (see `SECURITY.md`)
  ([#597](https://github.com/benjamn/brane/pull/597)).

Like 0.3.0, published while the repository was private, so it carries
no npm provenance attestation. The copy of this entry in the 0.3.1
tarball says otherwise; it is wrong.

## 0.3.0 - 2026-10-11

The first release of this codebase. What ships:

- The `brane` CLI and userspace daemon: register directories as folds,
  spawn agents in them (Claude Code, Codex, Gemini, Goose, Amp, Copilot,
  Cline, Crush, or any command) under tmux, and keep every session's
  narrative in one SQLite database, every message with a stable `nid:seq`
  address.
- The LIVE loop: an MCP server injected into each agent session
  (`narrate`, `listen`, `whoami`, wiki and memory search), and the
  protocols agents read at runtime, in `protocols/`.
- The web app the daemon serves to any browser on your tailnet: chat,
  terminal mirroring, files, export, markdown with math and diagrams, and
  meld by QR code. Per-device and per-agent tokens, a presence prompt for
  new devices, and `brane token rotate`.
- Memory: local embeddings on `onnxruntime-node` fused with FTS5, across
  narratives and absorbed history (ChatGPT, organelle, local Claude Code
  stores).
- `brane doctor`, which runs the shipped test suite against the install.
- Node 20 or newer. AGPL-3.0-or-later.

## 0.1.1

An unrelated earlier package that held the name on npm (2020). Not an
ancestor of this code.
