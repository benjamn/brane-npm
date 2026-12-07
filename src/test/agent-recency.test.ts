/**
 * The Spawn dialog's Agent list, most recently used first: agentHistory()
 * reads which agent types have been spawned from `narratives` (served as
 * `agents` on GET /api/spawn-history), and agentsByRecency() orders the
 * dialog's known agents by it.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./helpers.js";
import { agentHistory } from "../commands/spawn.js";
import { AGENT_TYPES, agentsByRecency } from "../shared/agent-recency.js";

function narrative(
  db: ReturnType<typeof createTestDb>,
  id: string,
  agentType: string | null,
  role: string | null,
  createdAt: number,
  archived = 0,
) {
  db.prepare(
    `INSERT INTO narratives (id, brane_id, fold_path, agent_type, role, created_at, status, archived)
     VALUES (?, 'brane-test', '~/dev/x', ?, ?, ?, 'ended', ?)`,
  ).run(id, agentType, role, createdAt, archived);
}

describe("agentHistory", () => {
  it("groups spawns by agent type, most recently used first, counting archived ones and every role", () => {
    const db = createTestDb();
    narrative(db, "claude-1", "claude", "worker", 100, 1);
    narrative(db, "codex-1", "codex", "worker", 200);
    narrative(db, "claude-2", "claude", "twin", 300);
    narrative(db, "goose-1", "goose", null, 150);
    assert.deepEqual(agentHistory(db), [
      { agent_type: "claude", last_used: 300, use_count: 2 },
      { agent_type: "codex", last_used: 200, use_count: 1 },
      { agent_type: "goose", last_used: 150, use_count: 1 },
    ]);
  });

  it("leaves out utility runs, absorbed history, external sessions and rows with no agent", () => {
    const db = createTestDb();
    narrative(db, "zsh-1", "zsh", "utility", 900);
    narrative(db, "chatgpt-1", "chatgpt", "absorbed", 800);
    narrative(db, "claude-x", "claude", "absorbed", 700);
    narrative(db, "ext-1", "gemini", "external", 600);
    narrative(db, "blank-1", "", "worker", 500);
    narrative(db, "null-1", null, "worker", 400);
    narrative(db, "amp-1", "amp", "worker", 100);
    assert.deepEqual(agentHistory(db), [{ agent_type: "amp", last_used: 100, use_count: 1 }]);
  });

  it("honors the limit", () => {
    const db = createTestDb();
    for (let i = 0; i < 5; i++) narrative(db, `a${i}-1`, `a${i}`, "worker", i);
    assert.deepEqual(agentHistory(db, 2).map((h) => h.agent_type), ["a4", "a3"]);
  });
});

describe("agentsByRecency", () => {
  const used = (agent_type: string, last_used: number) => ({ agent_type, last_used, use_count: 1 });

  it("keeps the known order when nothing has been spawned", () => {
    assert.deepEqual(agentsByRecency(AGENT_TYPES, []), [...AGENT_TYPES]);
  });

  it("puts the most recently used first and the never-used after, in their known order", () => {
    assert.deepEqual(
      agentsByRecency(["claude", "gemini", "goose", "codex", "amp"], [used("codex", 30), used("goose", 50)]),
      ["goose", "codex", "claude", "gemini", "amp"],
    );
  });

  it("adds nothing for an agent outside the known list", () => {
    assert.deepEqual(agentsByRecency(["claude", "codex"], [used("aider", 99), used("codex", 1)]), ["codex", "claude"]);
  });

  it("does not reorder its input", () => {
    const known = ["claude", "codex"];
    agentsByRecency(known, [used("codex", 1)]);
    assert.deepEqual(known, ["claude", "codex"]);
  });
});
