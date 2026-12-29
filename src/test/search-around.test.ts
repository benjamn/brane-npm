import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type Database from "better-sqlite3";
import { createTestDb } from "./helpers.js";
import { appendEvent } from "../db/events.js";
import { initMemorySchema, upsertChunks, getLastIndexedSeq } from "../memory/storage.js";
import { searchAround, hitEvents } from "../memory/search-around.js";
import { catchUpNarrative, embedInSlices } from "../memory/index.js";

// Searching from inside a narrative (the 🔬 in its 🦠 menu): its own hits and
// everyone else's, as two lists. Synthetic vectors, so no embedding model.

const DIM = 384;
const axis = (i: number) => {
  const v = new Float32Array(DIM);
  v[i] = 1;
  return v;
};
const QUERY = axis(0);
const near = (similarity: number, i: number) => {
  const v = new Float32Array(DIM);
  v[0] = similarity;
  v[i] = Math.sqrt(1 - similarity * similarity);
  return v;
};

const FOCUS = "claude-focus001";
const OTHER = "claude-other001";
const FOREIGN = "chatgpt-far00001";

function addNarrative(db: Database.Database, id: string, brane = "brane-home") {
  db.prepare(
    "INSERT INTO narratives (id, brane_id, agent_type, role, status, created_at) VALUES (?, ?, 'claude', 'worker', 'ended', 1)",
  ).run(id, brane);
}

function addChunks(db: Database.Database, nid: string, n: number, content: (i: number) => string, similarity: number) {
  upsertChunks(db, Array.from({ length: n }, (_, i) => ({
    id: `${nid}-${i + 1}`,
    narrative_id: nid,
    seq: i + 1,
    content: content(i),
    time: i + 1,
    vector: near(similarity, 1 + (i % (DIM - 1))),
  })));
}

function setup() {
  const db = createTestDb();
  initMemorySchema(db);
  addNarrative(db, FOCUS);
  addNarrative(db, OTHER);
  addNarrative(db, FOREIGN, "brane-chatgpt");
  return db;
}

const LOUD = (i: number) => `migration plan, migration order, part ${i}`;

describe("searchAround", () => {
  it("finds the focus narrative's one weak hit behind a crowd of stronger ones", () => {
    const db = setup();
    addChunks(db, FOCUS, 1, () => "a passing note about the migration", 0.5);
    addChunks(db, OTHER, 1200, LOUD, 0.95);
    const { here, elsewhere } = searchAround(db, QUERY, "migration", 10, FOCUS);
    assert.deepEqual(here.map((r) => [r.narrative_id, r.seq]), [[FOCUS, 1]]);
    assert.equal(elsewhere.length, 10);
    assert.ok(elsewhere.every((r) => r.narrative_id === OTHER));
  });

  it("finds a weak hit elsewhere when the focus narrative is the crowd", () => {
    // The same trap the other way round: a long narrative about the very thing
    // searched for would fill every arm, and leave "elsewhere" empty.
    const db = setup();
    addChunks(db, FOCUS, 1200, LOUD, 0.95);
    addChunks(db, OTHER, 1, () => "a passing note about the migration", 0.5);
    const { elsewhere } = searchAround(db, QUERY, "migration", 10, FOCUS);
    assert.deepEqual(elsewhere.map((r) => [r.narrative_id, r.seq]), [[OTHER, 1]]);
  });

  it("does so on meaning alone, where only the vector index can find it", () => {
    const db = setup();
    addChunks(db, FOCUS, 1200, (i) => `unrelated wording ${i}`, 0.95);
    addChunks(db, OTHER, 1, () => "something said in other words entirely", 0.9);
    const { elsewhere } = searchAround(db, QUERY, "migration", 10, FOCUS);
    assert.deepEqual(elsewhere.map((r) => r.narrative_id), [OTHER]);
  });

  it("keeps elsewhere to the focus narrative's brane, unless told which", () => {
    const db = setup();
    for (const nid of [FOCUS, OTHER, FOREIGN]) addChunks(db, nid, 1, LOUD, 0.9);
    const nids = (branes?: string[]) =>
      searchAround(db, QUERY, "migration", 10, FOCUS, branes).elsewhere.map((r) => r.narrative_id);
    assert.deepEqual(nids(), [OTHER]);
    assert.deepEqual(nids(["brane-chatgpt"]), [FOREIGN]);
  });
});

