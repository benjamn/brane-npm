/**
 * An organelle import never mints a live source. A human's imported signal
 * is prefixed `organelle:`, so a sender of `web` in the import file cannot
 * come out as the operator's voice (src/absorb/organelle.ts).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { importedSignalSource } from "../absorb/organelle.js";

describe("importedSignalSource", () => {
  it("prefixes a human's sender, so `web` in a file is not the app's `web`", () => {
    assert.equal(importedSignalSource("human_signal", "web", "organelle:operator"), "organelle:web");
    assert.equal(importedSignalSource("human_signal", "local", "organelle:operator"), "organelle:local");
  });

  it("falls back to the import's own source when the file names no sender", () => {
    assert.equal(importedSignalSource("human_signal", null, "organelle:ben"), "organelle:ben");
    assert.equal(importedSignalSource("human_signal", "", "organelle:ben"), "organelle:ben");
  });

  it("keeps an agent's sender, the narrative id that sent it", () => {
    assert.equal(importedSignalSource("agent_signal", "claude-abcd1234", "organelle:ben"), "claude-abcd1234");
  });
});

// Reads source, which an installed package does not ship (`brane doctor`).
const organelleSource = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "absorb", "organelle.ts");

describe("both organelle import paths use it", { skip: existsSync(organelleSource) ? false : "src not shipped" }, () => {
  it("the first import and the append on re-import", () => {
    const src = readFileSync(organelleSource, "utf8");
    assert.equal((src.match(/importedSignalSource\(type, evt\.sender, source\)/g) ?? []).length, 2);
    assert.doesNotMatch(src, /evt\.sender \|\| source/);
  });
});
