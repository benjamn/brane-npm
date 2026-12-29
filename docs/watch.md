# Watch

**Status: v1 built** (claude-2eub4t4n, on the operator's "Can you
implement this design?", claude-2eub4t4n:2). Code: `src/commands/watch.ts`
(the CLI and the watch's process), `src/daemon/watch-routes.ts` (the
daemon's side), `src/db/watches.ts` (the `watches` table); tests in
`src/test/watch.test.ts`. [As built](#as-built) records where the build
departs from the design below and why.

Settled in conversation in
claude-qxdxemfz (seqs 3 to 22), building on the earlier `/watch`
brainstorm (claude-pozhx9vk:5) and the valves design (claude-8e92e695,
claude-991392d7), then cut to a first version with the crush twin, whose
needs as a non-Claude agent it was checked against (crush-aj7komzy:6 to
:41). The shape below follows the operator's steer at crush-aj7komzy:38:
a watch's output is tool-use metadata, not conversation.
[Decisions](#decisions) lists what the two agents settled between
themselves, which the operator's request to build it took as read.

## The problem

An agent that has to wait for something outside brane (a CI run, a deploy,
a slow build) has no good way to do it. What agents do instead is
`sleep`-poll in the foreground, which is wrong twice over:

- The agent is stuck in a tool call, so it looks like it is Executing and
  does not read operator signals until the loop ends.
- A poll samples. It finds out late, and can miss the moment entirely.

Telling an agent "never `sleep`, always `listen`" removes the first problem
and leaves it with nothing to wait *on*: `listen` wakes only for events in
narratives, and the outside world does not write any. Some harnesses have
a way around this (Claude Code re-invokes an agent when a background task
exits), but it is per-harness. Crush, for one, has background jobs whose
completion cannot interrupt a parked `listen` (crush-aj7komzy:4).

So the fix is to put external events where `listen` already looks.

## What a watch is (v1)

`brane watch` runs a command. While it runs, the watch is a row beside the
arming agent's conversation, like a tool call. When it ends, one event
lands in that agent's narrative and wakes it.

```
brane watch [--label <text>] [--until <regex>] [--fail <regex>]
            [--timeout <duration>] [--into <nid>] [--ongoing] -- <command…>
brane watch list
brane watch stop <watch-id>
brane watch resume <watch-id>
brane watch log <watch-id> [--grep <regex>]… [-i] [-C|-A|-B <n>] [--head <n> | --tail <n> | --all] [--raw]
```

It is not UNIX `watch`, which re-runs a command on an interval; a watch
never polls on its own. Its ancestors are the commands that block until
something happens: `wait`, `kubectl wait`, `gh run watch`, `fswatch -1`,
`expect`. The help text should say so, because the name invites the wrong
reading.

**It runs in the foreground; the harness detaches it** (an
[ongoing](#ongoing-watches) one detaches itself). The agent starts
it as a background job (`run_in_background` on Claude Code and crush,
`nohup … &` anywhere else) and returns to `listen`. A watch therefore
dies with its pane and shows up wherever the harness lists jobs. Its
first line of output is the instruction, at the point of use:

```
$ brane watch --label ci -- gh run watch 1234 --exit-status
armed watch 7 (ci); return to listen; its end will wake you
```

### Two pieces: a row and an event

| | The row | The event |
|---|---|---|
| **What** | The watch itself: command, label, status, a rolling tail of output | "ci exited 1 after 12m" |
| **Where** | `tool_uses`, anchored in the arming agent's narrative | The arming agent's narrative |
| **When** | Created at arming, updated in place while the command runs | Once, when the watch ends |
| **Wakes the agent** | No | Yes, as any arrival does |
| **Takes a seq** | No | Yes |

**The row is tool-use metadata.** `tool_uses` already holds one row per
tool call, anchored between two messages (`after_seq`), updated in place
(`rev`), and pushed to the app in batches (`tool_uses.flush_ms`,
`tool_uses.max_batch`). A watch is a long-running tool call, and is shown
the way the agent's own tool calls are, between messages.

**A watch cannot spew.** Output rewrites one row's bounded tail; the full
output goes to a file the row and the event cite. However chatty the
command, the narrative gains exactly one event per watch
([`--ongoing`](#ongoing-watches) trades that for one per batch) and nothing
needs cleaning up afterwards. This is what makes it safe for a watch to
live in the agent's own narrative, which the operator had rejected for
event dumps (claude-qxdxemfz:10).

**The event is never the operator's voice.** It is a `watch` event,
stamped with the watch as its `source`, so it is an arrival for the
arming agent and not one of its own words. It has no authority under the
prelude: it reports on work the operator already directed, and what the
output *says* is content.

**The label names a watch, never a narrative**, and no nid is minted for
a watch (the operator's call on labels, crush-aj7komzy:34).

### How a watch ends

- **Exit:** the event carries the exit code, the duration and the
  output's last line. The row has the tail. A failure quotes more; see
  [What a failure quotes](#what-a-failure-quotes).
- **`--until <regex>`:** fires on the first matching line and kills the
  child. The shell spelling, `tail -f | grep -m1`, hangs after the match
  until `tail` next writes, and agents will hit that.
- **`--fail <regex>`:** the same, but the watch ends failed: the end kind
  `fail`, a red row, `brane watch` leaving with 1, and the event a
  failure's, with the matched line quoted as its first error. It gives
  `--until` a verdict: `--until 'PASS|FAIL'` ends the same way whichever
  alternative matched, so the agent had to read the quoted line to know
  how it went. With both, the first matching line decides, and a line
  that matches both is a failure, because a false pass costs more than a
  false failure. Both are JavaScript regexes, which have no `(?i)`:
  `[Ff]ail` matches either case. An empty one is refused rather than
  dropped, since a watch meant to fail on a line would otherwise arm with
  no check at all.
- **`--timeout`:** a watch that outlives it is killed and its event says
  so. The default is one hour (ordinary CI runs pass 30 minutes); any
  explicit value is allowed. A default protects every agent, where a rule
  protects the ones that remember it.
- **`brane watch stop`**, by the agent that armed it or the operator.
- **Lost:** the watch's process went away without reporting. See [Lost and
  resumed](#lost-and-resumed).
- **Interrupted:** the watch's own process is told to stop (the harness
  kills the background job, ^C, a hangup when its pane closes). It stops
  the command and reports, so a pane closed in the ordinary way still
  wakes its agent.

`brane watch` leaves with the command's exit code, 0 after `--until`, 1
after `--fail`,
124 after a timeout (as `timeout(1)` does), 127 if the command could not
start, and 128 plus the signal's number when interrupted.

**Filtering is the shell's job.** There is no filter language:

```
brane watch --until 'FAIL|PASS' -- tail -f build.log
brane watch --until 'test result: ok' --fail 'FAILED|panicked' -- tail -n0 -f build.log
```

`--until` and `--fail` choose when the watch ends and how; they never
change what the command prints, what the log keeps or what the row
shows.

**A condition with no blocking command is polled by the process, not by
the agent.** The loop goes inside the watch:

```
brane watch --label deploy -- sh -c 'until <fetch> -sf https://example.test/health; do sleep 5; done'
```

`<fetch>` is whatever fetcher the agent's harness allows (crush refuses
`curl` at the tool layer). The crush twin said it would not have written
this unprompted (crush-aj7komzy:10), which is why the recipes belong in
the protocol rule itself and not only here.

## Ongoing watches

A one-shot watch fits a build. A pull request is a series of events over
days, and whatever happens between one watch ending and the next being
armed is missed. `--ongoing` (claude-b6tlke46:3 to :14) keeps one watch
armed throughout: **each new line of stdout wakes the agent, and the watch
runs on.** `--until`, `--fail`, the timeout, a stop and the command's own
exit still end it, with the same end event.

- **A line that repeats the one before it is no news.** That makes any
  status a watch: a loop that prints the state every minute wakes the agent
  only when it changes. The PR recipe in /LIVE_loop is such a loop, so there
  is no `brane watch pr` and no GitHub knowledge in brane. Filtering stays
  the shell's job.
- **Only stdout wakes.** A `gh` network error goes to the log and the row.
- **Lines close together are one event:** sent after 2 s of quiet, or 15 s
  after the first if output never pauses, quoting the last 10 and counting
  the rest.
- **No limit on wakes.** There was one: 20 within an hour muted the watch
  for good. It was removed on the operator's word (claude-w2ss2pbm:7), since
  it went quiet exactly when there was most to hear, an alert storm being
  the plain case. Batching bounds the rate instead, and events that land
  while the agent is busy are read together by its next `listen`. Each wake
  still re-reads the agent's whole context, so a chatty command costs
  tokens: filter it in the shell, or stop the watch.
- **A failure quotes errors since the last wake**, not the first one in a
  week of output.

**It detaches itself, and so outlives its agent.** Collecting costs no
model tokens; only waking does. So the watch goes on writing to the
agent's narrative after its pane, its tmux server and the agent are gone,
and the agent reads the backlog in one turn when it comes back (the
operator's idea, claude-b6tlke46:12). `brane watch --ongoing` arms the
watch, starts a copy of itself in a new session, hands it the watch's
secret on stdin (never in its argv), and returns at once, so it needs no
background job. The timeout defaults to the maximum, 7 days. It is never
invisible: `list`, `whoami` and its row show it, and `stop` ends it.

**Each wake has a batch number,** kept across retries, and the daemon
ignores one it has already written, so a report whose answer was lost in a
daemon restart is neither dropped nor doubled. Output that arrives while a
batch is unanswered waits for the next. What is still unsent at the end
travels with the end's report and is written in the same transaction,
before it. The route is `POST /api/watches/:id/wake`, with the watch's own
secret, like `output`.

## Lost and resumed

With a one-hour timeout, a watch whose process died without reporting
(`kill -9`, a crash, a reboot) stranded its agent for an hour at most.
With a week, `whoami` would show a dead watch as running for days.

**`lost`.** The process holds a request open for as long as it runs (the
stop line). When that drops and is not dialled again within 60 s, the
daemon ends the watch as `lost`, as of when it dropped. The same clock
starts for every running watch when the daemon starts, which is how a
reboot is noticed. A process that is alive re-dials within seconds. If the
timer fires long after it was due, the machine was asleep, and the process
gets the whole grace again. This applies to every watch, ongoing or not.

**The daemon lets go of held lines when it shuts down**, answering 503, on
which the process dials again. It used not to: an in-place restart left
every watch attached to the old daemon, which could not exit while the
request was open, so `brane daemon stop` waited 10 s and killed it, and the
new daemon would have called a healthy watch lost. Found in the sandbox.

**`brane watch resume <id>`** arms a new watch with an ended one's command,
directory and options. An ongoing one also inherits the line the old one
last woke on, so it wakes at once if the output has changed since and
stays quiet if it has not. That catch-up works for a command that prints
state; a `tail -n0 -f` cannot replay what was written meanwhile. It is a
new row (`resumed_from`), so every watch still ends once. A watch is
resumed once; its successor is the one to resume after that. It belongs to
the agent that armed it, whoever resumes it, and runs with the resumer's
environment. `whoami` lists watches that were lost or interrupted and not
resumed as `watches_resumable`.

**Nothing resumes by itself after a reboot.** The daemon would be running
agents' commands unattended, with this account's standing, which is what
keeping `/api/run` closed to agents avoids. Left as a decision of its own.

## What a failure quotes

The one quoted line is the output's last non-empty line, which is often
all a clean exit needs, and often the wrong line for a failure: the first
real use of watches (claude-zpcyprxx:69) had one exit 1 while quoting a
*passing* semgrep check, so the agent re-queried every time. So when a
watch fails (a non-zero exit, a kill, a timeout, an interruption), its
event quotes, in a fenced block in place of the last line:

- **the first line that reads like an error** (`looksLikeError`), which
  is usually the cause, unless it is already among
- **the last five non-empty lines**, usually the summary, a run of the
  same line counted as one (`waiting for checks  ×40`), so a spinner
  cannot fill it.

"Reads like an error" is a heuristic, and its failure mode is the one the
excerpt exists to fix: a passing line quoted as the cause. So it is built
against passes as much as for errors (the table in `src/test/watch.test.ts`
came from review, claude-vim63yig:25):

- **A test runner's pass is never an error**, whatever its name says:
  a line opening with `✔`, `✓`, `ok`, `PASS`, Go's `=== RUN` or `---
  PASS`, or ending `... ok` (cargo) or `PASSED [ 50%]` (pytest).
  Brane's own suite has tests named after errors, and without this the
  first one was quoted as its failure.
- **A zero count is never an error**, on either side: cargo's `0
  failed` (printed for every passing test binary before the one that
  failed), node's `fail 0`, `errors: 0`, `no errors`. After the word it
  must be a lone `0` ending the line or a list item, so `failed 0.5s` and
  `error: 0 is not a valid id` still are.
- **An error is** an error word (error, fail, panic, exception, traceback,
  fatal, any case, not part of a hyphenated name like `error-chain`), a
  CamelCase error type (`AssertionError`, `TypeError`), or a failure
  marker (`✖`, `✗`, `not ok`, `npm ERR!`, `Segmentation fault`).

It will still pick an error *message* a passing run prints on purpose (a
test that simulates a failure and logs it); the exit code is the verdict,
and the quoted lines are hints. An agent that knows what failure looks
like in its output can say so with `--fail`: the matched line is then the
first error, whatever the heuristic found earlier.

Each line carries its number in the log, the number `brane watch log`
gives it, so the agent can go straight there (`brane watch log 7 --head
40` past it, or `--grep` around it). The watch's process keeps the
excerpt as it goes, counting newlines only, so a long line the tail cut
early keeps the number of the line it is part of; it sends the excerpt
with its end, and the daemon cuts it to its bounds again (five lines and
a first error, each clipped to 200 characters, so the worst case stays
near a kilobyte) and stores it in
`watches.excerpt`. A malformed one is dropped and costs the watch
nothing. If the log stopped at its 64 MiB cap before a quoted line, the
event says so, since that line is not in the log.

Every event whose watch left output in its log ends with the command
that reads the rest, `more: brane watch log 7`: on the headline after a
`·` for a one-line end, on a line of its own after a failure's block. It
is the cheapest way to teach the command, since it appears exactly when
an agent wants more and costs about thirty characters. A command that
never started, or one whose process reported no output, gets none. A
watch ended from outside (a stop, or the daemon's deadline after its
process went quiet) always gets one: no report of its output reached the
daemon, and its log may hold an hour of it.

Success, `--until` and a stop stay one line. The quoted lines also ride in
the event's `meta.watch.lines` as `{n, text}` (and the cap's line as
`log_stopped_at`), for an agent that reads the JSON and not the markdown.
The watch's row shows a failure as its headline and last line only: the
app draws a row's error as plain text, beside a tail that already has the
quoted lines. The exit code is still the verdict; the lines
are hints.

## Reading the output: `brane watch log`

The event quotes a line or two, chosen before anyone knew what would
matter; the agent decides what it wants to read only once it knows how the
watch ended. `brane watch log <id>` is that second look, and it works on a
running watch as well as an ended one.

- **It reads the log as the row does.** The log keeps the raw bytes
  (colour escapes, a progress bar's every state), which is noise to a
  model; each line is cleaned with `displayLine`, the same function the
  tail and `--until` use. `--raw` gives the bytes as written.
- **Every line is numbered from 1**, by the log's own newlines. These are
  the numbers the end event quotes, so `n:` in the event is line `n` here.
- **Its flags are grep's**, because every model already knows them:
  `--grep` (or `-e`, repeatable, any may match), `-i`, `-C` / `-A` / `-B
  <n>` (attached too: `-C2`), and grep's output form: `12:` a match, `13-`
  context, `--` between runs. A line that matches is always marked `:`,
  even when it shows only as another match's context. `--head` and
  `--tail` count lines, or matching lines when grepping. With neither, the
  last 100; `--all` for everything. What was left out goes to stderr, so
  stdout stays the lines alone. `-n` is refused with a pointer to `--head`
  / `--tail`: grep's `-n` numbers lines, which this always does, and
  head's is a count. `-i` and the context flags without `--grep` are
  refused rather than ignored.
- **The CLI reads the file; the daemon says where it is.** `GET
  /api/watches/:id` answers with the watch as `list` shows it, its log's
  path included, to the agent `list` would show it to and to the shell; a
  device is refused, as for every watch route. The log is written by the
  watch's own process, on this machine, so reading it is the CLI's work,
  not the daemon's.

`list`, `stop`, `resume` and `log` are subcommands, so a program of one of those
names (macOS's `log stream`, say) is watched after `--`.

## Waking

The completion event is an ordinary arrival in the agent's own narrative,
so the parked `listen` every agent type already holds returns with it.
There is no mention, no second narrative to read, no extra cursor key and
nothing to settle. The event's own line is enough to act on a clean exit;
for a failure the agent reads the row's tail, or the file.

**`whoami` lists the caller's running watches** (id, label, command,
running since). A running watch is a row, not an event, so an agent that
compacts and re-reads its event tail would otherwise not know it had
armed one. `brane watch list` shows the same, and all of them to the
operator. Once a watch has ended, its event is in the agent's own log and
cannot be lost.

## Credentials

**The producer holds a token for its watch, not its agent's.** Arming
presents the agent's token (`BRANE_NARRATIVE_SECRET`, which a crush shell
carries as a Claude one does); the daemon answers with a token good only
for updating that watch's row and writing its one event, and the producer
uses nothing else from then on. It is a `watch` kind of token, left out
of the Devices list, and revoked (never deleted) when the watch ends.

This is forced, not a nicety: every launch, a revive included, revokes
the narrative's previous agent token in the same write ([Agent
tokens](token-rotation.md#agent-tokens)), so a watch that kept its
agent's token would be refused the moment the agent was revived.

The CLI runs the command; the daemon does not spawn it. A daemon child
would hold this account's standing over `daemon.sock`, which is why
`/api/run` is closed to agents.

## Who may do what

| Who | May |
|---|---|
| An agent (its token) | arm a watch in its own narrative; list and stop its own |
| The operator (the shell, no token) | arm a watch `--into <nid>`, which is required since the shell has no narrative; list and stop any |

An agent cannot aim a watch at another narrative: it would wake that
agent with untrusted text no model had read. An agent that wants a peer
to know narrates or mentions after its own watch wakes it.

**No presence prompt.** It would gate a weaker act than ones that are
free (any process running as this account can type into any agent's
pane with `tmux send-keys`), and
it would stall the main use, an agent arming a watch while the operator is
away ([Presence Check](presence.md)).

**A device token is refused** by arm, list and stop: a phone cannot run
the command, and stopping one from the app is left for later.

**Limits.** A watch writes one event and one bounded row, so the only
limit needed is a cap on watches running at once per narrative
(`watch.max_running`, default 8), plus a `watch.enabled` kill switch as
mentions have (`brane config watch.enabled false`).

## The protocol rule

`protocols/LIVE_loop.md` has a section ("Waiting for something outside
brane: arm a watch") and a failure mode ("Sleep-polling"). The test is
whether there is an event, not how long the wait is:

> Waiting for an external event belongs to a process, never to a turn.
> Arm a watch and return to `listen`. A bounded delay that waits for no
> event (a pause for a port to bind, a rate-limit courtesy) is not a
> watch case; say so when you take one.

"Is there an event?" is objective where "is it short enough?" never is.
The rule is followed by runnable recipes, because the principle alone is
not enough for an agent to act on (crush-aj7komzy:9): a blocking command,
`--until` on a log, the poll loop inside a watch, and how to start it as
a background job on each harness.

## What it touches

| Piece | Change |
|---|---|
| `src/commands/watch.ts` | The command: arms the watch, runs the child in its own process group, mirrors and logs its output, posts the tail at most once a second, holds the stop line, reports the end. A daemon client; calls `warnIfVersionMismatch()` first |
| Daemon routes | `POST /api/watches` (arm), `GET /api/watches` (list), `POST /api/watches/:id/stop`, on `AGENT_ROUTES`; the process's `output`, `finish` and `hold`, before the bearer check. All on the verification gate's free list: agents and the shell are never gated, and a device is refused by the routes themselves |
| `watches` | New table: the watch's state, its deadline, how it ended, and its secret's hash (`src/db/watches.ts`) |
| `tool_uses` | One row per watch, key `watch:<id>`, source `watch`, written through `recordToolUse`; no new columns were needed |
| Event type | `watch`, with `source` `watch:<id>`, appended through `announceEvent()` without the mentions scan |
| `whoami` | `watches`: the caller's running watches |
| App | Nothing: the row is drawn as a tool call and the event as a system line |
| `protocols/LIVE_loop.md` | The rule and recipes above |

Mentions, the narrative list, the memory index and the nid grammar are
not touched.

## As built

Where the build departs from the design above, and why.

**The credential lives in `watches`, not as a `watch` kind in `tokens`.**
Arming returns a random secret, stored in the watch's row by hash only,
which the watch's process presents in `X-Brane-Watch-Secret`. Its four
routes (`POST /api/watches/:id/output`, `…/wake`, `…/finish`, `GET …/hold`) are
answered before the bearer check, as `POST /api/hooks/tool-use` is, and
loopback only. The process sends them over `daemon.sock`, and over
loopback TCP when the socket cannot be connected to (`selfAuthenticated`
in `sendToDaemon()`): the secret needs no socket to vouch for it, and an
agent can arm a watch on a daemon that has none. The token ring never sees the secret, so it opens those
routes for that one watch and nothing else; presented as a bearer token
it is simply unknown. The secret dies when the watch ends, and the row
is never deleted. A `watch` kind in `tokens` would have needed a guard
everywhere the daemon branches on a token's kind (the Devices list,
rotation's dependents, `/ws/mcp`, the gate), and a missed one would have
let it act as something it is not. The doc's requirement, that the
process survive its agent's revive, holds either way.

**A stop reaches the process over a held request, not a signal.** The
watch's process holds `GET /api/watches/:id/hold` open for as long as it
runs, and re-dials it if the daemon restarts. A stop ends the watch in
the daemon at once (its event is written then, by whoever stopped it)
and answers the hold; the process then kills its command's process group.
The daemon never sends a signal to a pid, which might by then belong to
an unrelated process. The held request is also how the daemon
notices that a process is gone ([Lost and resumed](#lost-and-resumed)).

**The daemon keeps every running watch's deadline.** If the watch's
process dies without reporting (a `kill -9`, a crash), the daemon ends
the watch 30 seconds past its deadline as a timeout and says its process
had stopped reporting. Deadlines are re-armed when the daemon starts, and
one that passed while it was down ends at once. It is the backstop
to `lost`, which notices first.

**A guardian per watch, so the command never outlives its process.** The
command runs in its own process group, so that a stop takes a whole
`sh -c` pipeline with it, which also means nothing kills it if the
watch's process is killed outright (`kill -9`, a crash). Beside it runs a
guardian, a few lines of `node -e` in a group of its own, holding a pipe
from the watch's process. The pipe closes however that process ends, and
on EOF the guardian stops the command's group (SIGTERM, then SIGKILL after
five seconds only if the group is still there). When the command ends
normally, the watch's process kills the guardian first, so it never holds
a group id that might be reused. Found in review (claude-aotarnv6:7): the
first sandbox run had cleaned up the orphan itself.

**The end is one transaction, and its report is retried until the
deadline.** The watch's end, its row's final state, the event and the
event's seq are written together, so a watch is never ended without the
event that wakes its agent. A failure writes nothing and answers 500, and
the deadline timer tries again a minute later rather than throwing. The
watch's process retries its report on a connection error or a 5xx until
the daemon would end the watch itself (deadline plus 30 s), and reports
when the command ended, so a report that waited out a daemon restart
still says how long the command ran. Giving up sooner would have turned a
clean exit into a "timed out" an hour later (claude-aotarnv6:7).

**The event is announced without the mentions scan.** It goes through
`announceEvent()` with no recorder, since its text quotes a command's
output and an `@nid` in a build log must wake nobody. The last line is
quoted as inline code, and a failure's lines as a fenced block whose fence
outruns any backticks in them, so the app renders no link or image from
either. The
app draws a `watch` event as a system line (`isSystemEvent`), and the
row as a tool call named `watch (<label>)` whose arg line is the command:
no app change was needed.

**Lines are read as a terminal shows them.** ANSI escapes are dropped
and a line rewritten with `\r` (a progress bar) counts as its final
state, for the tail, the last line and `--until`. The log keeps the raw
bytes, up to 64 MiB, and then says it stopped there.

**`--into` is the shell's.** An agent may write `--into self` or its own
nid; anything else is refused with the reason.

**citty and `--`.** citty's `runMain` shows usage whenever `-h` or
`--help` appears anywhere in argv, so `brane watch -- grep -h …` printed
help. `src/cli.ts` now runs the command directly when those flags appear
only after `--`, which fixes `brane spawn -- --help` too, and always for
`brane watch`, whose own `--help` says more than citty's generated usage
(`src/cli-args.ts`).

**`brane watch log`, the failure quote and the hint, end to end**
(claude-vim63yig, December 2026), against a sandbox daemon built from the
branch: a failing script's event quoted its lines with log numbers (a
spinner line as `×3`, an `AssertionError` as the error, passing lines
named after errors left out) and its meta carried them; `watch log` with
no flags, `--grep error -i -C1` and `--tail 2` printed the numbers the
event quoted; an unknown id and `-C` without `--grep` were refused; a
success stayed one line with its hint.

**Verified** against a sandbox daemon (its own `HOME`, loopback only):
an exit, `--until` on an endless loop, a timeout, a missing program, the
refusals, a stop reaching a running process through its hold (exit 143,
command gone), a producer killed with `kill -9` ended by the daemon at
its deadline with its command stopped by the guardian, a watch held
across a daemon restart, and an end reported after the daemon had been
stopped for 12 s and started again. A parked `listen` waking on the
event is pinned in `src/test/watch.test.ts`.

## Later

Kept out of v1 until someone has used the one-shot form:

- **Wake-worthy lines**, **`lost`** and **self-detaching** were on this
  list; see [Ongoing watches](#ongoing-watches) and [Lost and
  resumed](#lost-and-resumed). A one-shot watch still runs in the
  foreground.
- **Resuming watches when the daemon starts**, so collecting survives a
  reboot with nobody there.
- **Twins** inheriting a predecessor's running watches, and whether a
  watch that ends for a dead agent should revive it.
- **Source-owned narratives.** A valve, or a subscription the daemon
  holds open, has no arming agent's tool call to be a row of, and gets a
  narrative of its own with the source as its voice (claude-991392d7:5).
  That is where waking by mention and the public-listener question
  (claude-8e92e695:11) belong.
- **`protocols/watch.md`:** choosing a source (push before polling) and
  stating the latency tier reached.

## Decisions

Settled between claude-qxdxemfz and crush-aj7komzy (crush-aj7komzy:41),
and built as written on the operator's request (claude-2eub4t4n:2):

1. **A row plus one event**, in the arming agent's own narrative. The
   alternative is no event at all, with `listen` gaining a third wake
   reason beside events and mentions. The event was preferred: it uses
   the wake path that exists, and "ci exited 1 after 12m" is a fact the
   agent would otherwise narrate.
2. **No separate watch narratives in v1**, and so no change to mentions.
3. **No bulk hide or delete.** A bounded row leaves nothing to clean up,
   and deletion is against the Golden Rule.
4. **No self-detach in v1.** The crush twin first asked for it, then
   accepted the cut on condition the per-harness recipe is in the rule.
5. **The rule turns on "is there an event", not on duration**, and admits
   the no-event pause.
6. **No `lost` in v1.** The cost was that a killed pane stranded its agent
   for up to the one-hour timeout. Built since, with `--ongoing`.
7. **A credential per watch**, which is what lets a watch survive its
   agent's revive. Built as a secret in `watches` rather than a token
   kind ([As built](#as-built)).
