/**
 * Agent gates (docs/agent-gates.md): what an agent's narrative may reach
 * of the rest of brane, decided by the operator and checked here, in the
 * daemon, for the MCP tools and for the HTTP routes an agent's token opens.
 *
 * `AGENT_ROUTES` (src/daemon/agent-scope.ts) says which routes exist for
 * agents at all, the same for every agent. A gate says how far one agent
 * reaches through them: which other narratives it may read by id
 * (`foreign.read`), find (`foreign.search`), write into
 * (`foreign.narrate`) or restart (`foreign.revive`); whether it may start
 * new ones (`narrative.create`) and with which agent tools
 * (`agent.spawn`); and whether it may read other folds' shared wiki pages
 * (`wiki.shared`). An agent's own narrative has no gate.
 *
 * Only a device sets a gate, as only a device sends a `human_signal`
 * (src/daemon/signal-source.ts): every agent runs as this account and can
 * reach `daemon.sock`, so a gate the shell could set, any agent could set
 * for itself.
 *
 * Hygiene, not containment, like the rest of an agent's standing
 * (SECURITY.md, "What an agent token does not do"): an agent that drops its
 * token and uses the socket, or opens `brane.db`, is not stopped. What this
 * stops is an agent that follows the rules, or one following injected
 * instructions through its own tools, reaching what the operator did not
 * open to it.
 */

import type Database from "better-sqlite3";
import type { RouteAnswer } from "./gated-routes.js";
import type { TokenRecord } from "./token-ring.js";
import { routeMatcher } from "./agent-scope.js";
import {
  GATE_NAMES,
  FOREIGN_GATES,
  agentTypeOf,
  clearGate,
  gateOn,
  gateValue,
  isGateName,
  liveGates,
  resolveGateAfresh,
  resolveGates,
  resolveSubject,
  runningOnEarlierDefaults,
  setGate,
  subjectRefusal,
  takeDefaults,
  type GateName,
  type GateValue,
  isForeignGate,
  type ForeignGate,
} from "../db/gates.js";
import { ALL_SUBJECT, INHERITED_PREFIX, TYPE_PREFIX } from "../shared/gates.js";

interface Placed {
  id: string;
  brane_id: string | null;
  fold_path: string | null;
  agent_type: string | null;
  role: string | null;
  archived: number | null;
}

function placed(db: Database.Database, nid: string): Placed | undefined {
  return db.prepare("SELECT id, brane_id, fold_path, agent_type, role, archived FROM narratives WHERE id = ?").get(nid) as Placed | undefined;
}

/** The narrative whose agent spawned this one, if an agent did: the owner
 *  of the token that minted this narrative's first agent token
 *  (`recordLauncher`). The first, not the latest: a revive mints a new
 *  token under whoever revived, and reviving a session must neither cut it
 *  off from the parent that spawned it nor make the reviver its kin. */
function launcherOf(db: Database.Database, nid: string): string | null {
  const row = db
    .prepare(
      `SELECT p.kind AS kind, p.owner_nid AS owner
         FROM tokens c LEFT JOIN tokens p ON p.id = c.minted_by
        WHERE c.kind = 'agent' AND c.owner_nid = ?
        ORDER BY c.created_at, c.rowid LIMIT 1`,
    )
    .get(nid) as { kind: string | null; owner: string | null } | undefined;
  return row?.kind === "agent" ? row.owner : null;
}

/** The narrative this one continues from, if it is a twin: `doSpawn` pins
 *  the predecessor in its `started` event's `re`. */
function predecessorOf(db: Database.Database, nid: string): string | null {
  const row = db
    .prepare("SELECT re FROM events WHERE narrative_id = ? AND type = 'started' ORDER BY seq LIMIT 1")
    .get(nid) as { re: string | null } | undefined;
  if (!row?.re) return null;
  try {
    const refs = JSON.parse(row.re) as unknown;
    const first = Array.isArray(refs) ? refs.find((r) => typeof r === "string") : undefined;
    return typeof first === "string" ? first.split(":")[0] : null;
  } catch {
    return null;
  }
}

