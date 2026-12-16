import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fromMarkdown } from "mdast-util-from-markdown";
import { applySuggestion, mergeProtocolRecency, noteProtocolUse, parseProtocolRecency, RECENCY_CAP, slashTokenAt, suggestProtocols, type CatalogEntry } from "../shared/protocol-suggest.js";
import { linkedProtocols, protocolLinks } from "../shared/markdown-protocols.js";

// The composer's `/` typeahead answers every keystroke from the catalog the
// screen already holds. These pin what counts as a `/command` being typed, how
// dotted segments match, and that the order follows read_protocol's search
// order (fold, home, brane).

/** `|` marks the caret. */
function at(s: string) {
  const caret = s.indexOf("|");
  return slashTokenAt(s.replace("|", ""), caret);
}

const CATALOG: CatalogEntry[] = [
  { name: "LIVE_loop", from: "brane", layers: [{ from: "brane" }] },
  { name: "prelude", from: "brane", layers: [{ from: "brane" }] },
  { name: "scribe", from: "brane", layers: [{ from: "brane" }] },
  { name: "summarize", from: "home", layers: [{ from: "home" }, { from: "brane" }], description: "mine" },
  { name: "review", from: "fold", layers: [{ from: "fold" }, { from: "brane" }] },
  { name: "ramify", from: "brane", layers: [{ from: "brane" }] },
  { name: "release", from: "fold", layers: [{ from: "fold" }] },
  { name: "reviewer.draft", from: "brane", layers: [{ from: "brane" }] },
  { name: "help", from: "brane", layers: [{ from: "brane" }] },
];

const commands = (q: string, cat: CatalogEntry[] = CATALOG) => suggestProtocols(q, cat).map((s) => s.command);

describe("slashTokenAt", () => {
  it("finds a command at the start, after a space, and with nothing typed yet", () => {
    assert.deepEqual(at("/rev|"), { start: 0, end: 4, query: "rev" });
    assert.deepEqual(at("please /b.s|"), { start: 7, end: 11, query: "b.s" });
    assert.deepEqual(at("/|"), { start: 0, end: 1, query: "" });
    assert.deepEqual(at("(/ram|)"), { start: 1, end: 5, query: "ram" });
  });

  it("covers the whole word when the caret is inside it", () => {
    assert.deepEqual(at("/re|view now"), { start: 0, end: 7, query: "re" });
  });

  it("leaves paths, and/or, dates and finished words alone", () => {
    assert.equal(at("src/sha|"), null);
    assert.equal(at("and/o|"), null);
    assert.equal(at("/tmp/fo|"), null);
    assert.equal(at("12/2|"), null);
    assert.equal(at("/2026|"), null);
    assert.equal(at("/review |"), null);
    assert.equal(at("no slash|"), null);
    assert.equal(at("|"), null);
  });
});

describe("suggestProtocols", () => {
  it("offers every bare name but prelude for a lone slash, /help first, then fold, home, brane", () => {
    assert.deepEqual(commands(""), ["help", "release", "review", "summarize", "LIVE_loop", "ramify", "reviewer.draft", "scribe"]);
  });

  it("pins /help only for a lone slash, and only when it exists", () => {
    assert.deepEqual(commands("h"), ["help"]);
    assert.deepEqual(commands("", [{ name: "ramify" }, { name: "idle" }]), ["idle", "ramify"]);
  });

  it("matches a prefix without case, then later words of a name", () => {
    assert.deepEqual(commands("re"), ["release", "review", "reviewer.draft"]);
    assert.deepEqual(commands("live"), ["LIVE_loop"]);
    assert.deepEqual(commands("loop"), ["LIVE_loop"]);
    assert.deepEqual(commands("draft"), ["reviewer.draft"]);
    // A whole-name prefix outranks a later word, whatever the namespace.
    assert.deepEqual(commands("s"), ["summarize", "scribe"]);
  });

  it("matches dotted queries segment by segment, qualified names included", () => {
    assert.deepEqual(commands("b.s"), ["brane.scribe", "brane.summarize"]);
    assert.deepEqual(commands("h.s"), ["home.summarize"]);
    assert.deepEqual(commands("f."), ["fold.release", "fold.review"]);
    assert.deepEqual(commands("r.d"), ["reviewer.draft"]);
    // The fold's own /review shadows brane's, so it sorts after the unshadowed one.
    assert.deepEqual(commands("brane.rev"), ["brane.reviewer.draft", "brane.review"]);
    assert.deepEqual(commands("b.p"), []);
  });

  it("marks a built-in that a local file shadows, and only that one", () => {
    const s = suggestProtocols("b.", CATALOG);
    const flag = (c: string) => s.find((x) => x.command === c)?.shadowed;
    assert.equal(flag("brane.review"), true);
    assert.equal(flag("brane.summarize"), true);
    assert.equal(flag("brane.scribe"), false);
  });

  it("puts the in-force file before the built-in it shadows", () => {
    const cat: CatalogEntry[] = [{ name: "idle", from: "home", layers: [{ from: "home" }, { from: "brane" }] }];
    assert.deepEqual(
      suggestProtocols("i", cat).map((x) => [x.command, x.shadowed]),
      [["idle", false]],
    );
    // `/i.` matches nothing: `i` is no namespace's prefix. Spelled out:
    assert.deepEqual(
      [...suggestProtocols("h.i", cat), ...suggestProtocols("b.i", cat)].map((x) => [x.command, x.shadowed, x.description]),
      [["home.idle", false, undefined], ["brane.idle", true, undefined]],
    );
  });

  it("describes a shadowed built-in with nothing rather than the local file's description", () => {
    const s = suggestProtocols("summ", CATALOG).concat(suggestProtocols("b.summ", CATALOG), suggestProtocols("h.summ", CATALOG));
    assert.deepEqual(s.map((x) => [x.command, x.description]), [
      ["summarize", "mine"],
      ["brane.summarize", undefined],
      ["home.summarize", "mine"],
    ]);
  });

  it("treats a catalog without namespaces (an older daemon) as built-ins", () => {
    assert.deepEqual(commands("b.r", [{ name: "ramify" }]), ["brane.ramify"]);
    assert.deepEqual(commands("r", [{ name: "ramify" }]), ["ramify"]);
  });
});

