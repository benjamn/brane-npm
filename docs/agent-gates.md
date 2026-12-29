# Agent Gates

What an agent's narrative may reach of the rest of brane. The operator
decides, per narrative, from the app.

Code: `src/db/gates.ts` (table, resolution), `src/daemon/agent-gates.ts`
(policy, routes), checks called from `src/daemon/server.ts`,
`src/shared/gates.ts` (names and the dialog's words),
`expo/components/GatesDialog.tsx`. Tests:
`src/test/agent-gates.test.ts`, `src/test/gates-dialog.test.ts`.

[`AGENT_ROUTES`](token-rotation.md#agent-tokens) says which routes exist
for agents, the same for every agent. A gate says what one agent may do
through them.

Not the [verification gate](passkeys.md), which asks a device to prove the
operator is holding it. Setting an agent gate is an act that one can cover.

## The gates

| Gate | Values | Covers |
|------|--------|--------|
| `foreign.read` | on, off | Reading another narrative by id: `listen` cursors, `narrative_info` by nid, and over HTTP its events, export, tool uses, payloads |
| `foreign.search` | on, off | Finding other narratives: `narrative_search`, `narrative_info` browsing, `list_peers`, `list_branes` |
| `foreign.narrate` | on, off | Writing an `agent_signal` into another narrative |
| `foreign.revive` | on, off | Restarting another narrative: `POST /api/revive/:nid`, the `revive` tool |
| `narrative.create` | on, off | Starting a new narrative: spawn, twin, a revive that switches agent |
| `agent.spawn` | on, off | Launching an agent tool other than its own. Off still launches its own type |
| `wiki.shared` | on, off | Other folds' shared wiki pages |

An agent's own narrative has no gate. It can always read, narrate into
and search its own.

### Off still reaches kin

A `foreign` gate that is off still reaches (`isKin`):

- **Parent and children**, for all four. The parent is the owner of the
  token that minted the narrative's first agent token (`recordLauncher`).
  First, not latest, so a revive by someone else changes nothing.
- **Twin and predecessor**, for `foreign.read` and `foreign.search` only.
  The predecessor is in the twin's `started` event's `re`. Not for writing
  or reviving: anyone who can read a narrative can twin it, and the twin
  would then be a way to write into it.

`/ramify` and `/twin` therefore work with everything off. Mentions and
received messages give no reach.

### Combinations

- **Finding needs both `foreign.search` and `foreign.read`**
  (`searchReach`). With either off, searches and listings return the
  caller's own narrative and its kin. The search tool itself is never
  refused.
- **Spawn:** `narrative.create`, and for another agent type `agent.spawn`.
- **Twin spawn:** the same, and `foreign.read` reaching the source.
- **Revive in place:** `foreign.revive` reaching the target, and for another
  agent type `agent.spawn`.
- **Revive as a new narrative** (agent switch, absorbed import):
  `foreign.revive` reaching the target, then as a twin spawn.

## Subjects and resolution

A row in `agent_gates` gives a subject a value for a gate. A subject is a
narrative id, `type:<agent_type>`, or `*`. A narrative's value is the first
that exists (`resolveGate`):

1. its own row
2. its agent type's row
3. the `*` row, skipped for `external` narratives
4. the built-in: on for a spawned narrative, off for an `external` one

Its own row applies from its next call. The defaults (2 to 4) are the ones
in force **when its session started**, so changing a default leaves running
agents alone:

- `narratives.gates_from` is when the session took its defaults, or null
  for since `created_at`. A default row counts if it was live at that
  instant, which `set_at` and `revoked_at` say: the table is its own
  history, and nothing is copied per session.
- A revive in place takes today's defaults (`takeDefaults`), whoever or
  whatever does it, a wake from sleep included. A revive that finds the
  session running changes nothing.
- A session that has ended holds today's defaults, since that is what it
  would start with. Otherwise closing a default would leave every ended
  session "holding more" than agents do, and none could revive one.
- An `external` agent's session is its connection. Coming back to the same
  narrative after its last bridge closed, or after the daemon restarted,
  takes today's defaults (`takeDefaultsOnReconnect`). A spawned agent's
  bridge redialing does not.
- Narratives older than the column took the defaults in force when it was
  added.

The operator can still change running agents: 🔑 Defaults offers to
**also apply** the defaults to the running sessions they cover
(`POST /api/gates?subject=&apply=running`). That moves each session that
would change to every current default, not only the last one changed, so the
offer names the gates that differ. A session's own rows still win.

Setting a gate revokes the earlier row and inserts a new one. Rows are
never deleted. `set_by` is the device token's id, or
`inherited:<parent>`. A row with an unknown value is ignored.

Defaults are rows, not `brane config` keys: `brane config` writes the
database from the shell, which every agent has.

## Inheritance

When an agent's token spawns a session, or revives one as a new narrative,
the new narrative is capped at the launcher's gates (`capChildGates`): it
gets a row, off, for each gate that is on for it and off for the launcher.

The cap is taken once, at spawn. Narrowing an agent later does not narrow
sessions it already started, and the dialog says so.

An agent may revive in place only a narrative with no gate on that it
has off, as it stands or with today's defaults (`reviveRefusal`), and never an archived one, whatever its gates:
restarting what the operator put away is the operator's act, and unarchives
it. Continuing an archived narrative as a new one is a twin spawn, as above.

## Setting a gate

Only a device token may. Agent tokens and this account over `daemon.sock`
are refused, as for a `human_signal`: every agent can reach the socket.
There is no CLI verb and no presence prompt. Under [operator
verification](passkeys.md) the route is the act `set-gate`, not in the fresh
class by default.

| Method | Path | |
|--------|------|-|
| `GET` | `/api/gates` | Vocabulary and live rows. With `?subject=`, that subject's rows and `resolved`: each gate's value and origin, for a narrative, an agent type or `*` (`earlier: true` when a narrative holds a default that has since changed). For a default also `running: { count, gates }`: the running sessions that would change if it were applied to them. Closed to agents |
| `POST` | `/api/gates` | `{ subject, gate, value }`, or bodiless `?subject=&gate=&value=`. `value: "default"` withdraws the subject's row. Answers as the `GET` for that subject. `?subject=&apply=running`, for a default and with no gate, applies the defaults to running sessions |

## The dialog

One dialog, seven switches, opened from two 🦠 menus:

- **A narrative's 🦠 → 🔑 Gates**, on the header and the list card.
  Left out for `utility` and `absorbed` narratives, which have no agent.
- **The list page's 🦠 → 🔑 Defaults**, with a picker: All, the
  agent types by how recently they were spawned, then `external`.

Each switch says where its value comes from: "Set here" (with a Reset),
"Limited by its parent" for a row `capChildGates` wrote, or the default it
falls back to. Search reads "No effect while reading is off". Kin, the
revive rule and the spawn-time cap are explained under the switches, only
while one is off.

The daemon resolves every value and answers a change with the subject's
whole state, so the app holds no copy of the resolution order. Changes go
one at a time: two answers that crossed could leave the older one showing.

Picking another agent type keeps the last one's switches on screen, inert,
until its own arrive, and dims them past 300 ms. A spinner in between
collapsed the card on every tap. The card also keeps the tallest it has
been, since it is centered and only some subjects have notes.

## Where it is checked

MCP tools, keyed on the bridge's narrative:

| Tool | Check |
|------|-------|
| `narrate` with `nid` | `foreign.narrate` on the target, and `foreign.read` on every cursor, both before anything is written |
| `narrate` with `wait` | A target the caller may not read is left out of the wait |
| `listen` | `foreign.read` on every narrative in `after`, `before`, `tail`, at start and again when it answers |
| `narrative_search` | Limited to `SearchReach.nids` before ranking; naming another brane is refused |
| `narrative_info` | By nid: `foreign.read`. Browsing: limited to `SearchReach.nids` inside each query, before its limit |
| `list_peers`, `list_branes` | Filtered by `searchReach` |
| `revive` | `reviveRefusal` |
| `list_wiki`, `read_wiki`, `search_wiki` | `wiki.shared` when widening past the caller's fold and the install fold |

HTTP, for an agent's token (`agentGateRouteRefusal`, after `agentRefusal`):

- Routes on one narrative check `foreign.read`; `POST /api/revive/:nid`
  checks `foreign.revive`, then `reviveRefusal` in the handler.
- Collection routes (`GET /api/narratives`, `/api/narratives/recent`,
  `/api/branes`, `POST /api/search`) need `foreign.search` and
  `foreign.read` on. They do not filter; the MCP tools do.
- Wiki routes need `wiki.shared`.
- `POST /api/spawn` needs `narrative.create`, then `spawnRefusal` in the
  handler.

A test fails when a route is added to `AGENT_ROUTES` and is neither gated
here nor listed in the test's `NEEDS_NO_GATE`.

A refusal is a tool error or a 403 naming the gate. `whoami` reports the
caller's gates.

## Limits

- Hygiene, not containment. An agent runs as the operator's account and can
  use `daemon.sock` without its token, where no gate is checked, or open
  `brane.db`. Gates are enforcement only where the agent does not share
  the account.
- The files, spawn-history and run-history routes stay open to every agent.
- A narrative id with no row in `narratives` resolves open. No bridge or
  agent token is bound to one.
- `narrative_search` resolves the caller's reach once, before it embeds
  the query. A gate changed during that wait applies from the next call.

## Not built yet

- Gates in the Spawn dialog. `POST /api/spawn` has to take them and apply
  them before launch, or the agent starts with the defaults.
- Recording a refusal as a request; waking a parked `listen` when a gate
  opens.
- One narrative as a gate's target; the caller's own brane as a value
  between off and on.
- Role presets as a subject.
- Filtering on the HTTP collection routes.