/** Whether `target` is `self` or its kin: what a foreign gate reaches
 *  even when it is off. Kin are recorded relationships, and nothing an
 *  agent can bring about by speaking: a mention, or a narration into
 *  someone, changes nobody's reach.
 *
 *  Parent and child are kin for every gate. Twin and predecessor are kin
 *  for reading and finding only: anyone who may read a narrative may twin
 *  it, so if that also made it kin for writing, an agent with
 *  `foreign.narrate` off could reach any narrative it can read by twinning
 *  it and speaking through the twin. */
export function isKin(db: Database.Database, self: string, target: string, gate: ForeignGate): boolean {
  if (self === target) return true;
  if (launcherOf(db, self) === target || launcherOf(db, target) === self) return true;
  if (gate !== "foreign.read" && gate !== "foreign.search") return false;
  return predecessorOf(db, self) === target || predecessorOf(db, target) === self;
}

/** Every narrative related to `nid`: its parent, its children, its
 *  predecessor and its twins: its kin for reading and finding. */
export function lineageOf(db: Database.Database, nid: string): Set<string> {
  const out = new Set<string>();
  const parent = launcherOf(db, nid);
  if (parent) out.add(parent);
  const predecessor = predecessorOf(db, nid);
  if (predecessor) out.add(predecessor);
  const children = db
    .prepare(
      `SELECT c.owner_nid AS nid
         FROM tokens c JOIN tokens p ON p.id = c.minted_by
        WHERE c.kind = 'agent' AND p.kind = 'agent' AND p.owner_nid = ? AND c.owner_nid IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM tokens e
             WHERE e.kind = 'agent' AND e.owner_nid = c.owner_nid
               AND (e.created_at < c.created_at OR (e.created_at = c.created_at AND e.rowid < c.rowid)))`,
    )
    .all(nid) as Array<{ nid: string }>;
  for (const c of children) out.add(c.nid);
  // A twin's `started` event is its first; `re` holds `"<predecessor>:<seq>"`.
  const twins = db
    .prepare(
      `SELECT n.id AS nid FROM narratives n JOIN events e ON e.narrative_id = n.id AND e.seq = 1
        WHERE e.type = 'started' AND e.re LIKE ? ESCAPE '\\'`,
    )
    .all(`%"${nid.replace(/[\\%_]/g, "\\$&")}:%`) as Array<{ nid: string }>;
  for (const t of twins) if (predecessorOf(db, t.nid) === nid) out.add(t.nid);
  out.delete(nid);
  return out;
}

const GATE_PHRASE: Record<GateName, string> = {
  "foreign.read": "read another narrative",
  "foreign.search": "search and list other narratives",
  "foreign.narrate": "narrate into another narrative",
  "foreign.revive": "revive or prompt another narrative",
  "narrative.create": "start a new narrative",
  "agent.spawn": "launch another agent tool",
  "wiki.shared": "read other folds' shared wiki pages",
};

/** What a foreign gate still reaches when it is off. */
const OFF_REACH = "it is off for this narrative, which leaves its own narrative, its parent and its children, and to read, its twins and predecessor";

/** What every refusal ends with: nothing an agent can call opens it, so
 *  asking, in its own narrative, is the way. */
const ASK = "Only the operator opens it, from the app: narrate what you need and why, and carry on with what you can reach";

function refusal(gate: GateName, why: string): string {
  return `Gate closed: ${gate} (${GATE_PHRASE[gate]}); ${why}. ${ASK}`;
}

/** A closed gate, thrown where a refusal has to cross code
 *  that returns a value. Its message is the whole tool error. */
export class GateRefused extends Error {}

/** Why `nid` may not use `gate`, or null if it may. A foreign gate is
 *  asked about `target`, which its kin pass even when it is off; with no
 *  target it is asked about everything, and has to be on. */
