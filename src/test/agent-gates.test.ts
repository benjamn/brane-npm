/**
 * Agent gates (src/db/gates.ts, src/daemon/agent-gates.ts,
 * docs/agent-gates.md): how far the operator lets an agent's narrative
 * reach into the rest of brane, and who may say so.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { WebSocket } from "ws";
import {
  ALL_SUBJECT,
  GATE_NAMES,
  clearGate,
  gateValue,
  liveGates,
  resolveGate,
  resolveSubject,
  setGate,
  takeDefaults,
  takeDefaultsOnReconnect,
  typeSubject,
} from "../db/gates.js";
import {
  AGENT_GATE_SET_REFUSAL,
  LOCAL_GATE_SET_REFUSAL,
  agentGateRouteRefusal,
  agentSpawnRefusal,
  capChildGates,
  gateRefusal,
  gateSummary,
  isKin,
  lineageOf,
  listGatesRoute,
  reviveRefusal,
  searchBranes,
  searchReach,
  setGateRoute,
  spawnRefusal,
} from "../daemon/agent-gates.js";
import { AGENT_ROUTES } from "../daemon/agent-scope.js";
import { appendEvent } from "../db/events.js";
import { liveAgentTokenId, mintAgentToken, recordLauncher } from "../db/tokens.js";
import { initMemorySchema, searchHybrid, upsertChunks } from "../memory/storage.js";
import {
  cursorReadRefusal,
  handleListBranes,
  handleListPeers,
  handleMcpNarrate,
  narrativeInfoFor,
  startMcpListen,
  whoamiResult,
} from "../daemon/server.js";
import { SCHEMA_SQL, applyMigrations } from "../db/schema.js";
import { createTestDb } from "./helpers.js";

const serverSource = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "daemon", "server.ts");

const SELF = "claude-self0001";
const DEVICE = { kind: "device", id: "tok-device", label: "phone" } as const;

function addNarrative(
  db: Database.Database,
  id: string,
  opts: { brane?: string; fold?: string | null; type?: string; role?: string; status?: string; re?: string; gatesFrom?: number } = {},
): string {
  db.prepare(
    "INSERT INTO narratives (id, brane_id, fold_path, agent_type, role, created_at, status, gates_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    id,
    opts.brane ?? "brane-test",
    opts.fold === undefined ? "~/work" : opts.fold,
    opts.type ?? "claude",
    opts.role ?? (opts.re ? "twin" : "worker"),
    Date.now(),
    opts.status ?? "active",
    // Most tests set a default after adding the narrative it is for.
    opts.gatesFrom ?? Number.MAX_SAFE_INTEGER,
  );
  appendEvent(db, id, "started", { content: "Spawned", ...(opts.re ? { re: [opts.re] } : {}) });
  return id;
}

/** A brane with the caller and one narrative at each distance from it. */
function world() {
  const db = createTestDb();
  addNarrative(db, SELF);
  const sameFold = addNarrative(db, "claude-fold0001");
  const sameBrane = addNarrative(db, "claude-bran0001", { fold: "~/elsewhere" });
  const otherBrane = addNarrative(db, "chatgpt-othr0001", { brane: "brane-other", fold: null, type: "chatgpt" });
  return { db, sameFold, sameBrane, otherBrane };
}

/** `child`, spawned by `parent`'s agent, as `POST /api/spawn` records it. */
function spawnedBy(db: Database.Database, parent: string, child: string, opts: Parameters<typeof addNarrative>[2] = {}): string {
  if (!liveAgentTokenId(db, parent)) mintAgentToken(db, parent);
  addNarrative(db, child, opts);
  mintAgentToken(db, child);
  recordLauncher(db, child, liveAgentTokenId(db, parent)!);
  return child;
}

/** Make an existing narrative `parent`'s child, as a spawn by it would. */
function adopt(db: Database.Database, parent: string, child: string): void {
  if (!liveAgentTokenId(db, parent)) mintAgentToken(db, parent);
  mintAgentToken(db, child);
  recordLauncher(db, child, liveAgentTokenId(db, parent)!);
}

describe("a gate's value", () => {
  it("is on or off, and nothing else", () => {
    assert.equal(gateValue("on"), "on");
    assert.equal(gateValue("off"), "off");
    for (const not of ["fold", "all", "self", "", 3, undefined]) assert.equal(gateValue(not), null, String(not));
  });
});

describe("resolving a gate", () => {
  it("leaves a spawned agent the reach it always had, and gives an external none", () => {
    const db = createTestDb();
    addNarrative(db, SELF);
    addNarrative(db, "external-abc00001", { type: "external" });
    const open: Record<string, string> = {
      "foreign.read": "on",
      "foreign.search": "on",
      "foreign.narrate": "on",
      "foreign.revive": "on",
      "narrative.create": "on",
      "wiki.shared": "on",
      "agent.spawn": "on",
    };
    const closed: Record<string, string> = {
      "foreign.read": "off",
      "foreign.search": "off",
      "foreign.narrate": "off",
      "foreign.revive": "off",
      "narrative.create": "off",
      "wiki.shared": "off",
      "agent.spawn": "off",
    };
    assert.deepEqual(Object.keys(open).sort(), [...GATE_NAMES].sort());
    for (const gate of GATE_NAMES) {
      assert.deepEqual(resolveGate(db, SELF, gate), { value: open[gate], from: "builtin" }, gate);
      assert.deepEqual(resolveGate(db, "external-abc00001", gate), { value: closed[gate], from: "builtin" }, gate);
    }
  });

  it("takes the most specific row: narrative, then agent type, then everything", () => {
    const db = createTestDb();
    addNarrative(db, SELF);
    setGate(db, ALL_SUBJECT, "foreign.read", "off", "tok");
    assert.deepEqual(resolveGate(db, SELF, "foreign.read"), { value: "off", from: "everything" });
    setGate(db, typeSubject("claude"), "foreign.read", "on", "tok");
    assert.deepEqual(resolveGate(db, SELF, "foreign.read"), { value: "on", from: "type" });
    setGate(db, SELF, "foreign.read", "off", "tok");
    assert.deepEqual(resolveGate(db, SELF, "foreign.read"), { value: "off", from: "narrative" });
    // Another agent type is untouched by claude's row.
    addNarrative(db, "codex-abc00001", { type: "codex" });
    assert.deepEqual(resolveGate(db, "codex-abc00001", "foreign.read"), { value: "off", from: "everything" });
  });

  it("never opens an external through the row for everything, only through its type or itself", () => {
    const db = createTestDb();
    const external = addNarrative(db, "external-abc00001", { type: "external" });
    addNarrative(db, SELF);
    for (const gate of GATE_NAMES) setGate(db, ALL_SUBJECT, gate, resolveGate(db, SELF, gate).value, "tok");
    for (const gate of GATE_NAMES) assert.equal(resolveGate(db, external, gate).from, "builtin", gate);
    setGate(db, typeSubject("external"), "foreign.search", "on", "tok");
    assert.deepEqual(resolveGate(db, external, "foreign.search"), { value: "on", from: "type" });
    setGate(db, external, "foreign.read", "on", "tok");
    assert.deepEqual(resolveGate(db, external, "foreign.read"), { value: "on", from: "narrative" });
  });

  it("revokes instead of deleting, and falls back when a row is cleared", () => {
    const db = createTestDb();
    addNarrative(db, SELF);
    setGate(db, SELF, "foreign.read", "off", "tok", 1);
    setGate(db, SELF, "foreign.read", "on", "tok", 2);
    assert.equal(clearGate(db, SELF, "foreign.read", 3), true);
    assert.equal(clearGate(db, SELF, "foreign.read", 4), false);
    assert.equal(resolveGate(db, SELF, "foreign.read").from, "builtin");
    const rows = db.prepare("SELECT value, revoked_at FROM agent_gates ORDER BY id").all();
    assert.deepEqual(rows, [
      { value: "off", revoked_at: 2 },
      { value: "on", revoked_at: 3 },
    ]);
    assert.deepEqual(liveGates(db), []);
  });

  it("ignores a row whose value this build does not know, and refuses to write one", () => {
    const db = createTestDb();
    addNarrative(db, SELF);
    db.prepare("INSERT INTO agent_gates (subject, gate, value, set_at, set_by) VALUES (?, 'foreign.read', 'fold', 1, 'tok')").run(SELF);
    assert.deepEqual(resolveGate(db, SELF, "foreign.read"), { value: "on", from: "builtin" });
    assert.throws(() => setGate(db, SELF, "foreign.read", "fold", "tok"), /not a value of foreign\.read/);
  });
});