describe("applySuggestion", () => {
  it("replaces the word and adds one space", () => {
    const text = "please /b.s now";
    const token = slashTokenAt(text, 11)!;
    assert.deepEqual(applySuggestion(text, token, "brane.scribe"), { text: "please /brane.scribe now", caret: 21 });
  });

  it("adds a space at the end of the text", () => {
    const token = slashTokenAt("/ram", 4)!;
    assert.deepEqual(applySuggestion("/ram", token, "ramify"), { text: "/ramify ", caret: 8 });
  });

  it("replaces the rest of a word the caret was inside", () => {
    const token = slashTokenAt("/re|view x".replace("|", ""), 3)!;
    assert.deepEqual(applySuggestion("/review x", token, "release"), { text: "/release x", caret: 9 });
  });
});

describe("recency on a lone slash", () => {
  it("orders by last use after /help, the never-used after them by precedence", () => {
    const recent = { scribe: 300, ramify: 200, help: 999 };
    assert.deepEqual(commands("", CATALOG).slice(0, 1), ["help"]);
    assert.deepEqual(suggestProtocols("", CATALOG, recent).map((s) => s.command),
      ["help", "scribe", "ramify", "release", "review", "summarize", "LIVE_loop", "reviewer.draft"]);
  });

  it("leaves typed queries in precedence order", () => {
    assert.deepEqual(suggestProtocols("r", CATALOG, { ramify: 300 }).map((s) => s.command), ["release", "review", "ramify", "reviewer.draft"]);
  });

  it("notes a qualified use under its bare name, drops non-documents, and forgets the oldest past the cap", () => {
    assert.deepEqual(noteProtocolUse({ idle: 1 }, ["brane.review", "scribe", "brane", "folds.other.x"], 5), { review: 5, scribe: 5, idle: 1 });
    const many = Object.fromEntries(Array.from({ length: RECENCY_CAP }, (_, i) => [`p${i}`, i + 1]));
    const next = noteProtocolUse(many, ["fresh"], 1000);
    assert.equal(Object.keys(next).length, RECENCY_CAP);
    assert.equal(next.fresh, 1000);
    assert.equal(next.p0, undefined);
  });

  it("merges two chats' copies so neither's use is lost (claude-ydj5jo2t:6, finding 1)", () => {
    // Chat B sent /scribe and wrote storage; chat A, mounted with the older
    // copy, then sends /ramify. A's write must start from storage, not its own copy.
    const stored = noteProtocolUse({ idle: 1 }, ["scribe"], 10);
    const chatA = { idle: 1 };
    assert.deepEqual(noteProtocolUse(mergeProtocolRecency(chatA, stored), ["ramify"], 20), { ramify: 20, scribe: 10, idle: 1 });
    // Each name keeps its later use, whichever side has it.
    assert.deepEqual(mergeProtocolRecency({ a: 5, b: 1 }, { a: 2, b: 9, c: 3 }), { b: 9, a: 5, c: 3 });
    // Nothing new returns the same object, so a refresh re-renders nothing.
    const same = { a: 5 };
    assert.equal(mergeProtocolRecency(same, { a: 5 }), same);
    assert.equal(mergeProtocolRecency(same, {}), same);
    // The cap holds across a merge.
    const many = Object.fromEntries(Array.from({ length: RECENCY_CAP }, (_, i) => [`p${i}`, i + 1]));
    const merged = mergeProtocolRecency(many, { fresh: 1000 });
    assert.equal(Object.keys(merged).length, RECENCY_CAP);
    assert.equal(merged.p0, undefined);
  });

  it("reads stored history leniently: anything malformed is no history", () => {
    assert.deepEqual(parseProtocolRecency({ review: 3, junk: "x", nan: Number.NaN }), { review: 3 });
    for (const bad of [null, 7, "s", [1, 2]]) assert.deepEqual(parseProtocolRecency(bad), {});
  });
});

describe("linkedProtocols", () => {
  const known = new Set(["ramify", "brane.review", "review"]);
  const used = (md: string) =>
    linkedProtocols(fromMarkdown(md, { mdastExtensions: [protocolLinks(known)] }));

  it("reads back exactly what the chat links: not code, not unknown names", () => {
    assert.deepEqual(used("/ramify then /brane.review, and /ramify again"), ["ramify", "brane.review"]);
    assert.deepEqual(used("`/ramify fix auth` and /nope and src/review"), []);
    // A code span that is exactly one command is a link in the chat, so it counts.
    assert.deepEqual(used("`/ramify`"), ["ramify"]);
    assert.deepEqual(used("```\n/ramify\n```"), []);
  });
});