export function gateRefusal(db: Database.Database, nid: string, gate: GateName, target?: string): string | null {
  if (gateOn(db, nid, gate)) return null;
  if (!isForeignGate(gate)) return refusal(gate, "it is off for this narrative");
  if (target !== undefined && isKin(db, nid, target, gate)) return null;
  return refusal(gate, target === undefined ? OFF_REACH : `${OFF_REACH}; ${target} is none of those`);
}

// ── Finding ──────────────────────────────────────────────────────────────

/** What `nid` may find of other narratives: for the listings and searches
 *  that return many. Finding needs reading as well as `foreign.search`,
 *  since a result carries the content it matched: with either off, what can
 *  be found is the caller's own narrative and its kin. */
export interface SearchReach {
  /** Both gates are on: nothing is filtered. */
  open: boolean;
  /** Which gate is off: the one a refusal should name. */
  limitedBy: ForeignGate;
  braneId: string | null;
  /** When not open, exactly the narratives that may appear in a result, the
   *  caller's own included: what a query is limited to *before* it ranks
   *  and cuts, so a busy archive cannot crowd out what the caller may see. */
  nids?: ReadonlySet<string>;
  /** Whether one narrative may appear in a result. */
  allows: (target: string) => boolean;
}

export function searchReach(db: Database.Database, nid: string): SearchReach {
  const search = gateOn(db, nid, "foreign.search");
  const read = gateOn(db, nid, "foreign.read");
  const base = { limitedBy: search ? ("foreign.read" as const) : ("foreign.search" as const), braneId: placed(db, nid)?.brane_id ?? null };
  if (search && read) return { ...base, open: true, allows: () => true };
  const nids = new Set<string>([nid, ...lineageOf(db, nid)]);
  return { ...base, open: false, nids, allows: (target) => nids.has(target) };
}

/** The branes a listing or search may cover for `nid`, given the ones it
 *  asked for, or the refusal: another brane needs the gate on.
 *  Searching is never refused outright. An agent can always search, and
 *  with the gate off what comes back is its own narrative and its kin's:
 *  the gate is over *foreign* results, not over the tool. */
export function searchBranes(reach: SearchReach, asked: string[]): { branes: string[] } | { refused: string } {
  if (reach.open) return { branes: asked };
  const foreign = asked.filter((b) => b !== reach.braneId);
  if (foreign.length > 0) {
    return { refused: refusal(reach.limitedBy, `${OFF_REACH}; brane ${foreign.join(", ")} is beyond that`) };
  }
  return { branes: asked };
}

// ── Starting and restarting sessions ─────────────────────────────────────

/** Why `nid` may not launch an agent of this type, or null: with
 *  `agent.spawn` off it may launch only its own. */
export function agentSpawnRefusal(db: Database.Database, nid: string, agentType: string): string | null {
  if (gateOn(db, nid, "agent.spawn") || agentTypeOf(db, nid) === agentType) return null;
  return refusal("agent.spawn", `it is off for this narrative, which leaves its own agent tool, and "${agentType}" is another`);
}

/** Why `nid` may not spawn this session, or null. A spawn starts a new
 *  narrative (`narrative.create`) with an agent tool (`agent.spawn`); a
 *  twin also reads the narrative it continues from, so that one has to be
 *  in reach of `foreign.read`, or twinning would be a way to read it. */
export function spawnRefusal(db: Database.Database, nid: string, spawn: { agent: string; re?: string | null }): string | null {
  return (
    gateRefusal(db, nid, "narrative.create") ??
    agentSpawnRefusal(db, nid, spawn.agent) ??
    (spawn.re ? gateRefusal(db, nid, "foreign.read", spawn.re.split(":")[0]) : null)
  );
}