const FOREIGN = ["foreign.read", "foreign.search", "foreign.narrate", "foreign.revive"] as const;

describe("kin: what a foreign gate reaches when it is off", () => {
  it("is nobody but the narrative itself, for one with no relatives", () => {
    const { db, sameFold, sameBrane, otherBrane } = world();
    for (const gate of FOREIGN) {
      assert.equal(isKin(db, SELF, SELF, gate), true);
      for (const other of [sameFold, sameBrane, otherBrane, "claude-nosuch01"]) assert.equal(isKin(db, SELF, other, gate), false, `${gate} ${other}`);
    }
  });

  it("counts parent and child, both ways, for every gate, across folds and branes", () => {
    const { db } = world();
    const child = spawnedBy(db, SELF, "claude-chld0001", { fold: "~/far", brane: "brane-other" });
    for (const gate of FOREIGN) {
      assert.equal(isKin(db, SELF, child, gate), true, gate);
      assert.equal(isKin(db, child, SELF, gate), true, gate);
    }
    assert.deepEqual([...lineageOf(db, SELF)], [child]);
    assert.deepEqual([...lineageOf(db, child)], [SELF]);
  });

  it("keeps the parent that spawned a session after someone else revives it", () => {
    const { db, sameBrane } = world();
    const child = spawnedBy(db, SELF, "claude-chld0001", { fold: "~/far" });
    // A revive by another agent: a new token, launched by that agent's.
    mintAgentToken(db, sameBrane);
    mintAgentToken(db, child, Date.now() + 1000);
    recordLauncher(db, child, liveAgentTokenId(db, sameBrane)!);
    assert.equal(isKin(db, SELF, child, "foreign.read"), true);
    assert.equal(isKin(db, sameBrane, child, "foreign.read"), false, "reviving is not adopting");
    assert.deepEqual([...lineageOf(db, SELF)], [child]);
    assert.deepEqual([...lineageOf(db, sameBrane)], []);
  });

  it("does not make a device's spawn anyone's child", () => {
    const { db } = world();
    db.prepare("INSERT INTO tokens (id, hash, kind, label, created_at) VALUES ('tok-device', 'h', 'device', 'phone', 1)").run();
    addNarrative(db, "claude-solo0001", { fold: "~/far" });
    mintAgentToken(db, "claude-solo0001");
    recordLauncher(db, "claude-solo0001", "tok-device");
    assert.equal(isKin(db, SELF, "claude-solo0001", "foreign.read"), false);
  });

  it("counts a twin and its predecessor for reading and finding only", () => {
    const { db, otherBrane } = world();
    const twin = addNarrative(db, "claude-twin0001", { fold: "~/far", re: `${otherBrane}:1` });
    for (const gate of ["foreign.read", "foreign.search"] as const) {
      assert.equal(isKin(db, twin, otherBrane, gate), true, gate);
      assert.equal(isKin(db, otherBrane, twin, gate), true, gate);
    }
    for (const gate of ["foreign.narrate", "foreign.revive"] as const) {
      assert.equal(isKin(db, twin, otherBrane, gate), false, gate);
      assert.equal(isKin(db, otherBrane, twin, gate), false, gate);
    }
    assert.deepEqual([...lineageOf(db, otherBrane)], [twin]);
    assert.deepEqual([...lineageOf(db, twin)], [otherBrane]);
  });

  it("gives nobody reach by being mentioned or written to", () => {
    const { db, otherBrane } = world();
    db.prepare("INSERT INTO mentions (mentioned_nid, src_narrative, src_seq, author, time) VALUES (?, ?, 1, ?, 1)").run(SELF, otherBrane, otherBrane);
    appendEvent(db, SELF, "agent_signal", { content: "status?", source: otherBrane });
    for (const gate of FOREIGN) {
      assert.equal(isKin(db, SELF, otherBrane, gate), false, gate);
      assert.equal(isKin(db, otherBrane, SELF, gate), false, gate);
    }
  });
});

describe("a twin and its predecessor", () => {
  it("lets the twin read and follow its predecessor with every gate off", () => {
    const { db, sameBrane, otherBrane } = world();
    const twin = addNarrative(db, "codex-twin0001", { type: "codex", fold: "~/far", re: `${otherBrane}:1` });
    for (const gate of FOREIGN) setGate(db, twin, gate, "off", "tok");
    assert.equal(gateRefusal(db, twin, "foreign.read", otherBrane), null);
    assert.equal(cursorReadRefusal(db, twin, [{ self: 0, [otherBrane]: 1 }]), null, "it follows both logs");
    assert.equal(searchReach(db, twin).allows(otherBrane), true);
    assert.match(gateRefusal(db, twin, "foreign.narrate", otherBrane) ?? "", /foreign\.narrate/);
    assert.match(gateRefusal(db, twin, "foreign.revive", otherBrane) ?? "", /foreign\.revive/);
    assert.match(gateRefusal(db, twin, "foreign.read", sameBrane) ?? "", /foreign\.read/);
  });

  it("does not make what you can read writable by twinning it", () => {
    const { db, otherBrane } = world();
    setGate(db, SELF, "foreign.narrate", "off", "tok");
    setGate(db, SELF, "foreign.revive", "off", "tok");
    assert.equal(spawnRefusal(db, SELF, { agent: "claude", re: otherBrane }), null);
    const twin = spawnedBy(db, SELF, "claude-twin0001", { brane: "brane-other", fold: null, re: `${otherBrane}:1` });
    capChildGates(db, SELF, twin);
    assert.equal(gateRefusal(db, SELF, "foreign.narrate", twin), null, "its own child");
    assert.match(gateRefusal(db, twin, "foreign.narrate", otherBrane) ?? "", /foreign\.narrate/);
    assert.match(reviveRefusal(db, twin, otherBrane) ?? "", /foreign\.revive/);
  });

  it("needs the agent that makes the twin to be able to read the source", () => {
    const { db, otherBrane } = world();
    const child = spawnedBy(db, SELF, "claude-chld0001");
    setGate(db, SELF, "foreign.read", "off", "tok");
    assert.equal(spawnRefusal(db, SELF, { agent: "claude", re: `${child}:3` }), null);
    assert.match(spawnRefusal(db, SELF, { agent: "claude", re: otherBrane }) ?? "", new RegExp(`foreign\\.read.*${otherBrane}`));
  });
});

