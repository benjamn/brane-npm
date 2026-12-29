/** Agent gates (docs/agent-gates.md): what the operator lets an agent's
 *  narrative reach of the rest of brane. A row names a subject (one
 *  narrative, every narrative of an agent type, or everything), a gate and
 *  its value. Setting a subject's gate revokes its earlier row. Nothing is
 *  deleted, so the table is also the record of who was allowed what, and
 *  when. */

import type Database from "better-sqlite3";
import {
  ALL_SUBJECT,
  FOREIGN_GATES,
  GATE_NAMES,
  TYPE_PREFIX,
  typeSubject,
  type ForeignGate,
  type GateName,
  type GateRow,
  type GateValue,
  type ResolvedGate,
} from "../shared/gates.js";

export { ALL_SUBJECT, FOREIGN_GATES, GATE_NAMES, typeSubject };
export type { ForeignGate, GateName, GateRow, GateValue, ResolvedGate };

const NAME_RE = /^[a-zA-Z0-9_-]+$/;

export function isGateName(value: unknown): value is GateName {
  return typeof value === "string" && (GATE_NAMES as readonly string[]).includes(value);
}

export function isForeignGate(gate: GateName): gate is ForeignGate {
  return (FOREIGN_GATES as readonly string[]).includes(gate);
}

/** A gate's value, or null if `raw` is not one: `on` or `off`. */
export function gateValue(raw: unknown): GateValue | null {
  return raw === "on" || raw === "off" ? raw : null;
}

/** What applies when no row does. A narrative brane spawned keeps the
 *  reach every agent had before gates existed; an `external` one, which
 *  nobody spawned (an MCP client that dialed in), starts with none. */
export function builtinValue(agentType: string | null | undefined): GateValue {
  return agentType === "external" ? "off" : "on";
}

/** A subject's row for a gate: the live one, or the one in force `at` an
 *  earlier time, which the table still has because nothing is deleted. */
function rowFor(db: Database.Database, subject: string, gate: GateName, at?: number): GateRow | undefined {
  const cols = "SELECT subject, gate, value, set_at, set_by FROM agent_gates WHERE subject = ? AND gate = ?";
  const row = (
    at === undefined
      ? db.prepare(`${cols} AND revoked_at IS NULL ORDER BY id DESC LIMIT 1`).get(subject, gate)
      : db
          .prepare(`${cols} AND set_at <= ? AND (revoked_at IS NULL OR revoked_at > ?) ORDER BY id DESC LIMIT 1`)
          .get(subject, gate, at, at)
  ) as GateRow | undefined;
  // A value this build does not know (a row written by a later one) is not
  // a gate: fall through to the next subject instead of guessing.
  return row && gateValue(row.value) !== null ? row : undefined;
}

/** The value a narrative holds for a gate: its own row, else its agent
 *  type's, else the row for everything, else the built-in. Its own row
 *  applies as it is now; the defaults apply to a running session as they
 *  were when it started (`gates_from`), so changing one leaves running
 *  agents alone. A session that has ended holds today's: it takes them when
 *  it starts again. An `external`
 *  narrative skips the row for everything: nobody spawned it, so a default
 *  the operator set with spawned agents in mind must not open it, and only
 *  a row that names it or its type does. A narrative that does not exist
 *  resolves as an unknown type would: open. Every bridge and agent token
 *  belongs to a narrative that has a row, so no caller arrives here without
 *  one; failing closed instead is listed in docs/agent-gates.md. */
export function resolveGate(db: Database.Database, nid: string, gate: GateName): ResolvedGate {
  const own = rowFor(db, nid, gate);
  if (own) return { value: own.value, from: "narrative" };
  const row = db
    .prepare("SELECT agent_type, CASE WHEN status = 'ended' THEN NULL ELSE COALESCE(gates_from, created_at) END AS at FROM narratives WHERE id = ?")
    .get(nid) as { agent_type: string | null; at: number | null } | undefined;
  return resolveDefault(db, row?.agent_type ?? null, gate, row?.at ?? undefined);
}

/** What a narrative would hold if its session started now: its own row,
 *  else today's defaults. */
export function resolveGateAfresh(db: Database.Database, nid: string, gate: GateName): ResolvedGate {
  const own = rowFor(db, nid, gate);
  return own ? { value: own.value, from: "narrative" } : resolveDefault(db, agentTypeOf(db, nid), gate);
}

/** Take the defaults in force now for a narrative's session: as it starts
 *  again, or when the operator applies them to it. */
export function takeDefaults(db: Database.Database, nid: string, now: number = Date.now()): void {
  db.prepare("UPDATE narratives SET gates_from = ? WHERE id = ?").run(now, nid);
}

/** An `external` narrative's session is its connection: it ends with its
 *  last bridge, or the daemon, and coming back starts another, which takes
 *  today's defaults. Otherwise a client that left while a default was open
 *  would find it open after the operator closed it. A spawned agent's bridge
 *  redials within one session, so it keeps what it has. Called before the
 *  bind marks the narrative active. */
export function takeDefaultsOnReconnect(db: Database.Database, nid: string, now: number = Date.now()): void {
  db.prepare("UPDATE narratives SET gates_from = ? WHERE id = ? AND role = 'external' AND status = 'ended'").run(now, nid);
}

/** The running sessions a default subject (`*` or `type:<agent>`) covers
 *  that would change if they took today's defaults, and the gates that
 *  would. `*` covers no `external` one, as in `resolveDefault`. */
