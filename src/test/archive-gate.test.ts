import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { archiveRefusal, markRunning } from "../daemon/archive-gate.js";
import { createTestDb } from "./helpers.js";

const ended = { status: "ended", mcpConnected: false, tmuxLive: false };

describe("archiveRefusal", () => {
  it("allows an ended narrative with nothing running", () => {
    assert.equal(archiveRefusal(ended), null);
  });

  it("refuses a narrative whose status is not ended", () => {
    assert.ok(archiveRefusal({ ...ended, status: "active" }));
    assert.ok(archiveRefusal({ ...ended, status: null }));
  });

  it("refuses an ended row with an agent still on the bridge", () => {
    // The stale row the menu also treats as running: hiding it would hide a
    // live agent.
    assert.match(archiveRefusal({ ...ended, mcpConnected: true }) ?? "", /connected/);
  });

  it("refuses an ended row whose tmux session is still up", () => {
    assert.match(archiveRefusal({ ...ended, tmuxLive: true }) ?? "", /running/);
  });
});

describe("markRunning", () => {
  it("takes a restarted narrative out of the archive, and says whether it was in it", () => {
    const db = createTestDb();
    const add = db.prepare("INSERT INTO narratives (id, brane_id, created_at, status, archived) VALUES (?, 'b', 1, 'ended', ?)");
    add.run("claude-arch0001", 1);
    add.run("claude-list0001", 0);
    add.run("claude-othr0001", 1);
    assert.equal(markRunning(db, "claude-arch0001"), true);
    assert.equal(markRunning(db, "claude-list0001"), false);
    assert.deepEqual(db.prepare("SELECT id, status, archived FROM narratives ORDER BY id").all(), [
      { id: "claude-arch0001", status: "active", archived: 0 },
      { id: "claude-list0001", status: "active", archived: 0 },
      { id: "claude-othr0001", status: "ended", archived: 1 },
    ]);
  });
});
