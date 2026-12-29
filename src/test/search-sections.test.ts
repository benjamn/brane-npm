import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { groupHits, layoutForMessage, orderHits } from "../shared/search-sections.js";
import type { Tab } from "../shared/view-url.js";

const hit = (narrative_id: string, seq: number, time?: number) => ({ narrative_id, seq, time });

describe("orderHits", () => {
  const hits = [hit("a", 5, 50), hit("a", 9, 90), hit("a", 1, 10)];
  it("keeps the daemon's ranking for relevance", () => {
    assert.deepEqual(orderHits(hits, "relevance"), hits);
  });
  it("puts the newest first for recency, without touching its input", () => {
    assert.deepEqual(orderHits(hits, "recent").map((h) => h.seq), [9, 5, 1]);
    assert.deepEqual(hits.map((h) => h.seq), [5, 9, 1]);
  });
  it("falls back to seq when an older daemon sends no times", () => {
    assert.deepEqual(orderHits([hit("a", 2), hit("a", 7)], "recent").map((h) => h.seq), [7, 2]);
  });
});

describe("groupHits", () => {
  it("stands each narrative where its first hit did", () => {
    const groups = groupHits([hit("b", 1), hit("a", 2), hit("b", 3)]);
    assert.deepEqual(groups.map((g) => [g.nid, g.hits.map((h) => h.seq)]), [["b", [1, 3]], ["a", [2]]]);
  });
});

describe("layoutForMessage", () => {
  const pins = (...t: Tab[]) => new Set<Tab>(t);
  it("brings the chat up when the remembered layout has none", () => {
    assert.equal(layoutForMessage("terminal", pins()), "chat");
    assert.equal(layoutForMessage("files", pins("terminal")), "chat");
  });
  it("leaves a layout that already shows it alone", () => {
    assert.equal(layoutForMessage("chat", pins()), "chat");
    assert.equal(layoutForMessage("terminal", pins("chat")), "terminal");
  });
});