describe("gateRefusal", () => {
  it("never refuses an agent its own narrative or its parent and children", () => {
    const { db } = world();
    const child = spawnedBy(db, SELF, "claude-chld0001", { fold: "~/far", brane: "brane-other" });
    for (const gate of FOREIGN) {
      setGate(db, SELF, gate, "off", "tok");
      setGate(db, child, gate, "off", "tok");
      assert.equal(gateRefusal(db, SELF, gate, SELF), null);
      assert.equal(gateRefusal(db, SELF, gate, child), null);
      assert.equal(gateRefusal(db, child, gate, SELF), null);
    }
  });

  it("reaches everything when on and only kin when off", () => {
    const { db, sameFold, sameBrane, otherBrane } = world();
    for (const gate of FOREIGN) {
      for (const t of [sameFold, sameBrane, otherBrane]) assert.equal(gateRefusal(db, SELF, gate, t), null, `${gate} on`);
      setGate(db, SELF, gate, "off", "tok");
      for (const t of [sameFold, sameBrane, otherBrane]) assert.match(gateRefusal(db, SELF, gate, t) ?? "", /^Gate closed/, `${gate} off`);
    }
  });

  it("says which gate is off, what it still reaches, and that the operator opens it", () => {
    const { db, sameBrane } = world();
    setGate(db, SELF, "foreign.read", "off", "tok");
    const refused = gateRefusal(db, SELF, "foreign.read", sameBrane)!;
    assert.match(refused, /^Gate closed: foreign\.read/);
    assert.match(refused, /it is off for this narrative, which leaves its own narrative, its parent and its children/);
    assert.match(refused, new RegExp(`${sameBrane} is none of those`));
    assert.match(refused, /Only the operator opens it/);
  });

  it("treats the gates that reach no narrative as plain switches", () => {
    const { db } = world();
    assert.equal(gateRefusal(db, SELF, "wiki.shared"), null);
    setGate(db, SELF, "wiki.shared", "off", "tok");
    assert.match(gateRefusal(db, SELF, "wiki.shared")!, /wiki\.shared .*it is off for this narrative\./);
  });
});

describe("starting and restarting sessions", () => {
  it("needs narrative.create and the agent tool to spawn", () => {
    const { db } = world();
    assert.equal(spawnRefusal(db, SELF, { agent: "codex" }), null);
    setGate(db, SELF, "agent.spawn", "off", "tok");
    assert.equal(spawnRefusal(db, SELF, { agent: "claude" }), null, "its own agent tool, with the gate off");
    assert.match(spawnRefusal(db, SELF, { agent: "codex" }) ?? "", /agent\.spawn.*its own agent tool, and "codex" is another/);
    assert.equal(agentSpawnRefusal(db, "codex-nosuch01", "codex"), null, "no row resolves open");
    setGate(db, SELF, "agent.spawn", "on", "tok");
    setGate(db, SELF, "narrative.create", "off", "tok");
    assert.match(spawnRefusal(db, SELF, { agent: "claude" }) ?? "", /narrative\.create/);
  });

  it("revives in place with foreign.revive and the target's agent tool, and no new narrative", () => {
    const { db, sameFold } = world();
    const child = spawnedBy(db, SELF, "claude-chld0001");
    for (const nid of [SELF, child, sameFold]) setGate(db, nid, "narrative.create", "off", "tok");
    assert.equal(reviveRefusal(db, SELF, sameFold), null);
    for (const nid of [SELF, child, sameFold]) setGate(db, nid, "foreign.revive", "off", "tok");
    assert.equal(reviveRefusal(db, SELF, child), null, "its own child, with the gate off");
    assert.match(reviveRefusal(db, SELF, sameFold) ?? "", /foreign\.revive.*is none of those/);
    const codex = spawnedBy(db, SELF, "codex-chld0001", { type: "codex" });
    // Holding no more than the reviver, so only the agent tool is in question.
    for (const gate of ["narrative.create", "foreign.revive", "agent.spawn"] as const) {
      for (const nid of [SELF, child, codex]) setGate(db, nid, gate, "off", "tok");
    }
    assert.equal(reviveRefusal(db, SELF, child), null, "its own agent tool");
    assert.match(reviveRefusal(db, SELF, codex) ?? "", /agent\.spawn.*"codex" is another/);
  });

  it("treats a revive that switches agent as a twin spawn too", () => {
    const { db, sameFold } = world();
    assert.equal(reviveRefusal(db, SELF, sameFold, "codex"), null);
    assert.equal(reviveRefusal(db, SELF, sameFold, "claude"), null, "naming the same agent switches nothing");
    setGate(db, SELF, "narrative.create", "off", "tok");
    assert.match(reviveRefusal(db, SELF, sameFold, "codex") ?? "", /narrative\.create/);
    setGate(db, SELF, "narrative.create", "on", "tok");
    setGate(db, SELF, "agent.spawn", "off", "tok");
    assert.match(reviveRefusal(db, SELF, sameFold, "codex") ?? "", /agent\.spawn.*"codex"/);
    setGate(db, SELF, "agent.spawn", "on", "tok");
    setGate(db, SELF, "foreign.read", "off", "tok");
    assert.match(reviveRefusal(db, SELF, sameFold, "codex") ?? "", /foreign\.read/, "the successor reads the source");
  });

  it("will not revive a peer that holds more than the reviver, wherever it stands", () => {
    const { db, sameBrane } = world();
    assert.equal(reviveRefusal(db, SELF, sameBrane), null, "the same gates, another fold");
    setGate(db, SELF, "foreign.search", "off", "tok");
    const refused = reviveRefusal(db, SELF, sameBrane) ?? "";
    assert.match(refused, /foreign\.revive/);
    assert.match(refused, new RegExp(`${sameBrane} holds more than this narrative does \\(foreign\\.search\\)`));
    setGate(db, sameBrane, "foreign.search", "off", "tok");
    assert.equal(reviveRefusal(db, SELF, sameBrane), null);
  });

  it("will not revive an archived narrative in place, even its own child, but may continue it as a new one", () => {
    const { db, sameFold, sameBrane } = world();
    const archive = (nid: string, on: 0 | 1) => db.prepare("UPDATE narratives SET archived = ? WHERE id = ?").run(on, nid);
    adopt(db, SELF, sameFold);
    for (const nid of [sameFold, sameBrane]) {
      archive(nid, 1);
      assert.match(reviveRefusal(db, SELF, nid) ?? "", /is archived/, nid);
      assert.equal(reviveRefusal(db, SELF, nid, "codex"), null, "an agent switch starts a new narrative");
      archive(nid, 0);
      assert.equal(reviveRefusal(db, SELF, nid), null, nid);
    }
    const absorbed = addNarrative(db, "claude-absb0001", { role: "absorbed", status: "ended" });
    archive(absorbed, 1);
    assert.equal(reviveRefusal(db, SELF, absorbed), null, "an import continues as a new narrative");
  });

  it("leaves an unknown narrative to the revive's own answer", () => {
    const { db } = world();
    assert.equal(reviveRefusal(db, SELF, "claude-nosuch01"), null);
    setGate(db, SELF, "foreign.revive", "off", "tok");
    assert.match(reviveRefusal(db, SELF, "claude-nosuch01") ?? "", /foreign\.revive/);
  });
});

