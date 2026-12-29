import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_FILE_SORT,
  FILE_SORT_KEYS,
  parseFileSort,
  serializeFileSort,
  sortEntries,
  tapFileSort,
  type FileSort,
} from "../shared/file-sort.js";

const dir = (name: string, mtime: number) => ({ name, is_dir: true, size: null, mtime });
const file = (name: string, size: number | null, mtime: number) => ({ name, is_dir: false, size, mtime });

const entries = [
  dir("docs", 50),
  dir("src", 200),
  file("a.ts", 10, 300),
  file("b.ts", 999, 100),
  file("c.gz", null, 0),
  file("d.ts", 10, 200),
];

const names = (key: FileSort["key"], d: FileSort["dir"]) => sortEntries(entries, { key, dir: d }).map((e) => e.name);

describe("sortEntries", () => {
  test("by name, folders lead in both directions", () => {
    assert.deepEqual(names("name", "asc"), ["docs", "src", "a.ts", "b.ts", "c.gz", "d.ts"]);
    assert.deepEqual(names("name", "desc"), ["src", "docs", "d.ts", "c.gz", "b.ts", "a.ts"]);
  });

  test("by size, folders stay A→Z on top, ties go A→Z, an unknown size goes last", () => {
    assert.deepEqual(names("size", "desc"), ["docs", "src", "b.ts", "a.ts", "d.ts", "c.gz"]);
    assert.deepEqual(names("size", "asc"), ["docs", "src", "a.ts", "d.ts", "b.ts", "c.gz"]);
  });

  test("by time, folders and files mix, and no date goes last", () => {
    assert.deepEqual(names("time", "desc"), ["a.ts", "d.ts", "src", "b.ts", "docs", "c.gz"]);
    assert.deepEqual(names("time", "asc"), ["docs", "b.ts", "d.ts", "src", "a.ts", "c.gz"]);
  });

  test("leaves its input alone", () => {
    const before = [...entries];
    sortEntries(entries, { key: "time", dir: "desc" });
    assert.deepEqual(entries, before);
  });
});

describe("tapFileSort", () => {
  test("a new key starts in its own first order; the same key flips", () => {
    const size = tapFileSort(DEFAULT_FILE_SORT, "size");
    assert.deepEqual(size, { key: "size", dir: "desc" });
    assert.deepEqual(tapFileSort(size, "size"), { key: "size", dir: "asc" });
    assert.deepEqual(tapFileSort(size, "name"), { key: "name", dir: "asc" });
    assert.deepEqual(tapFileSort(size, "time"), { key: "time", dir: "desc" });
  });
});

describe("the stored sort", () => {
  test("round-trips, and anything else is the default", () => {
    for (const key of FILE_SORT_KEYS) {
      for (const d of ["asc", "desc"] as const) {
        assert.deepEqual(parseFileSort(serializeFileSort({ key, dir: d })), { key, dir: d });
      }
    }
    for (const bad of [null, undefined, "", "name", "size:up", "kind:asc"]) {
      assert.deepEqual(parseFileSort(bad), DEFAULT_FILE_SORT);
    }
  });
});
