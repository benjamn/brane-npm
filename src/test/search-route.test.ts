import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./helpers.js";
import { appendEvent } from "../db/events.js";
import { initMemorySchema } from "../memory/storage.js";
import { runIndex } from "../memory/index.js";
import { searchRoute, type SearchDeps } from "../daemon/search-route.js";

// What `POST /api/search` answers. The searching itself is pinned in
// search.test.ts and search-around.test.ts.

const HERE = "claude-route001";
const THERE = "claude-route002";
const unit = () => { const v = new Float32Array(384); v[0] = 1; return v; };

async function setup(deps: Partial<SearchDeps> = {}) {
  const db = createTestDb();
  initMemorySchema(db);
  for (const id of [HERE, THERE]) {
    db.prepare(
      "INSERT INTO narratives (id, brane_id, agent_type, role, status, created_at) VALUES (?, 'brane-home', 'claude', 'worker', 'ended', 1)",
    ).run(id);
    appendEvent(db, id, "narration", { content: `the heron, seen from ${id}`, source: id });
  }
  await runIndex(db, false, undefined, async (texts) => texts.map(unit));
  const search = (body: Parameters<typeof searchRoute>[1]) =>
    searchRoute(db, body, { embed: async () => unit(), connected: () => new Set([THERE]), ...deps }) as Promise<{
      status: number;
      body: any;
    }>;
  return { db, search };
}
const nids = (hits: Array<{ narrative_id: string }>) => hits.map((h) => h.narrative_id).sort();

describe("searchRoute", () => {
  it("answers with one list, and never catches up, without a focus", async () => {
    const { search } = await setup({ catchUp: async () => assert.fail("caught up") });
    const { status, body } = await search({ query: "heron" });
    assert.equal(status, 200);
    assert.deepEqual(nids(body.results), [HERE, THERE]);
    assert.ok(!("here" in body) && !("elsewhere" in body));
    assert.deepEqual(
      body.narratives.map((n: any) => [n.id, n.mcp_connected]).sort(),
      [[HERE, false], [THERE, true]],
    );
  });

  it("answers with here and elsewhere, once the focus is caught up", async () => {
    const order: string[] = [];
    const { search } = await setup({
      catchUp: async (nid) => { order.push(nid); },
      embed: async () => { order.push("query"); return unit(); },
    });
    const { status, body } = await search({ query: "heron", focus: HERE });
    assert.equal(status, 200);
    assert.deepEqual(order, [HERE, "query"]);
    assert.deepEqual([nids(body.here), nids(body.elsewhere)], [[HERE], [THERE]]);
    assert.ok(!("results" in body));
    const [hit] = body.here;
    assert.equal(hit.type, "narration");
    assert.equal(hit.source, HERE);
    assert.equal(typeof hit.time, "number");
    assert.ok(hit.matches.length > 0);
  });

  it("still searches when the catch-up fails, or the indexer is off", async (t) => {
    t.mock.method(console, "error", () => {});
    const failing = await setup({ catchUp: async () => { throw new Error("no model"); } });
    assert.equal((await failing.search({ query: "heron", focus: HERE })).body.here.length, 1);
    const off = await setup();
    assert.equal((await off.search({ query: "heron", focus: HERE })).body.here.length, 1);
  });

  it("refuses a focus that is no narrative, and an empty query", async () => {
    const { search } = await setup();
    assert.equal((await search({ query: "heron", focus: "claude-nobody01" })).status, 404);
    assert.equal((await search({ query: "heron", focus: 7 })).status, 404);
    assert.equal((await search({ query: "" })).status, 400);
  });
});
