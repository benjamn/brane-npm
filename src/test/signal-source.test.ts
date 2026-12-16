/**
 * Who a human_signal is from (src/daemon/signal-source.ts): decided by the
 * token's kind, never by a `source` the request names, and refused to an
 * agent's token and to this account's tokenless shell.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_SIGNAL_REFUSAL, LOCAL_SIGNAL_REFUSAL, signalEventFields, signalStanding } from "../daemon/signal-source.js";

describe("signalStanding", () => {
  it("stamps a device's signal as the app's", () => {
    assert.deepEqual(signalStanding({ kind: "device" }), { source: "web" });
  });

  it("refuses this account's shell, which every agent can reach without its token", () => {
    const standing = signalStanding({ kind: "local" });
    assert.deepEqual(standing, { refused: LOCAL_SIGNAL_REFUSAL });
    assert.match(LOCAL_SIGNAL_REFUSAL, /device/);
  });

  it("refuses an agent's token, pointing it at narrate", () => {
    const standing = signalStanding({ kind: "agent" });
    assert.deepEqual(standing, { refused: AGENT_SIGNAL_REFUSAL });
    assert.match(AGENT_SIGNAL_REFUSAL, /narrate/);
  });
});

describe("signalEventFields", () => {
  it("ignores a source the request names", () => {
    const fields = signalEventFields({ source: "web" }, { content: "hi", source: "claude-abcd1234", re: [3] } as never);
    assert.deepEqual(fields, { content: "hi", source: "web", re: [3] });
  });

  it("records the proof the gate let the sender through on, in meta, and nothing when there was none", () => {
    const proof = { by: "cred-1", method: "webauthn", at: 1_700_000_000_000 };
    assert.deepEqual(signalEventFields({ source: "web" }, { content: "go" }, undefined, proof), {
      content: "go",
      source: "web",
      re: undefined,
      meta: { verified: proof },
    });
    // The gate is off, or the device was never gated: no meta at all, never
    // an empty one.
    assert.equal("meta" in signalEventFields({ source: "web" }, { content: "go" }, undefined, null), false);
    assert.equal("meta" in signalEventFields({ source: "web" }, { content: "go" }), false);
  });

  it("carries stored payload paths, and nothing else from the request", () => {
    const fields = signalEventFields(
      { source: "web" },
      { content: "see attached", type: "human_signal", meta: { forged: true } } as never,
      ["claude-abcd1234/1_0.png"],
    );
    assert.deepEqual(fields, { content: "see attached", source: "web", re: undefined, payloads: ["claude-abcd1234/1_0.png"] });
  });
});

// Reads source, which an installed package does not ship (`brane doctor`).
const serverSource = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "daemon", "server.ts");

describe("every live human_signal append asks signalStanding first", { skip: existsSync(serverSource) ? false : "src not shipped" }, () => {
  it("on both ways in, so dropping the check from either handler fails here", () => {
    const lines = readFileSync(serverSource, "utf8").split("\n");
    const appends = lines.flatMap((line, i) => (/appendEvent\(db, [^,]+, "human_signal"/.test(line) ? [i] : []));
    assert.equal(appends.length, 2, "the HTTP route and the control socket");
    for (const at of appends) {
      const handler = lines.slice(Math.max(0, at - 30), at).join("\n");
      assert.match(handler, /const standing = signalStanding\(/, `server.ts:${at + 1} appends a human_signal without asking signalStanding`);
      assert.match(handler, /"refused" in standing/, `server.ts:${at + 1} never checks the refusal`);
      const call = lines.slice(at - 3, at + 1).join("\n");
      assert.match(call, /signalEventFields\(standing,/, `server.ts:${at + 1} takes its fields from somewhere other than signalEventFields(standing, …)`);
    }
  });
});