export function runningOnEarlierDefaults(db: Database.Database, subject: string): { nids: string[]; gates: GateName[] } {
  const type = subject === ALL_SUBJECT ? null : subject.slice(TYPE_PREFIX.length);
  const running = db
    .prepare(
      `SELECT id FROM narratives
        WHERE status = 'active' AND COALESCE(role, '') NOT IN ('utility', 'absorbed')
          AND ${type === null ? "COALESCE(agent_type, '') != 'external'" : "agent_type = ?"}
        ORDER BY id`,
    )
    .all(...(type === null ? [] : [type])) as Array<{ id: string }>;
  const nids: string[] = [];
  const changed = new Set<GateName>();
  for (const { id } of running) {
    const gates = GATE_NAMES.filter((g) => resolveGate(db, id, g).value !== resolveGateAfresh(db, id, g).value);
    if (gates.length > 0) nids.push(id);
    for (const g of gates) changed.add(g);
  }
  return { nids, gates: GATE_NAMES.filter((g) => changed.has(g)) };
}

/** What a narrative of this agent type holds for a gate when it has no row
 *  of its own, now or `at` an earlier time. `null`, for no type, is also
 *  what the row for everything resolves to. */
export function resolveDefault(db: Database.Database, agentType: string | null, gate: GateName, at?: number): ResolvedGate {
  if (agentType) {
    const byType = rowFor(db, typeSubject(agentType), gate, at);
    if (byType) return { value: byType.value, from: "type" };
  }
  if (agentType !== "external") {
    const forAll = rowFor(db, ALL_SUBJECT, gate, at);
    if (forAll) return { value: forAll.value, from: "everything" };
  }
  return { value: builtinValue(agentType), from: "builtin" };
}

/** Whether a gate is on for a narrative. */
export function gateOn(db: Database.Database, nid: string, gate: GateName): boolean {
  return resolveGate(db, nid, gate).value === "on";
}

/** A narrative's agent type, which `agent.spawn` leaves it free to launch
 *  even when off. */
export function agentTypeOf(db: Database.Database, nid: string): string | null {
  const row = db.prepare("SELECT agent_type FROM narratives WHERE id = ?").get(nid) as { agent_type: string | null } | undefined;
  return row?.agent_type ?? null;
}

/** Every gate of a narrative's, resolved. */
export function resolveGates(db: Database.Database, nid: string): Record<GateName, ResolvedGate> {
  const out = {} as Record<GateName, ResolvedGate>;
  for (const gate of GATE_NAMES) out[gate] = resolveGate(db, nid, gate);
  return out;
}

/** Every gate as any subject resolves it: a narrative, or the defaults for
 *  an agent type or for everything. */
export function resolveSubject(db: Database.Database, subject: string): Record<GateName, ResolvedGate> {
  if (subject !== ALL_SUBJECT && !subject.startsWith(TYPE_PREFIX)) {
    const held = resolveGates(db, subject);
    for (const gate of GATE_NAMES) {
      if (held[gate].value !== resolveGateAfresh(db, subject, gate).value) held[gate].earlier = true;
    }
    return held;
  }
  const agentType = subject === ALL_SUBJECT ? null : subject.slice(TYPE_PREFIX.length);
  const out = {} as Record<GateName, ResolvedGate>;
  for (const gate of GATE_NAMES) out[gate] = resolveDefault(db, agentType, gate);
  return out;
}

/** Set a subject's value for a gate, revoking its earlier row. Throws on
 *  a value that is not `on` or `off`. */
export function setGate(
  db: Database.Database,
  subject: string,
  gate: GateName,
  value: string,
  by: string,
  now: number = Date.now(),
): GateRow {
  const stored = gateValue(value);
  if (stored === null) throw new Error(`${JSON.stringify(value)} is not a value of ${gate}`);
  const row: GateRow = { subject, gate, value: stored, set_at: now, set_by: by };
  db.transaction(() => {
    db.prepare("UPDATE agent_gates SET revoked_at = ? WHERE subject = ? AND gate = ? AND revoked_at IS NULL").run(now, subject, gate);
    db.prepare("INSERT INTO agent_gates (subject, gate, value, set_at, set_by) VALUES (?, ?, ?, ?, ?)").run(
      subject,
      gate,
      stored,
      now,
      by,
    );
  })();
  return row;
}

/** Withdraw a subject's own row, so it falls back to the next subject's.
 *  Returns whether there was one. */
export function clearGate(db: Database.Database, subject: string, gate: GateName, now: number = Date.now()): boolean {
  return (
    db.prepare("UPDATE agent_gates SET revoked_at = ? WHERE subject = ? AND gate = ? AND revoked_at IS NULL").run(now, subject, gate)
      .changes > 0
  );
}

/** Every live row, or one subject's. */
export function liveGates(db: Database.Database, subject?: string): GateRow[] {
  const sql =
    "SELECT subject, gate, value, set_at, set_by FROM agent_gates WHERE revoked_at IS NULL" +
    (subject === undefined ? "" : " AND subject = ?") +
    " ORDER BY subject, gate";
  return (subject === undefined ? db.prepare(sql).all() : db.prepare(sql).all(subject)) as GateRow[];
}

/** A subject a gate can be set on: everything, an agent type, or a
 *  narrative that exists. Returns why it is not one, or null. */
export function subjectRefusal(db: Database.Database, subject: unknown): string | null {
  if (typeof subject !== "string" || subject.length === 0) return "subject is required";
  if (subject === ALL_SUBJECT) return null;
  if (subject.startsWith(TYPE_PREFIX)) {
    return NAME_RE.test(subject.slice(TYPE_PREFIX.length)) ? null : `${subject} does not name an agent type`;
  }
  return db.prepare("SELECT 1 FROM narratives WHERE id = ?").get(subject) ? null : `Unknown narrative: ${subject}`;
}
