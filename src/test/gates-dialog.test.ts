import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ALL_SUBJECT,
  GATE_NAMES,
  applyOffer,
  defaultSubjects,
  gateNotes,
  gateRowViews,
  type GateOrigin,
  type GateRow,
  type GateValue,
  type SubjectGates,
} from "../shared/gates.js";

const NID = "claude-aaaa1111";

function answer(
  over: Partial<Record<string, { value: GateValue; from: GateOrigin; by?: string }>> = {},
  subject = NID,
): SubjectGates {
  const resolved: SubjectGates["resolved"] = {};
  const rows: GateRow[] = [];
  for (const gate of GATE_NAMES) {
    const { by, ...r } = over[gate] ?? { value: "on" as const, from: "builtin" as const };
    resolved[gate] = r;
    if (by) rows.push({ subject, gate, value: r.value, set_at: 1, set_by: by });
  }
  return { gates: [...GATE_NAMES], subject, rows, resolved };
}
const row = (a: SubjectGates, gate: string, type?: string) => gateRowViews(a, type).find((r) => r.gate === gate)!;

describe("the Gates dialog's rows", () => {
  it("has words for every gate, in the daemon's order", () => {
    const rows = gateRowViews(answer());
    assert.deepEqual(rows.map((r) => r.gate), [...GATE_NAMES]);
    for (const r of rows) assert.ok(r.label !== r.gate && r.detail, r.gate);
  });

  it("says where each value comes from", () => {
    const off = (from: GateOrigin, by?: string) => answer({ "foreign.read": { value: "off", from, by } });
    assert.equal(row(off("builtin"), "foreign.read").origin, "Built-in default");
    assert.equal(row(off("everything"), "foreign.read").origin, "Default for all agents");
    assert.equal(row(off("type"), "foreign.read", "codex").origin, "Default for codex");
    assert.deepEqual([row(off("narrative", "tok"), "foreign.read").origin, row(off("narrative", "tok"), "foreign.read").own], ["Set here", true]);
    assert.equal(row(off("narrative", "inherited:claude-bbbb2222"), "foreign.read").origin, "Limited by its parent claude-bbbb2222");
  });

  it("calls a default's own row set here, not a default", () => {
    assert.equal(row(answer({ "wiki.shared": { value: "off", from: "everything", by: "tok" } }, ALL_SUBJECT), "wiki.shared").origin, "Set here");
    assert.equal(row(answer({ "wiki.shared": { value: "off", from: "type", by: "tok" } }, "type:codex"), "wiki.shared").origin, "Set here");
  });

  it("says search does nothing while reading is off, and only then", () => {
    const readOff = { "foreign.read": { value: "off" as const, from: "narrative" as const } };
    assert.ok(row(answer(readOff), "foreign.search").noEffect);
    assert.equal(row(answer(), "foreign.search").noEffect, undefined);
    assert.equal(row(answer({ ...readOff, "foreign.search": { value: "off", from: "narrative" } }), "foreign.search").noEffect, undefined);
  });

  it("lists a gate it has no words for by name", () => {
    const a = answer();
    a.gates.push("toString");
    a.resolved["toString"] = { value: "on", from: "builtin" };
    assert.equal(row(a, "toString").label, "toString");
  });
});

describe("the Gates dialog's notes", () => {
  it("says nothing about a narrative with everything on", () => {
    assert.deepEqual(gateNotes(answer()), []);
  });

  it("mentions kin only when a gate over other narratives is off", () => {
    const kin = (a: SubjectGates) => gateNotes(a).some((n) => n.startsWith("Parent and child"));
    assert.ok(kin(answer({ "foreign.narrate": { value: "off", from: "narrative" } })));
    assert.ok(!kin(answer({ "wiki.shared": { value: "off", from: "narrative" } })));
  });

  it("mentions sessions already started for a narrative, not for a default", () => {
    const started = (subject: string) =>
      gateNotes(answer({ "wiki.shared": { value: "off", from: "builtin" } }, subject)).some((n) => n.startsWith("Sessions"));
    assert.ok(started(NID));
    assert.ok(!started("type:codex"));
  });

  it("says external agents don't follow All, on both pages", () => {
    for (const s of [ALL_SUBJECT, "type:external"]) assert.match(gateNotes(answer({}, s)).join(), /don't follow/);
    assert.deepEqual(gateNotes(answer({}, "type:codex")), []);
  });
});

describe("defaults and running sessions", () => {
  const withRunning = (count: number, gates: string[]): SubjectGates => ({ ...answer({}, ALL_SUBJECT), running: { count, gates } });

  it("offers to apply only while a running session would change, and names what would", () => {
    assert.equal(applyOffer(answer({}, ALL_SUBJECT)), null, "a daemon that doesn't say");
    assert.equal(applyOffer(withRunning(0, [])), null);
    const one = applyOffer(withRunning(1, ["foreign.read", "toString"]))!;
    assert.equal(one.action, "Also apply to 1 running session");
    assert.match(one.text, /^1 running session started .* keeps them\. Would change: Read other narratives, toString\.$/);
    assert.equal(applyOffer(withRunning(4, ["foreign.read"]))!.action, "Also apply to 4 running sessions");
  });

  it("says when a change takes hold, unless the daemon applies it at once", () => {
    const says = (a: SubjectGates) => gateNotes(a).some((n) => n.includes("started or revived after"));
    assert.ok(says(withRunning(0, [])));
    assert.ok(!says(answer({}, ALL_SUBJECT)));
    assert.ok(!says(answer()));
  });

  it("says a value is the default from when the session started, once that default has changed", () => {
    const a = answer({ "foreign.read": { value: "on", from: "type" } });
    a.resolved["foreign.read"]!.earlier = true;
    assert.equal(row(a, "foreign.read", "codex").origin, "Default for codex when it started");
  });
});

describe("the Default gates picker", () => {
  it("is All, the types in order, then external once", () => {
    assert.deepEqual(defaultSubjects(["codex", "external", "claude", "codex"]).map((s) => s.subject), ["*", "type:codex", "type:claude", "type:external"]);
  });
});
