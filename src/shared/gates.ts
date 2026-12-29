/**
 * Agent gates (docs/agent-gates.md) as the daemon and the app both know
 * them: the names, the shape of `/api/gates`' answer, and what the
 * Gates dialog says about each one.
 *
 * The daemon's half is `src/db/gates.ts` (rows and resolution), which takes
 * its names from here. The dialog's words live here rather than in the
 * component so the node suite can check them: which switch says it has no
 * effect, and where a value is said to come from.
 */

/** Gates over other narratives: reading one by its id, finding ones it
 *  was not told about, writing into one, and restarting one. Everything
 *  about an agent's own narrative is always open and has no gate, which is
 *  why these say `foreign`. Each is on or off. Off still reaches the
 *  narrative's own kin (src/daemon/agent-gates.ts), or switching one off
 *  would break /ramify and /twin. */
export const FOREIGN_GATES = ["foreign.read", "foreign.search", "foreign.narrate", "foreign.revive"] as const;
/** Every gate, each on or off: those, and three that reach no narrative.
 *  `agent.spawn` is about which agent tools a narrative may launch: on, any;
 *  off, only its own agent type. */
export const GATE_NAMES = [...FOREIGN_GATES, "narrative.create", "agent.spawn", "wiki.shared"] as const;
export type ForeignGate = (typeof FOREIGN_GATES)[number];
export type GateName = (typeof GATE_NAMES)[number];
export type GateValue = "on" | "off";

/** The subject every narrative falls under when nothing narrower is set. */
export const ALL_SUBJECT = "*";
export const TYPE_PREFIX = "type:";

export function typeSubject(agentType: string): string {
  return `${TYPE_PREFIX}${agentType}`;
}

/** What `set_by` says of a row a parent's own limits put on a child it
 *  launched (`capChildGates`), before the parent's id. */
export const INHERITED_PREFIX = "inherited:";

export interface GateRow {
  subject: string;
  gate: GateName;
  value: GateValue;
  set_at: number;
  set_by: string;
}

/** Where a value for a gate came from, most specific first. */
export type GateOrigin = "narrative" | "type" | "everything" | "builtin";

export interface ResolvedGate {
  value: GateValue;
  from: GateOrigin;
  /** From the defaults as they were when the session started, which are
   *  different now. */
  earlier?: true;
}

/** What `/api/gates?subject=` answers, to a read and to a change alike. */
export interface SubjectGates {
  /** The gates this daemon has, in the order to list them. */
  gates: string[];
  subject: string;
  /** The subject's own live rows. */
  rows: GateRow[];
  resolved: Partial<Record<string, ResolvedGate>>;
  /** For a default: the running sessions it covers that started under other
   *  defaults and keep them, and the gates that differ. Absent for a
   *  narrative, and from a daemon whose defaults apply to running agents. */
  running?: { count: number; gates: string[] };
}

// ── The dialog ───────────────────────────────────────────────────────────

const TEXT: Record<GateName, { label: string; detail: string }> = {
  "foreign.read": { label: "Read other narratives", detail: "Messages, tool use and attachments" },
  "foreign.search": { label: "Search narratives", detail: "Find ones it wasn't told about" },
  "foreign.narrate": { label: "Message other agents", detail: "Write into another narrative" },
  "foreign.revive": { label: "Revive other narratives", detail: "Restart another narrative's session" },
  "narrative.create": { label: "Start new narratives", detail: "Spawn or twin a session" },
  "agent.spawn": { label: "Launch other agent tools", detail: "Off still allows its own kind" },
  "wiki.shared": { label: "Read other folds' wikis", detail: "Their shared pages" },
};

export interface GateRowView {
  gate: string;
  label: string;
  detail: string;
  on: boolean;
  /** Where the value comes from, in the dialog's words. */
  origin: string;
  /** The subject has a row of its own, which Reset withdraws. */
  own: boolean;
  /** On, but doing nothing, and why. */
  noEffect?: string;
}

