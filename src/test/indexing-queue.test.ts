import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type Database from "better-sqlite3";
import { createTestDb } from "./helpers.js";
import { appendEvent } from "../db/events.js";
import { getLastIndexedSeq, initMemorySchema } from "../memory/storage.js";
import { indexingQueue } from "../daemon/server.js";

// The passes and the catch-up before a search share one queue. Overlapping,
// they stored the same events twice: words counted double, cursor moved back.

const NID = "claude-queue001";
const OTHER = "claude-queue002";

/** An embedder that answers only when told to, so a test can hold a job open. */
function heldEmbedder() {
  const waiting: Array<() => void> = [];
  const batches: string[][] = [];
  return {
    batches,
    embed: (texts: string[]) => {
      batches.push(texts);
      return new Promise<Float32Array[]>((resolve) => {
        waiting.push(() => resolve(texts.map(() => { const v = new Float32Array(384); v[0] = 1; return v; })));
      });
    },
    /** Answer everything, now and to come, until `done` settles. */
    async drain(done: Promise<unknown>) {
      let settled = false;
      const end = done.finally(() => { settled = true; });
      while (!settled) {
        waiting.shift()?.();
        await new Promise((r) => setImmediate(r));
      }
      return end;
    },
  };
}

function setup() {
  const db = createTestDb();
  initMemorySchema(db);
  for (const id of [NID, OTHER]) {
    db.prepare(
      "INSERT INTO narratives (id, brane_id, agent_type, role, status, created_at) VALUES (?, 'brane-home', 'claude', 'worker', 'ended', 1)",
    ).run(id);
  }
  const held = heldEmbedder();
  const stop = new AbortController();
  return { db, held, stop, queue: indexingQueue(db, stop.signal, held.embed) };
}

const say = (db: Database.Database, nid: string, n: number) => {
  for (let i = 0; i < n; i++) appendEvent(db, nid, "narration", { content: `note ${i} from ${nid}` });
};
const settle = () => new Promise((r) => setTimeout(r, 10));

describe("indexingQueue", () => {
  it("holds a pass back until a catch-up is done, so nothing is indexed twice", async () => {
    const { db, held, queue } = setup();
    say(db, NID, 6);
    const caught = queue.catchUp(NID);
    const pass = queue.run(false);
    await settle();
    assert.equal(held.batches.length, 1, "the pass started beside the catch-up");
    await held.drain(Promise.all([caught, pass]));
    assert.deepEqual(held.batches.flat().sort(), Array.from({ length: 6 }, (_, i) => `note ${i} from ${NID}`));
    assert.equal(getLastIndexedSeq(db, NID), 6);
    const counts = db.prepare("SELECT DISTINCT narrative_count AS n FROM memory_content_df").all();
    assert.deepEqual(counts, [{ n: 1 }]);
  });

  it("lets a search go ahead while a pass is running", async () => {
    const { db, held, queue } = setup();
    say(db, NID, 1);
    const pass = queue.run(false);
    assert.equal(queue.passing(), true);
    // Resolves with the embedder still held: it waited on nothing.
    assert.equal(await queue.catchUp(NID), 0);
    await held.drain(pass);
    assert.equal(queue.passing(), false);
  });

  it("shares one catch-up between searches of the same narrative, and only those", async () => {
    const { db, held, queue } = setup();
    say(db, NID, 1);
    say(db, OTHER, 1);
    const [a, b] = [queue.catchUp(NID), queue.catchUp(NID)];
    assert.equal(await queue.catchUp(OTHER), 0);
    assert.equal(queue.passing(), false, "a tick would give way to a catch-up");
    assert.deepEqual(await held.drain(Promise.all([a, b])), [1, 1]);
    assert.equal(held.batches.length, 1);
  });

  it("frees the queue after a failure, and starts nothing once stopped", async () => {
    const { db, stop } = setup();
    say(db, NID, 1);
    let calls = 0;
    const queue = indexingQueue(db, stop.signal, async () => { calls++; throw new Error("no model"); });
    await assert.rejects(queue.catchUp(NID), /no model/);
    await assert.rejects(queue.catchUp(NID), /no model/);
    assert.equal(calls, 2);
    stop.abort();
    assert.equal(await queue.catchUp(NID), 0);
    assert.equal(calls, 2);
  });
});