/** Why `nid` may not revive `target`, or null. Restarting a narrative is an
 *  act on it (`foreign.revive`) that launches its agent tool
 *  (`agent.spawn`). A revive that continues as a new narrative, because it
 *  switches agent or the target is an absorbed import, is a twin spawn as
 *  well. One revived in place must hold no more than the reviver: a
 *  revive carries a prompt, and reviving a more trusted peer would be a way
 *  to borrow its reach. An archived one is not revived in place at all,
 *  whatever the gates. A narrative that does not exist is left to the
 *  revive's own "Unknown narrative" when the gate is on. */
export function reviveRefusal(db: Database.Database, nid: string, target: string, switchTo?: string | null): string | null {
  const refused = gateRefusal(db, nid, "foreign.revive", target);
  if (refused) return refused;
  const row = placed(db, target);
  if (!row) return null;
  const switching = !!switchTo && switchTo !== row.agent_type;
  const launching = switching ? switchTo : row.agent_type;
  if (switching || row.role === "absorbed") {
    return launching ? spawnRefusal(db, nid, { agent: launching, re: target }) : gateRefusal(db, nid, "narrative.create");
  }
  // Archiving retires a session, so that is the operator's to undo. Reading
  // it, and continuing it as a new narrative, are not affected.
  if (row.archived) {
    return `${target} is archived, and an agent does not restart an archived narrative. The operator can, from the app; you may still read it or twin it, where your gates allow`;
  }
  // In place, the target wakes with the gates it had and a prompt from
  // whoever revived it, so it must hold no more than that agent does: as it
  // is, for one still running, and with today's defaults, which a restart
  // takes.
  const more = GATE_NAMES.filter(
    (g) => holdsMore(db, nid, target, g) || (resolveGateAfresh(db, target, g).value === "on" && !gateOn(db, nid, g)),
  );
  if (more.length > 0) {
    return refusal("foreign.revive", `${target} holds more than this narrative does (${more.join(", ")}), and a revive would put its reach behind your prompt`);
  }
  return launching ? agentSpawnRefusal(db, nid, launching) : null;
}

// ── HTTP: an agent's token ───────────────────────────────────────────────

/** Routes that act on one narrative, with the path segment that names it
 *  and the gate that has to reach it. */
const NARRATIVE_ROUTES: ReadonlyArray<readonly [route: string, segment: number, gate: ForeignGate]> = [
  ["GET /api/narratives/:id", 3, "foreign.read"],
  ["GET /api/narratives/:id/events", 3, "foreign.read"],
  ["GET /api/narratives/:id/export", 3, "foreign.read"],
  ["GET /api/narratives/:id/tool_uses", 3, "foreign.read"],
  ["GET /api/narratives/:id/tool_uses/:key", 3, "foreign.read"],
  ["GET /api/payloads/:nid/*", 3, "foreign.read"],
  // The handler asks `reviveRefusal` for the rest: which agent tool, and
  // whether the revive continues as a new narrative.
  ["POST /api/revive/:nid", 3, "foreign.revive"],
];

/** Routes that read across narratives. Over HTTP these need the gate in
 *  full: their handlers answer the operator's app and do not filter. An
 *  agent holding less uses the MCP tools, which do. */
const FOREIGN_COLLECTIONS = routeMatcher([
  "GET /api/narratives",
  "GET /api/narratives/recent",
  "GET /api/branes",
  "POST /api/search",
]);

const WIKI_ROUTES = routeMatcher(["GET /api/wiki/read", "GET /api/wiki/asset", "POST /api/wiki/search"]);
// The handler asks `spawnRefusal` for the rest, once it has read the body.
const CREATE_ROUTES = routeMatcher(["POST /api/spawn"]);
const narrativeRoutes = NARRATIVE_ROUTES.map(([route, segment, gate]) => ({ match: routeMatcher([route]), segment, gate }));

const HTTP_COLLECTION_HINT =
  " (over HTTP this route is all or nothing; the narrative_search and narrative_info tools answer within a narrower gate)";