describe("finding narratives", () => {
  it("needs both search and read, and names the one that is off", () => {
    const { db } = world();
    assert.equal(searchReach(db, SELF).open, true);
    setGate(db, SELF, "foreign.read", "off", "tok");
    let reach = searchReach(db, SELF);
    assert.deepEqual([reach.open, reach.limitedBy, !!reach.nids], [false, "foreign.read", true]);
    setGate(db, SELF, "foreign.read", "on", "tok");
    setGate(db, SELF, "foreign.search", "off", "tok");
    reach = searchReach(db, SELF);
    assert.deepEqual([reach.open, reach.limitedBy, !!reach.nids], [false, "foreign.search", true]);
  });

  it("names exactly the narratives a closed reach may find: itself and its kin", () => {
    const { db, sameFold } = world();
    const child = spawnedBy(db, SELF, "claude-chld0001", { fold: "~/far", brane: "brane-other" });
    const twin = addNarrative(db, "codex-twin0001", { type: "codex", re: `${SELF}:1` });
    setGate(db, SELF, "foreign.search", "off", "tok");
    const reach = searchReach(db, SELF);
    assert.deepEqual([...reach.nids!].sort(), [child, twin, SELF].sort());
    assert.equal(reach.allows(sameFold), false);
  });

  it("reads by id without being able to search: a link can be followed, not found", () => {
    const { db, sameFold, otherBrane } = world();
    setGate(db, SELF, "foreign.search", "off", "tok");
    assert.equal(gateRefusal(db, SELF, "foreign.read", otherBrane), null);
    const reach = searchReach(db, SELF);
    assert.equal(reach.allows(otherBrane), false);
    assert.equal(reach.allows(sameFold), false);
  });

  it("always lets an agent search and browse its own narrative, whatever it holds", () => {
    const { db } = world();
    setGate(db, SELF, "foreign.search", "off", "tok");
    setGate(db, SELF, "foreign.read", "off", "tok");
    const reach = searchReach(db, SELF);
    // The tool is not refused; its own brane is searched and cut to itself.
    assert.deepEqual(searchBranes(reach, ["brane-test"]), { branes: ["brane-test"] });
    assert.deepEqual([...reach.nids!], [SELF]);
    const browse = narrativeInfoFor(db, SELF, {}, new Set()) as { narratives: Array<{ id: string }> };
    assert.deepEqual(browse.narratives.map((n) => n.id), [SELF]);
    // Another brane is still out of reach, and says so.
    const wide = searchBranes(reach, ["brane-test", "brane-other"]);
    assert.ok("refused" in wide && /foreign\.search.*brane brane-other is beyond that/.test(wide.refused));
  });

  it("searches any brane when open", () => {
    const { db } = world();
    assert.deepEqual(searchBranes(searchReach(db, SELF), ["brane-other"]), { branes: ["brane-other"] });
  });

  it("filters narrative_info's browse and counts the limit afterwards", () => {
    const { db, sameFold } = world();
    const a = spawnedBy(db, SELF, "claude-chld0001");
    const b = spawnedBy(db, SELF, "claude-chld0002");
    setGate(db, SELF, "foreign.search", "off", "tok");
    const ids = (limit?: number) =>
      (narrativeInfoFor(db, SELF, limit === undefined ? {} : { limit }, new Set()) as { narratives: Array<{ id: string }> }).narratives.map((n) => n.id);
    assert.deepEqual(ids().sort(), [a, b, SELF].sort());
    assert.ok(!ids().includes(sameFold));
    assert.equal(ids(2).length, 2);
  });

  it("refuses narrative_info on a narrative out of reach, by name", () => {
    const { db, sameBrane } = world();
    const child = spawnedBy(db, SELF, "claude-chld0001");
    setGate(db, SELF, "foreign.read", "off", "tok");
    assert.doesNotThrow(() => narrativeInfoFor(db, SELF, { nid: [SELF, child] }, new Set()));
    assert.throws(() => narrativeInfoFor(db, SELF, { nid: [child, sameBrane] }, new Set()), new RegExp(`Gate closed: foreign\\.read.*${sameBrane}`));
  });

  it("lists only the peers and branes in reach", () => {
    const { db, sameFold, sameBrane, otherBrane } = world();
    const child = spawnedBy(db, SELF, "claude-chld0001");
    const peers = () => {
      const r = handleListPeers(db, SELF, {}, searchReach(db, SELF)) as { peers: Array<{ nid: string }>; other: Array<{ nid: string }> };
      return [...r.peers, ...r.other].map((p) => p.nid).sort();
    };
    assert.deepEqual(peers(), [child, sameBrane, sameFold, otherBrane].sort());
    assert.ok(Object.keys(handleListBranes(db, SELF, searchReach(db, SELF)) as object).includes("brane-other"));
    setGate(db, SELF, "foreign.search", "off", "tok");
    assert.deepEqual(peers(), [child]);
    assert.deepEqual(Object.keys(handleListBranes(db, SELF, searchReach(db, SELF)) as object).sort(), ["brane-test", "home"]);
  });
});

describe("searching within a closed reach", () => {
  // Synthetic vectors, as in search-floor.test.ts: no embedding model.
  const DIM = 384;
  const QUERY = (() => {
    const v = new Float32Array(DIM);
    v[0] = 1;
    return v;
  })();
  const near = (similarity: number, axis: number) => {
    const v = new Float32Array(DIM);
    v[0] = similarity;
    v[axis] = Math.sqrt(Math.max(0, 1 - similarity * similarity));
    return v;
  };

  /** The caller's one weak match, behind `crowd` stronger ones in another
   *  narrative of its brane: more than any arm fetches. */
  function crowded(crowd: number) {
    const db = createTestDb();
    initMemorySchema(db);
    addNarrative(db, SELF);
    const loud = addNarrative(db, "claude-loud0001", { fold: "~/elsewhere" });
    upsertChunks(db, [
      { id: `${SELF}:2`, narrative_id: SELF, seq: 2, content: "a passing note about the migration", time: 1, vector: near(0.5, 1) },
    ]);
    const chunks = [];
    for (let i = 0; i < crowd; i++) {
      chunks.push({
        id: `${loud}:${i + 2}`,
        narrative_id: loud,
        seq: i + 2,
        content: `the migration plan migration steps migration order, part ${i}`,
        time: 2 + i,
        vector: near(0.95, 2 + (i % (DIM - 2))),
      });
    }
    upsertChunks(db, chunks);
    return { db, loud };
  }

  it("browses narrative_info by content within reach, however many foreign narratives match first", () => {
    // The browse's candidate queries stop at 1,000 narratives. Filtered
    // afterwards, the caller's own narrative, the 1,001st, was dropped.
    for (const fts of [false, true]) {
      const db = createTestDb();
      if (fts) initMemorySchema(db);
      const chunks = [];
      for (let i = 0; i <= 1000; i++) {
        const nid = i < 1000 ? addNarrative(db, `claude-far${String(i).padStart(5, "0")}`, { fold: "~/elsewhere" }) : addNarrative(db, SELF);
        appendEvent(db, nid, "narration", { content: "a needle in here" });
        chunks.push({ id: `${nid}:2`, narrative_id: nid, seq: 2, content: "a needle in here", time: 1, vector: near(0.5, 1) });
      }
      if (fts) upsertChunks(db, chunks);
      const ids = () =>
        (narrativeInfoFor(db, SELF, { search: "needle", limit: 0 }, new Set()) as { narratives: Array<{ id: string }> }).narratives.map((n) => n.id);
      assert.equal(ids().length, 1000, `open, the cap applies (fts: ${fts})`);
      setGate(db, SELF, "foreign.search", "off", "tok");
      assert.deepEqual(ids(), [SELF], `fts: ${fts}`);
    }
  });

  it("finds the caller's own weaker match when a stronger foreign one competes for limit 1", () => {
    const { db, loud } = crowded(5);
    assert.equal(searchHybrid(db, QUERY, "migration", 1, ["brane-test"])[0].narrative_id, loud, "unlimited, the stronger match wins");
    setGate(db, SELF, "foreign.search", "off", "tok");
    const hits = searchHybrid(db, QUERY, "migration", 1, ["brane-test"], searchReach(db, SELF).nids);
    assert.deepEqual(hits.map((h) => [h.narrative_id, h.seq]), [[SELF, 2]]);
  });

  it("is not crowded out by more foreign matches than any arm fetches", () => {
    const { db } = crowded(400);
    assert.ok(!searchHybrid(db, QUERY, "migration", 5, ["brane-test"]).some((h) => h.narrative_id === SELF), "the crowding this guards against");
    setGate(db, SELF, "foreign.search", "off", "tok");
    const hits = searchHybrid(db, QUERY, "migration", 5, ["brane-test"], searchReach(db, SELF).nids);
    assert.deepEqual(hits.map((h) => h.narrative_id), [SELF]);
  });
});