describe("hitEvents", () => {
  it("says when a hit was said and by whom", () => {
    const db = setup();
    const ev = appendEvent(db, FOCUS, "human_signal", { content: "hello", source: "web" });
    const got = hitEvents(db, [{ narrative_id: FOCUS, seq: ev.seq }, { narrative_id: FOCUS, seq: 999 }]);
    assert.equal(got.size, 1);
    const hit = got.get(`${FOCUS}:${ev.seq}`)!;
    assert.deepEqual([hit.type, hit.source, hit.time], ["human_signal", "web", ev.time]);
  });
});

describe("catchUpNarrative", () => {
  const embed = async (texts: string[]) => texts.map(() => near(0.9, 1));

  it("makes a message said a moment ago findable, and only embeds it once", async () => {
    const db = setup();
    const { seq } = appendEvent(db, FOCUS, "narration", { content: "the migration is done" });
    assert.equal(searchAround(db, QUERY, "migration", 10, FOCUS).here.length, 0);
    let calls = 0;
    const counted = (t: string[]) => (calls++, embed(t));
    await catchUpNarrative(db, FOCUS, counted);
    assert.equal(calls, 1);
    assert.deepEqual(searchAround(db, QUERY, "migration", 10, FOCUS).here.map((r) => r.seq), [seq]);
    assert.equal(getLastIndexedSeq(db, FOCUS), seq);
    assert.equal(await catchUpNarrative(db, FOCUS, counted), 0);
    assert.equal(calls, 1);
  });

  it("stops a long backlog at the budget, and keeps what it did", async () => {
    // The search is waiting, and its own query is next in the same queue.
    const db = setup();
    for (let i = 0; i < 40; i++) appendEvent(db, FOCUS, "narration", { content: `note ${i}` });
    const sizes: number[] = [];
    const slow = async (t: string[]) => {
      sizes.push(t.length);
      await new Promise((r) => setTimeout(r, 30));
      return embed(t);
    };
    const first = await catchUpNarrative(db, FOCUS, slow, 50);
    assert.ok(first > 0 && first < 40, String(first));
    assert.ok(Math.max(...sizes) <= 4);
    assert.equal(getLastIndexedSeq(db, FOCUS), first);
    // With time enough, the next search picks up where that one stopped.
    assert.equal(await catchUpNarrative(db, FOCUS, embed, 5000), 40 - first);
  });

  it("can try again after a failure", async () => {
    const db = setup();
    appendEvent(db, FOCUS, "narration", { content: "note" });
    await assert.rejects(catchUpNarrative(db, FOCUS, async () => { throw new Error("no model"); }));
    assert.equal(await catchUpNarrative(db, FOCUS, embed), 1);
  });
});

describe("embedInSlices", () => {
  it("lets a query in between slices, and keeps the vectors in order", async () => {
    // The worker's queue, in miniature: requests are served in arrival order.
    const served: string[] = [];
    let tail = Promise.resolve();
    const queue = (texts: string[]) => {
      const mine = tail.then(async () => {
        served.push(texts.length === 1 ? texts[0] : `slice of ${texts.length}`);
        await new Promise((r) => setImmediate(r));
        return texts.map((t) => Float32Array.of(Number(t)));
      });
      tail = mine.then(() => {});
      return mine;
    };
    const batch = embedInSlices(Array.from({ length: 20 }, (_, i) => String(i)), queue);
    await Promise.all([batch, queue(["99"])]);
    assert.deepEqual(served, ["slice of 8", "99", "slice of 8", "slice of 4"]);
    assert.deepEqual((await batch).map((v) => v[0]), Array.from({ length: 20 }, (_, i) => i));
  });
});