/** Why a request made with `nid`'s agent token is refused by a closed
 *  gate, or null. Asked after `agentRefusal` has said the route is open to
 *  agents at all. */
export function agentGateRouteRefusal(db: Database.Database, nid: string, method: string, path: string): string | null {
  const verb = method.toUpperCase();
  // The collections first: `/api/narratives/recent` is also shaped like
  // `/api/narratives/:id`.
  if (FOREIGN_COLLECTIONS(verb, path)) {
    const refused = gateRefusal(db, nid, "foreign.search") ?? gateRefusal(db, nid, "foreign.read");
    return refused ? refused + HTTP_COLLECTION_HINT : null;
  }
  for (const { match, segment, gate } of narrativeRoutes) {
    if (!match(verb, path)) continue;
    let target = path.split("/")[segment] ?? "";
    try {
      target = decodeURIComponent(target);
    } catch {}
    return gateRefusal(db, nid, gate, target);
  }
  // The HTTP wiki routes answer as the operator's app: every fold, local
  // pages included. An agent reads its own fold's wiki through the tools.
  if (WIKI_ROUTES(verb, path)) return gateRefusal(db, nid, "wiki.shared");
  if (CREATE_ROUTES(verb, path)) return gateRefusal(db, nid, "narrative.create");
  return null;
}

// ── Inheritance ──────────────────────────────────────────────────────────

/** Whether a gate is on for `child` and off for `parent`. */
function holdsMore(db: Database.Database, parent: string, child: string, gate: GateName): boolean {
  return gateOn(db, child, gate) && !gateOn(db, parent, gate);
}

/** Hold a narrative an agent launched to no more than that agent holds: a
 *  child whose type or default would reach further gets a row of its own,
 *  off. An agent cannot hand on more than it was given, and
 *  this is what keeps starting a session from being a way around every
 *  other gate. Returns the gates it narrowed. */
export function capChildGates(db: Database.Database, parent: string, child: string, now: number = Date.now()): GateName[] {
  if (parent === child) return [];
  const narrowed: GateName[] = [];
  for (const gate of GATE_NAMES) {
    if (!holdsMore(db, parent, child, gate)) continue;
    setGate(db, child, gate, "off", `${INHERITED_PREFIX}${parent}`, now);
    narrowed.push(gate);
  }
  return narrowed;
}

// ── What an agent sees of its own gates ─────────────────────────────────

/** A narrative's gates for `whoami`: each one's value, by name. */
export function gateSummary(db: Database.Database, nid: string): Record<GateName, GateValue> {
  const resolved = resolveGates(db, nid);
  const out = {} as Record<GateName, GateValue>;
  for (const gate of GATE_NAMES) out[gate] = resolved[gate].value;
  return out;
}

// ── The operator's routes ────────────────────────────────────────────────

export const AGENT_GATE_SET_REFUSAL =
  "An agent cannot set a gate; the operator does, from the app. Narrate what you need and why";

export const LOCAL_GATE_SET_REFUSAL =
  "This account's shell cannot set a gate over daemon.sock, since every agent can reach it too; the operator sets gates from a melded device (the app)";

/** Why this token may not set a gate, or null: only a device may. */
export function gateSetRefusal(record: Pick<TokenRecord, "kind">): string | null {
  if (record.kind === "agent") return AGENT_GATE_SET_REFUSAL;
  if (record.kind === "local") return LOCAL_GATE_SET_REFUSAL;
  return null;
}

/** What a client needs to draw the gates: their names, each on or off. */
const VOCABULARY = {
  gates: GATE_NAMES,
  /** The ones about other narratives, where off still reaches kin. */
  foreign: FOREIGN_GATES,
};

/** `GET /api/gates`: the vocabulary and the live rows; with `?subject=`,
 *  that subject's, and what each gate resolves to for it and where that
 *  came from. */