describe("the MCP tools", () => {
  it("refuses a foreign narration before writing anything", () => {
    const { db, sameBrane } = world();
    setGate(db, SELF, "foreign.narrate", "off", "tok");
    const before = db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number };
    const result = handleMcpNarrate({ say: "hello", nid: sameBrane, meta: { summary: "should not stick" } }, db, SELF, () => {}) as { error?: string };
    assert.match(result.error ?? "", /^Gate closed: foreign\.narrate/);
    assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM events").get(), before);
    assert.equal((db.prepare("SELECT summary FROM narratives WHERE id = ?").get(SELF) as { summary: string | null }).summary, null);
  });

  it("refuses the same way whether or not the narrative exists", () => {
    const { db } = world();
    setGate(db, SELF, "foreign.narrate", "off", "tok");
    const result = handleMcpNarrate({ say: "hello", nid: "claude-nosuch01" }, db, SELF, () => {}) as { error?: string };
    assert.match(result.error ?? "", /^Gate closed: foreign\.narrate/);
  });

  it("still narrates into its own narrative and into ones in reach", () => {
    const { db, sameFold } = world();
    adopt(db, SELF, sameFold);
    setGate(db, SELF, "foreign.narrate", "off", "tok");
    assert.equal((handleMcpNarrate({ say: "mine" }, db, SELF, () => {}) as { error?: string }).error, undefined);
    const sent = handleMcpNarrate({ say: "hello", nid: sameFold }, db, SELF, () => {}) as { error?: string; nid?: string };
    assert.equal(sent.error, undefined);
    assert.equal(sent.nid, sameFold);
  });

  it("does not let being written to become a right to write back", () => {
    const { db, otherBrane } = world();
    setGate(db, SELF, "foreign.narrate", "off", "tok");
    appendEvent(db, SELF, "agent_signal", { content: "status?", source: otherBrane });
    const result = handleMcpNarrate({ say: "fine", nid: otherBrane }, db, SELF, () => {}) as { error?: string };
    assert.match(result.error ?? "", /^Gate closed: foreign\.narrate/);
  });

  it("refuses a narration whose cursor reads a narrative out of reach, unposted", () => {
    const { db, sameBrane } = world();
    setGate(db, SELF, "foreign.read", "off", "tok");
    const before = db.prepare("SELECT COUNT(*) AS n FROM events").get();
    const result = handleMcpNarrate({ say: "status", after: { self: 0, [sameBrane]: 0 } }, db, SELF, () => {}) as { error?: string };
    assert.match(result.error ?? "", /^Gate closed: foreign\.read/);
    assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM events").get(), before);
  });

  it("waits only on its own narrative after writing into one it may not read", () => {
    const { db, sameBrane } = world();
    setGate(db, SELF, "foreign.read", "off", "tok");
    const result = handleMcpNarrate({ say: "ping", nid: sameBrane, wait: true }, db, SELF, () => {}) as { park?: { after: Record<string, number> } };
    assert.deepEqual(Object.keys(result.park?.after ?? {}), ["self"]);
    clearGate(db, SELF, "foreign.read");
    const both = handleMcpNarrate({ say: "ping", nid: sameBrane, wait: true }, db, SELF, () => {}) as { park?: { after: Record<string, number> } };
    assert.deepEqual(Object.keys(both.park?.after ?? {}).sort(), [sameBrane, "self"].sort());
  });

  it("checks every cursor a listen reads through", () => {
    const { db, sameFold, sameBrane } = world();
    adopt(db, SELF, sameFold);
    setGate(db, SELF, "foreign.read", "off", "tok");
    assert.equal(cursorReadRefusal(db, SELF, [{ self: 0, [SELF]: 3, [sameFold]: 0 }, undefined]), null);
    assert.match(cursorReadRefusal(db, SELF, [{ self: 0 }, undefined, { [sameBrane]: 5 }]) ?? "", new RegExp(sameBrane));
  });

  it("reports gates in whoami", () => {
    const { db } = world();
    setGate(db, SELF, "foreign.search", "off", "tok");
    setGate(db, SELF, "wiki.shared", "off", "tok");
    setGate(db, SELF, "agent.spawn", "off", "tok");
    assert.deepEqual(whoamiResult(db, SELF, "brane-test").gates, {
      "foreign.read": "on",
      "foreign.search": "off",
      "foreign.narrate": "on",
      "foreign.revive": "on",
      "narrative.create": "on",
      "wiki.shared": "off",
      "agent.spawn": "off",
    });
  });
});

describe("a listen that is parked when a gate is withdrawn", () => {
  /** A bridge client whose socket records what it was sent. */
  function bridge(nid: string) {
    const sent: Array<Record<string, any>> = [];
    const ws = { readyState: 1, send: (data: string) => sent.push(JSON.parse(data)) } as unknown as WebSocket;
    const client = { ws, narrativeId: nid, pendingListens: new Map() } as any;
    return { client, sent };
  }

  it("answers with the refusal and none of what arrived, and its own narrative still works", () => {
    const { db, sameBrane } = world();
    const waiters = new Map<string, Set<() => void>>();
    const { client, sent } = bridge(SELF);
    const park = (callId: string, after: Record<string, number>) => {
      for (const key of Object.keys(after)) {
        const nid = key === "self" ? SELF : key;
        if (!waiters.has(nid)) waiters.set(nid, new Set());
      }
      startMcpListen(client, db, callId, { after }, waiters, () => {}, "brane-test");
      // The daemon registers a listen's wakeup on each narrative it watches.
      const pending = client.pendingListens.get(callId);
      return pending;
    };
    assert.ok(park("c1", { self: 1, [sameBrane]: 1 }), "parked: nothing has arrived");
    assert.equal(sent.length, 0);

    setGate(db, SELF, "foreign.read", "off", "tok");
    appendEvent(db, sameBrane, "narration", { content: "the operator's secret plan", source: sameBrane });
    const pending = client.pendingListens.get("c1");
    pending.reply(pending.check(), 10, false);

    assert.equal(sent.length, 1);
    const text = JSON.stringify(sent[0]);
    assert.match(text, /Gate closed: foreign\.read/);
    assert.doesNotMatch(text, /secret plan/);

    // Its own channel is untouched.
    sent.length = 0;
    appendEvent(db, SELF, "human_signal", { content: "carry on", source: "web" });
    startMcpListen(client, db, "c2", { after: { self: 1 }, wait: false }, waiters, () => {}, "brane-test");
    assert.match(JSON.stringify(sent[0]), /carry on/);
  });
});