function isDefaults(subject: string): boolean {
  return subject === ALL_SUBJECT || subject.startsWith(TYPE_PREFIX);
}

function originText(subject: string, from: GateOrigin, own: GateRow | undefined, agentType: string | null | undefined): string {
  if (own?.set_by.startsWith(INHERITED_PREFIX)) return `Limited by its parent ${own.set_by.slice(INHERITED_PREFIX.length)}`;
  if (own) return "Set here";
  if (from === "type") return `Default for ${agentType ?? "its agent type"}`;
  if (from === "everything") return "Default for all agents";
  return "Built-in default";
}

/** The dialog's rows. A gate this build has no words for (from a newer
 *  daemon) is listed by its name rather than left out: it is in force. */
export function gateRowViews(answer: SubjectGates, agentType?: string | null): GateRowView[] {
  const readOff = answer.resolved["foreign.read"]?.value === "off";
  const out: GateRowView[] = [];
  for (const gate of answer.gates) {
    const resolved = answer.resolved[gate];
    if (!resolved) continue;
    const own = answer.rows.find((r) => r.gate === gate);
    const text = Object.hasOwn(TEXT, gate) ? TEXT[gate as GateName] : { label: gate, detail: "" };
    const on = resolved.value === "on";
    out.push({
      gate,
      ...text,
      on,
      origin: originText(answer.subject, resolved.from, own, agentType) + (resolved.earlier ? " when it started" : ""),
      own: own !== undefined,
      // `searchReach`: a result carries what it matched, so finding needs
      // reading too.
      ...(gate === "foreign.search" && on && readOff ? { noEffect: "No effect while reading is off" } : {}),
    });
  }
  return out;
}

/** What is worth knowing about the switches as they stand: for a narrative,
 *  nothing while every one is on. */
export function gateNotes(answer: SubjectGates): string[] {
  const off = (g: string) => answer.resolved[g]?.value === "off";
  const notes: string[] = [];
  if (answer.subject === ALL_SUBJECT) {
    notes.push("For every agent without a setting of its own or its type's. External agents don't follow it.");
  } else if (answer.subject === typeSubject("external")) {
    notes.push("Agents that connected on their own, without being spawned. They don't follow All.");
  }
  if (isDefaults(answer.subject) && answer.running) notes.push("A change here applies to sessions started or revived after it.");
  if (FOREIGN_GATES.some(off)) {
    notes.push("Parent and child narratives always stay in reach. For reading and searching, so do twins.");
  }
  if (answer.gates.some(off)) {
    notes.push("An agent can't revive a narrative that has more gates open than it has.");
    if (!isDefaults(answer.subject)) notes.push("Sessions it has already started keep their own gates.");
  }
  return notes;
}

/** The offer to give running sessions the defaults as they stand, or null
 *  when none would change. It names the gates that would: applying brings a
 *  session up to every current default, not just the last one touched. */
export function applyOffer(answer: SubjectGates): { text: string; action: string } | null {
  const { count, gates } = answer.running ?? { count: 0, gates: [] };
  if (count === 0) return null;
  const labels = gates.map((g) => (Object.hasOwn(TEXT, g) ? TEXT[g as GateName].label : g));
  const sessions = count === 1 ? "1 running session" : `${count} running sessions`;
  return {
    text: `${sessions} started with other defaults and ${count === 1 ? "keeps" : "keep"} them. Would change: ${labels.join(", ")}.`,
    action: `Also apply to ${sessions}`,
  };
}

/** The Default gates picker: All, the agent types in the order given,
 *  then `external`, the one nobody spawns. */
export function defaultSubjects(agentTypes: readonly string[]): Array<{ subject: string; label: string }> {
  const types = [...new Set(agentTypes)].filter((t) => t !== "external");
  return [
    { subject: ALL_SUBJECT, label: "All" },
    ...[...types, "external"].map((t) => ({ subject: typeSubject(t), label: t })),
  ];
}