export function listGatesRoute(db: Database.Database, query: URLSearchParams): RouteAnswer {
  const subject = query.get("subject") ?? undefined;
  if (subject === undefined) return { status: 200, body: { ...VOCABULARY, rows: liveGates(db) } };
  const refused = subjectRefusal(db, subject);
  if (refused) return { status: refused.startsWith("Unknown narrative") ? 404 : 400, body: { error: refused } };
  return {
    status: 200,
    body: {
      ...VOCABULARY,
      subject,
      rows: liveGates(db, subject),
      resolved: resolveSubject(db, subject),
      ...(isDefaultSubject(subject) ? { running: runningSummary(db, subject) } : {}),
    },
  };
}

function isDefaultSubject(subject: string): boolean {
  return subject === ALL_SUBJECT || subject.startsWith(TYPE_PREFIX);
}

function runningSummary(db: Database.Database, subject: string): { count: number; gates: GateName[] } {
  const { nids, gates } = runningOnEarlierDefaults(db, subject);
  return { count: nids.length, gates };
}

/** The body of `POST /api/gates`: JSON, or, with no body, the query string
 *  (`?subject=&gate=&value=`), which the app uses because a bodiless
 *  request needs no CORS preflight (docs/request-layer.md). A body wins. */
export function gateRequest(raw: string, query: URLSearchParams): { body: Record<string, unknown> } | { error: string } {
  if (!raw) {
    return { body: { subject: query.get("subject"), gate: query.get("gate"), value: query.get("value"), apply: query.get("apply") } };
  }
  try {
    const body = JSON.parse(raw) as unknown;
    if (!body || typeof body !== "object") return { error: "Invalid JSON body" };
    return { body: body as Record<string, unknown> };
  } catch {
    return { error: "Invalid JSON body" };
  }
}

/** `POST /api/gates`: set `subject`'s value for `gate`, or with value
 *  `default` withdraw its own row so the next subject's applies. A default
 *  reaches sessions started from then on; `apply: "running"`, with a default
 *  subject and no gate, gives the running ones it covers today's defaults
 *  too. Only a device may. */
export function setGateRoute(
  db: Database.Database,
  record: Pick<TokenRecord, "kind" | "id" | "label">,
  raw: string,
  query: URLSearchParams,
  now: number = Date.now(),
): RouteAnswer {
  const standing = gateSetRefusal(record);
  if (standing) return { status: 403, body: { error: standing } };
  const parsed = gateRequest(raw, query);
  if ("error" in parsed) return { status: 400, body: parsed };
  const { subject, gate, value } = parsed.body;
  const badSubject = subjectRefusal(db, subject);
  if (badSubject) return { status: badSubject.startsWith("Unknown narrative") ? 404 : 400, body: { error: badSubject } };
  if (parsed.body.apply != null) {
    if (parsed.body.apply !== "running" || gate != null || value != null || !isDefaultSubject(subject as string)) {
      return { status: 400, body: { error: 'apply takes "running", with a default subject (* or type:<agent>) and no gate or value' } };
    }
    const { nids } = runningOnEarlierDefaults(db, subject as string);
    db.transaction(() => { for (const nid of nids) takeDefaults(db, nid, now); })();
    console.log(`[gates] ${record.label} applied the defaults for ${subject as string} to ${nids.join(", ") || "no running session"}`);
    return listGatesRoute(db, new URLSearchParams({ subject: subject as string }));
  }
  if (!isGateName(gate)) return { status: 400, body: { error: `gate must be one of: ${GATE_NAMES.join(", ")}` } };
  const who = subject as string;
  if (value === "default") {
    clearGate(db, who, gate, now);
  } else {
    const stored = gateValue(value);
    if (stored === null) return { status: 400, body: { error: `${gate} takes: on, off, or default` } };
    setGate(db, who, gate, stored, record.id, now);
  }
  console.log(`[gates] ${record.label} set ${gate} for ${who} to ${String(value)}`);
  return listGatesRoute(db, new URLSearchParams({ subject: who }));
}