describe("an agent's token over HTTP", () => {
  it("reads one narrative only within foreign.read", () => {
    const { db, sameFold, sameBrane } = world();
    adopt(db, SELF, sameFold);
    setGate(db, SELF, "foreign.read", "off", "tok");
    for (const suffix of ["", "/events", "/export", "/tool_uses", "/tool_uses/k1"]) {
      assert.equal(agentGateRouteRefusal(db, SELF, "GET", `/api/narratives/${SELF}${suffix}`), null, suffix);
      assert.equal(agentGateRouteRefusal(db, SELF, "GET", `/api/narratives/${sameFold}${suffix}`), null, suffix);
      assert.match(agentGateRouteRefusal(db, SELF, "GET", `/api/narratives/${sameBrane}${suffix}`) ?? "", /foreign\.read/, suffix);
    }
    assert.equal(agentGateRouteRefusal(db, SELF, "GET", `/api/payloads/${sameFold}/1_0.png`), null);
    assert.match(agentGateRouteRefusal(db, SELF, "GET", `/api/payloads/${sameBrane}/a/b.png`) ?? "", /foreign\.read/);
  });

  it("needs both search and read across the daemon for the collections", () => {
    const { db } = world();
    const collections: Array<[string, string]> = [
      ["GET", "/api/narratives"],
      ["GET", "/api/narratives/recent"],
      ["GET", "/api/branes"],
      ["POST", "/api/search"],
    ];
    for (const [method, path] of collections) assert.equal(agentGateRouteRefusal(db, SELF, method, path), null, path);
    setGate(db, SELF, "foreign.search", "off", "tok");
    for (const [method, path] of collections) {
      assert.match(agentGateRouteRefusal(db, SELF, method, path) ?? "", /foreign\.search.*narrative_search and narrative_info tools/, path);
    }
    setGate(db, SELF, "foreign.search", "on", "tok");
    setGate(db, SELF, "foreign.read", "off", "tok");
    assert.match(agentGateRouteRefusal(db, SELF, "GET", "/api/narratives/recent") ?? "", /foreign\.read/);
  });

  it("gates spawn, revive and the wiki routes", () => {
    const { db, sameFold, sameBrane } = world();
    adopt(db, SELF, sameFold);
    setGate(db, SELF, "narrative.create", "off", "tok");
    setGate(db, SELF, "foreign.revive", "off", "tok");
    setGate(db, SELF, "wiki.shared", "off", "tok");
    assert.match(agentGateRouteRefusal(db, SELF, "POST", "/api/spawn") ?? "", /narrative\.create/);
    assert.equal(agentGateRouteRefusal(db, SELF, "POST", `/api/revive/${sameFold}`), null);
    assert.match(agentGateRouteRefusal(db, SELF, "POST", `/api/revive/${sameBrane}`) ?? "", /foreign\.revive/);
    assert.match(agentGateRouteRefusal(db, SELF, "GET", "/api/wiki/read") ?? "", /wiki\.shared/);
    assert.match(agentGateRouteRefusal(db, SELF, "POST", "/api/wiki/search") ?? "", /wiki\.shared/);
  });

  it("decides every route open to agents: gated by a gate, or named here as needing none", () => {
    // A route added to AGENT_ROUTES fails this until someone says which.
    const NEEDS_NO_GATE = new Set([
      // About the daemon and the caller's own surroundings, not another
      // narrative's content.
      "GET /api/status",
      "GET /api/protocols",
      "GET /api/folds",
      "GET /api/spawn-history",
      "GET /api/run-history",
      // The filesystem, which an agent's shell reads anyway.
      "GET /api/files",
      "GET /api/files/list",
      "GET /api/files/find",
      // Pure renderers and the index's own upkeep.
      "POST /api/diagram",
      "POST /api/highlight",
      "POST /api/memory/index",
      // Re-runs the daemon's own command.
      "POST /api/daemon/restart",
      // Bound to the caller's narrative; its tools check gates themselves.
      "GET /ws/mcp",
      // The caller's own watches only (src/daemon/watch-routes.ts).
      "POST /api/watches",
      "GET /api/watches",
      "GET /api/watches/:id",
      "POST /api/watches/:id/stop",
    ]);
    const db = createTestDb();
    const external = addNarrative(db, "external-abc00001", { type: "external" });
    const undecided: string[] = [];
    for (const route of AGENT_ROUTES) {
      const [method, pattern] = route.split(" ");
      const path = pattern.replace(/:[a-z]+/g, "claude-other001").replace("*", "f.png");
      const gated = agentGateRouteRefusal(db, external, method, path) !== null;
      if (gated === NEEDS_NO_GATE.has(route)) undecided.push(route);
    }
    assert.deepEqual(undecided, [], "gate each in agentGateRouteRefusal, or add it to NEEDS_NO_GATE with the reason");
    assert.deepEqual([...NEEDS_NO_GATE].filter((r) => !AGENT_ROUTES.includes(r)), [], "stale NEEDS_NO_GATE entries");
  });

  it("is asked by the HTTP handler, right after the agent route list", { skip: existsSync(serverSource) ? false : "src not shipped" }, () => {
    const source = readFileSync(serverSource, "utf8");
    assert.match(source, /refuseAgent\(auth\.record, req, path\);[\s\S]{0,600}agentGateRouteRefusal\(db, auth\.record\.ownerNid/);
    assert.match(source, /spawnRefusal\(db, auth\.record\.ownerNid, \{ agent, re \}\)/);
    assert.match(source, /reviveRefusal\(db, auth\.record\.ownerNid, nid, /);
  });
});

describe("what an agent hands on", () => {
  it("caps a session it starts at its own gates", () => {
    const { db } = world();
    setGate(db, SELF, "foreign.read", "off", "tok");
    setGate(db, SELF, "wiki.shared", "off", "tok");
    const child = addNarrative(db, "codex-chld0001", { type: "codex", brane: "brane-other", fold: "~/far" });
    assert.deepEqual(capChildGates(db, SELF, child), ["foreign.read", "wiki.shared"]);
    assert.deepEqual(resolveGate(db, child, "foreign.read"), { value: "off", from: "narrative" });
    assert.deepEqual(resolveGate(db, child, "wiki.shared"), { value: "off", from: "narrative" });
    assert.equal(resolveGate(db, child, "foreign.narrate").from, "builtin");
    const by = db.prepare("SELECT DISTINCT set_by FROM agent_gates WHERE subject = ?").all(child);
    assert.deepEqual(by, [{ set_by: `inherited:${SELF}` }]);
  });

  it("never widens a child that already holds less", () => {
    const { db } = world();
    const child = addNarrative(db, "external-chld0001", { type: "external" });
    assert.deepEqual(capChildGates(db, SELF, child), []);
    assert.equal(resolveGate(db, child, "foreign.read").value, "off");
  });

  it("hands on agent.spawn off, which a child of the same agent tool reads the same way", () => {
    const { db } = world();
    setGate(db, SELF, "agent.spawn", "off", "tok");
    const child = addNarrative(db, "claude-chld0001");
    assert.deepEqual(capChildGates(db, SELF, child), ["agent.spawn"]);
    assert.equal(resolveGate(db, child, "agent.spawn").value, "off");
    assert.equal(agentSpawnRefusal(db, child, "claude"), null);
    assert.match(agentSpawnRefusal(db, child, "codex") ?? "", /agent\.spawn/);
  });
});

describe("POST /api/gates", () => {
  it("is a device's act: an agent's token and this account's shell are refused", () => {
    const { db } = world();
    const body = JSON.stringify({ subject: SELF, gate: "foreign.read", value: "off" });
    const none = new URLSearchParams();
    assert.deepEqual(setGateRoute(db, { kind: "agent", id: "a", label: "a" }, body, none), { status: 403, body: { error: AGENT_GATE_SET_REFUSAL } });
    assert.deepEqual(setGateRoute(db, { kind: "local", id: "l", label: "l" }, body, none), { status: 403, body: { error: LOCAL_GATE_SET_REFUSAL } });
    assert.deepEqual(liveGates(db), []);
    assert.equal(setGateRoute(db, DEVICE, body, none).status, 200);
    assert.equal(resolveGate(db, SELF, "foreign.read").value, "off");
    assert.equal(liveGates(db)[0].set_by, "tok-device");
  });

  it("takes its request from the query string when there is no body", () => {
    const { db } = world();
    const answer = setGateRoute(db, DEVICE, "", new URLSearchParams({ subject: "type:codex", gate: "foreign.search", value: "off" }));
    assert.equal(answer.status, 200);
    assert.deepEqual(liveGates(db, "type:codex").map((r) => [r.gate, r.value]), [["foreign.search", "off"]]);
  });

  it("sets on or off, and resets with default", () => {
    const { db } = world();
    const set = (gate: string, value: string) => setGateRoute(db, DEVICE, JSON.stringify({ subject: SELF, gate, value }), new URLSearchParams());
    assert.equal(set("narrative.create", "off").status, 200);
    assert.equal(resolveGate(db, SELF, "narrative.create").value, "off");
    assert.equal(set("narrative.create", "fold").status, 400);
    assert.equal(set("agent.spawn", "off").status, 200);
    assert.equal(resolveGate(db, SELF, "agent.spawn").value, "off");
    assert.equal(set("agent.spawn", "self,codex").status, 400);
    assert.equal(set("foreign.revive", "off").status, 200);
    assert.equal(set("foreign.revive", "lineage").status, 400);
    for (const gate of ["narrative.create", "agent.spawn", "foreign.revive"]) assert.equal(set(gate, "default").status, 200);
    for (const gate of ["narrative.create", "agent.spawn", "foreign.revive"] as const) assert.equal(resolveGate(db, SELF, gate).from, "builtin");
  });

  it("refuses what it cannot name", () => {
    const { db } = world();
    const set = (b: object) => setGateRoute(db, DEVICE, JSON.stringify(b), new URLSearchParams()).status;
    assert.equal(set({ subject: "claude-nosuch01", gate: "foreign.read", value: "off" }), 404);
    assert.equal(set({ subject: "type:", gate: "foreign.read", value: "off" }), 400);
    assert.equal(set({ subject: SELF, gate: "session.spawn", value: "on" }), 400);
    assert.equal(set({ subject: SELF, gate: "foreign.read" }), 400);
    assert.equal(setGateRoute(db, DEVICE, "{not json", new URLSearchParams()).status, 400);
    assert.deepEqual(liveGates(db), []);
  });
});

describe("GET /api/gates", () => {
  it("lists the vocabulary and rows, and resolves a narrative's", () => {
    const { db } = world();
    setGate(db, ALL_SUBJECT, "foreign.search", "off", "tok", 5);
    const all = listGatesRoute(db, new URLSearchParams()).body as { gates: string[]; foreign: string[]; rows: unknown[] };
    assert.deepEqual(all.gates, [...GATE_NAMES]);
    assert.equal(all.rows.length, 1);
    const one = listGatesRoute(db, new URLSearchParams({ subject: SELF })).body as { rows: unknown[]; resolved: Record<string, unknown> };
    assert.deepEqual(one.rows, []);
    assert.deepEqual(one.resolved["foreign.search"], { value: "off", from: "everything" });
    assert.equal(listGatesRoute(db, new URLSearchParams({ subject: "claude-nosuch01" })).status, 404);
  });
  it("resolves the defaults for an agent type and for everything", () => {
    const { db } = world();
    const resolved = (subject: string) =>
      (listGatesRoute(db, new URLSearchParams({ subject })).body as { resolved: Record<string, unknown> }).resolved;
    assert.deepEqual(resolved(ALL_SUBJECT)["foreign.read"], { value: "on", from: "builtin" });
    assert.deepEqual(resolved("type:external")["foreign.read"], { value: "off", from: "builtin" });
    setGate(db, ALL_SUBJECT, "foreign.read", "off", "tok", 5);
    setGate(db, "type:codex", "foreign.read", "on", "tok", 6);
    assert.deepEqual(resolved(ALL_SUBJECT)["foreign.read"], { value: "off", from: "everything" });
    assert.deepEqual(resolved("type:claude")["foreign.read"], { value: "off", from: "everything" });
    assert.deepEqual(resolved("type:codex")["foreign.read"], { value: "on", from: "type" });
    setGate(db, ALL_SUBJECT, "foreign.read", "on", "tok", 7);
    assert.deepEqual(resolved("type:external")["foreign.read"], { value: "off", from: "builtin" }, "external skips the row for everything");
  });
});

describe("the defaults a session started with", () => {
  const read = (db: Database.Database, nid: string) => resolveGate(db, nid, "foreign.read").value;

  it("stay with it when a default is set, changed or withdrawn later", () => {
    const db = createTestDb();
    addNarrative(db, SELF, { gatesFrom: 10 });
    setGate(db, ALL_SUBJECT, "foreign.read", "off", "tok", 20);
    addNarrative(db, "claude-late0001", { gatesFrom: 30 });
    addNarrative(db, "claude-same0001", { gatesFrom: 20 });
    setGate(db, "type:claude", "foreign.read", "on", "tok", 40);
    assert.deepEqual([read(db, SELF), read(db, "claude-late0001"), read(db, "claude-same0001")], ["on", "off", "off"]);
    clearGate(db, "type:claude", "foreign.read", 50);
    clearGate(db, ALL_SUBJECT, "foreign.read", 50);
    assert.equal(read(db, "claude-late0001"), "off");
    addNarrative(db, "claude-last0001", { gatesFrom: 50 });
    assert.equal(read(db, "claude-last0001"), "on");
  });

  it("are the ones from its creation when it has never restarted", () => {
    const db = createTestDb();
    addNarrative(db, SELF);
    db.prepare("UPDATE narratives SET created_at = 10, gates_from = NULL").run();
    setGate(db, ALL_SUBJECT, "foreign.read", "off", "tok", 20);
    assert.equal(read(db, SELF), "on");
    takeDefaults(db, SELF, 30);
    assert.equal(read(db, SELF), "off");
  });

  it("don't delay its own row, and say when they are out of date", () => {
    const db = createTestDb();
    addNarrative(db, SELF, { gatesFrom: 10 });
    setGate(db, ALL_SUBJECT, "foreign.search", "off", "tok", 20);
    setGate(db, SELF, "foreign.read", "off", "tok", 20);
    const held = resolveSubject(db, SELF);
    assert.deepEqual(held["foreign.read"], { value: "off", from: "narrative" });
    assert.deepEqual(held["foreign.search"], { value: "on", from: "builtin", earlier: true });
  });

  it("are replaced by today's in a revive, so today's count against an agent reviving it", () => {
    const db = createTestDb();
    setGate(db, ALL_SUBJECT, "wiki.shared", "off", "tok", 5);
    addNarrative(db, SELF, { gatesFrom: 10 });
    addNarrative(db, "claude-peer0001", { gatesFrom: 10 });
    assert.equal(reviveRefusal(db, SELF, "claude-peer0001"), null);
    setGate(db, ALL_SUBJECT, "wiki.shared", "on", "tok", 20);
    assert.match(reviveRefusal(db, SELF, "claude-peer0001") ?? "", /holds more .*wiki\.shared/);
  });

  it("are today's once it has ended, so an agent may still revive it after a default closes", () => {
    const db = createTestDb();
    addNarrative(db, SELF, { gatesFrom: 10 });
    addNarrative(db, "claude-done0001", { gatesFrom: 10, status: "ended" });
    setGate(db, ALL_SUBJECT, "foreign.narrate", "off", "tok", 20);
    takeDefaults(db, SELF, 30);
    assert.deepEqual(resolveGate(db, "claude-done0001", "foreign.narrate"), { value: "off", from: "everything" });
    assert.equal(resolveSubject(db, "claude-done0001")["foreign.narrate"].earlier, undefined);
    assert.equal(reviveRefusal(db, SELF, "claude-done0001"), null);
  });

  it("are taken again when an external agent comes back, but not when a spawned one's bridge redials", () => {
    const db = createTestDb();
    const ext = (id: string, status: string) => addNarrative(db, id, { type: "external", role: "external", gatesFrom: 20, status });
    setGate(db, "type:external", "foreign.read", "on", "tok", 10);
    ext("external-left0001", "ended");
    ext("external-here0001", "active");
    setGate(db, ALL_SUBJECT, "foreign.read", "on", "tok", 10);
    addNarrative(db, SELF, { gatesFrom: 20, status: "ended" });
    setGate(db, "type:external", "foreign.read", "off", "tok", 30);
    setGate(db, ALL_SUBJECT, "foreign.read", "off", "tok", 30);
    // As the bind does: take, then mark active.
    for (const nid of ["external-left0001", "external-here0001", SELF]) {
      takeDefaultsOnReconnect(db, nid, 40);
      db.prepare("UPDATE narratives SET status = 'active' WHERE id = ?").run(nid);
    }
    assert.deepEqual(["external-left0001", "external-here0001", SELF].map((n) => read(db, n)), ["off", "on", "on"]);
  });

  it("are the ones in force at the upgrade, for a narrative older than the column", () => {
    const db = new Database(":memory:");
    db.exec(SCHEMA_SQL);
    applyMigrations(db);
    db.exec("ALTER TABLE narratives DROP COLUMN gates_from");
    db.prepare("INSERT INTO narratives (id, brane_id, agent_type, role, created_at, status) VALUES (?, 'b', 'claude', 'worker', 10, 'active')").run(SELF);
    setGate(db, ALL_SUBJECT, "foreign.read", "off", "tok", 20);
    applyMigrations(db);
    assert.equal(read(db, SELF), "off");
    const from = () => (db.prepare("SELECT gates_from AS g FROM narratives").get() as { g: number }).g;
    const first = from();
    db.prepare("UPDATE narratives SET gates_from = gates_from - 5").run();
    applyMigrations(db);
    assert.equal(from(), first - 5, "a later start leaves it alone");
  });
});

describe("applying defaults to running sessions", () => {
  const DEV = { kind: "device" as const, id: "d", label: "d" };
  const post = (db: Database.Database, q: Record<string, string>, now = 100) => setGateRoute(db, DEV, "", new URLSearchParams(q), now);
  const running = (r: { body: unknown }) => (r.body as { running?: { count: number; gates: string[] } }).running;

  it("counts and changes only the running agents a default covers that would change", () => {
    const db = createTestDb();
    const at = { gatesFrom: 10 };
    addNarrative(db, SELF, at);
    addNarrative(db, "claude-ownr0001", at);
    setGate(db, "claude-ownr0001", "foreign.read", "on", "tok", 10);
    addNarrative(db, "claude-done0001", { ...at, status: "ended" });
    addNarrative(db, "zsh-util0001", { ...at, type: "zsh", role: "utility" });
    addNarrative(db, "codex-peer0001", { ...at, type: "codex" });
    addNarrative(db, "external-ext00001", { ...at, type: "external", role: "external" });
    assert.deepEqual(running(post(db, { subject: "*", gate: "foreign.read", value: "off" }, 20)), { count: 2, gates: ["foreign.read"] });
    assert.deepEqual(running(listGatesRoute(db, new URLSearchParams({ subject: "type:codex" }))), { count: 1, gates: ["foreign.read"] });
    assert.equal(running(listGatesRoute(db, new URLSearchParams({ subject: SELF }))), undefined);

    assert.deepEqual(running(post(db, { subject: "type:codex", apply: "running" }, 30)), { count: 0, gates: [] });
    assert.deepEqual([SELF, "codex-peer0001"].map((n) => resolveGate(db, n, "foreign.read").value), ["on", "off"]);
    assert.deepEqual(running(post(db, { subject: "*", apply: "running" }, 40)), { count: 0, gates: [] });
    const now = db.prepare("SELECT id FROM narratives WHERE gates_from > 10 ORDER BY id").all() as Array<{ id: string }>;
    assert.deepEqual(now.map((n) => n.id), [SELF, "codex-peer0001"]);
    assert.equal(resolveGate(db, "claude-ownr0001", "foreign.read").value, "on");
  });

  it("is a device's act, on a default, with nothing else in the request", () => {
    const db = createTestDb();
    addNarrative(db, SELF);
    const q = new URLSearchParams({ subject: "*", apply: "running" });
    assert.equal(setGateRoute(db, { kind: "agent", id: "a", label: "a" }, "", q).status, 403);
    assert.equal(setGateRoute(db, { kind: "local", id: "l", label: "l" }, "", q).status, 403);
    assert.equal(post(db, { subject: SELF, apply: "running" }).status, 400);
    assert.equal(post(db, { subject: "*", apply: "all" }).status, 400);
    assert.equal(post(db, { subject: "*", apply: "running", gate: "foreign.read", value: "off" }).status, 400);
  });
});
