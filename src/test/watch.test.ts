import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type Database from "better-sqlite3";
import { createTestDb } from "./helpers.js";
import { applyMigrations } from "../db/schema.js";
import type { NarrativeEvent } from "../db/events.js";
import { readEvents } from "../db/events.js";
import { readToolUse, type ToolUseRow } from "../db/tool-uses.js";
import {
  armWatch,
  clipTail,
  formatElapsed,
  readWatch,
  runningWatches,
  validateArm,
  watchEventText,
  watchToolUseKey,
  validateExcerpt,
  DEFAULT_WATCH_TIMEOUT_MS,
  EXCERPT_LINES,
  EXCERPT_LINE_CHARS,
  looksLikeError,
  MAX_WATCH_TAIL_BYTES,
  MAX_WATCH_TIMEOUT_MS,
  resumableWatches,
  WAKE_LINES,
  WATCH_DEADLINE_GRACE_MS,
  type WatchRow,
} from "../db/watches.js";
import { WatchHub, parseWatchId, WATCH_DEVICE_REFUSAL, type WatchCaller } from "../daemon/watch-routes.js";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OutputTail, WakeQueue, displayLine, formatWatchListing, parseTimeout, parseWatchArgv, renderWatchLog, spawnGuardian } from "../commands/watch.js";
import { bypassesCittyHelp } from "../cli-args.js";
import { startMcpListen, wakeListenWaiters, whoamiResult, type McpBridgeClient } from "../daemon/server.js";

// `brane watch` (docs/watch.md). These pin who may arm, list and stop a
// watch, that its secret works for its own watch only and only while it
// runs, that its end is one `watch` event that wakes its narrative (and
// is never scanned for mentions), that the daemon ends a watch whose
// process went quiet, and the CLI's own parsing. In-memory database only.

const T0 = 1_800_000_000_000;
const AGENT = "claude-watch001";
const OTHER = "claude-other001";

function setup(opts: { now?: () => number; enabled?: boolean; maxRunning?: number; lostGraceMs?: number } = {}) {
  const db = createTestDb();
  for (const id of [AGENT, OTHER]) {
    db.prepare(
      `INSERT INTO narratives (id, brane_id, fold_path, agent_type, role, created_at, status)
       VALUES (?, 'brane-test', '/work/fold', 'claude', 'worker', 0, 'active')`,
    ).run(id);
  }
  const pushed: ToolUseRow[] = [];
  const announced: Array<{ nid: string; event: NarrativeEvent; source: string }> = [];
  const hub = new WatchHub(db, {
    pushToolUse: (row) => pushed.push(row),
    announce: (nid, event, source) => announced.push({ nid, event, source }),
    logDir: "/home/u/.brane/watches",
    enabled: () => opts.enabled ?? true,
    maxRunning: () => opts.maxRunning ?? 8,
    ...(opts.lostGraceMs !== undefined ? { lostGraceMs: opts.lostGraceMs } : {}),
    now: opts.now ?? (() => T0),
  });
  return { db, hub, pushed, announced };
}

const agent: WatchCaller = { kind: "agent", ownerNid: AGENT };
const other: WatchCaller = { kind: "agent", ownerNid: OTHER };
const shell: WatchCaller = { kind: "local" };
const device: WatchCaller = { kind: "device" };

function arm(hub: WatchHub, caller: WatchCaller = agent, body: Record<string, unknown> = {}) {
  const answer = hub.arm(caller, { command: ["gh", "run", "watch", "1234"], label: "ci", ...body });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body as { id: number; secret: string; narrative: string; log: string; timeout_ms: number };
}

function eventsOf(db: Database.Database, nid: string): NarrativeEvent[] {
  return readEvents(db, nid, { after: 0 });
}

describe("validateArm", () => {
  it("wants a non-empty argv of strings", () => {
    for (const command of [undefined, [], "gh run watch", [1, 2], [""]]) {
      assert.ok("error" in validateArm({ command }), JSON.stringify(command));
    }
    assert.deepEqual(validateArm({ command: ["true"] }), {
      command: ["true"],
      label: null,
      until: null,
      fail: null,
      timeoutMs: DEFAULT_WATCH_TIMEOUT_MS,
      ongoing: false,
    });
    const ongoing = validateArm({ command: ["x"], ongoing: true }) as { timeoutMs: number; ongoing: boolean };
    assert.deepEqual([ongoing.ongoing, ongoing.timeoutMs], [true, MAX_WATCH_TIMEOUT_MS]);
    assert.ok("error" in validateArm({ command: ["x"], ongoing: "yes" }));
  });

  it("checks the regex, the timeout and the label", () => {
    assert.ok("error" in validateArm({ command: ["x"], until: "(" }));
    assert.ok("error" in validateArm({ command: ["x"], fail: "(" }));
    assert.ok("error" in validateArm({ command: ["x"], fail: "" }));
    assert.equal((validateArm({ command: ["x"], fail: "FAIL|✗" }) as { fail: string }).fail, "FAIL|✗");
    assert.ok("error" in validateArm({ command: ["x"], timeoutMs: 0 }));
    assert.ok("error" in validateArm({ command: ["x"], timeoutMs: 1.5 }));
    assert.ok("error" in validateArm({ command: ["x"], timeoutMs: 8 * 24 * 3600 * 1000 }));
    assert.ok("error" in validateArm({ command: ["x"], label: "x".repeat(61) }));
    const ok = validateArm({ command: ["x"], label: "  ci\nrun ", timeoutMs: 1000 });
    assert.ok(!("error" in ok));
    assert.equal(ok.label, "ci run");
  });
});

describe("arming: whose narrative a watch lands in", () => {
  it("an agent's watch lands in its own narrative", () => {
    const { db, hub, pushed } = setup();
    const armed = arm(hub);
    assert.equal(armed.narrative, AGENT);
    assert.equal(armed.log, `/home/u/.brane/watches/${armed.id}.log`);
    assert.equal(armed.timeout_ms, DEFAULT_WATCH_TIMEOUT_MS);
    const row = readWatch(db, armed.id)!;
    assert.equal(row.armed_by, AGENT);
    assert.equal(row.deadline_at, T0 + DEFAULT_WATCH_TIMEOUT_MS);
    // The secret is never stored, only its hash.
    assert.notEqual(row.secret_hash, armed.secret);
    // Its row is a pending tool call, and nothing is in the narrative yet.
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].status, "pending");
    assert.equal(pushed[0].source, "watch");
    assert.equal(pushed[0].name, "watch (ci)");
    assert.equal(JSON.parse(pushed[0].input!).command, "gh run watch 1234");
    assert.equal(eventsOf(db, AGENT).length, 0);
    hub.close();
  });

  it("an agent may say self or its own nid, and nothing else", () => {
    const { hub } = setup();
    assert.equal(hub.arm(agent, { command: ["true"], into: "self" }).status, 200);
    assert.equal(hub.arm(agent, { command: ["true"], into: AGENT }).status, 200);
    const refused = hub.arm(agent, { command: ["true"], into: OTHER });
    assert.equal(refused.status, 403);
    assert.match((refused.body as { error: string }).error, /own narrative/);
    hub.close();
  });

  it("the shell must name the narrative, which must exist", () => {
    const { db, hub } = setup();
    assert.equal(hub.arm(shell, { command: ["true"] }).status, 400);
    assert.equal(hub.arm(shell, { command: ["true"], into: "claude-nosuch00" }).status, 404);
    const armed = arm(hub, shell, { into: OTHER });
    assert.equal(armed.narrative, OTHER);
    assert.equal(readWatch(db, armed.id)!.armed_by, "operator");
    hub.close();
  });

  it("a device is refused, and so is everyone while watch.enabled is false", () => {
    const { hub } = setup();
    assert.deepEqual(hub.arm(device, { command: ["true"], into: AGENT }), { status: 403, body: { error: WATCH_DEVICE_REFUSAL } });
    assert.equal(hub.list(device).status, 403);
    assert.equal(hub.stop(device, 1).status, 403);
    hub.close();
    const off = setup({ enabled: false });
    assert.equal(off.hub.arm(agent, { command: ["true"] }).status, 403);
    off.hub.close();
  });

  it("caps the watches running at once in one narrative", () => {
    const { hub } = setup({ maxRunning: 2 });
    arm(hub);
    arm(hub);
    assert.equal(hub.arm(agent, { command: ["true"] }).status, 429);
    // Another narrative has its own budget.
    assert.equal(hub.arm(other, { command: ["true"] }).status, 200);
    hub.close();
  });
});

describe("the watch's process: output, end, and its secret", () => {
  it("output replaces the row's tail, bounded", () => {
    const { db, hub } = setup();
    const { id, secret } = arm(hub);
    assert.equal(hub.output(id, secret, { tail: "one\ntwo" }).status, 200);
    assert.equal(readToolUse(db, AGENT, watchToolUseKey(id))!.output, "one\ntwo");
    hub.output(id, secret, { tail: "x\n".repeat(MAX_WATCH_TAIL_BYTES) });
    assert.ok(Buffer.byteLength(readToolUse(db, AGENT, watchToolUseKey(id))!.output!) <= MAX_WATCH_TAIL_BYTES);
    assert.equal(hub.output(id, secret, { tail: 3 }).status, 400);
    hub.close();
  });

  it("the end is one watch event, from the watch, that wakes the narrative", () => {
    let now = T0;
    const { db, hub, announced } = setup({ now: () => now });
    const { id, secret } = arm(hub);
    now = T0 + 12 * 60_000 + 3_000;
    const answer = hub.report(id, secret, { end: "exit", exit_code: 1, last_line: "FAIL test/x", tail: "a\nFAIL test/x" });
    assert.equal(answer.status, 200);
    const events = eventsOf(db, AGENT);
    assert.equal(events.length, 1);
    const [event] = events;
    assert.equal(event.type, "watch");
    // Not the agent's own source, so it is an arrival; not the operator's.
    assert.equal(event.source, `watch:${id}`);
    assert.equal(event.content, `watch ${id} (ci) exited 1 after 12m 3s: \`FAIL test/x\` · more: \`brane watch log ${id}\``);
    assert.deepEqual(announced.map((a) => [a.nid, a.event.seq, a.source]), [[AGENT, event.seq, `watch:${id}`]]);
    const row = readToolUse(db, AGENT, watchToolUseKey(id))!;
    assert.equal(row.status, "failed");
    assert.equal(row.duration_ms, 12 * 60_000 + 3_000);
    assert.equal(row.output, "a\nFAIL test/x");
    assert.equal(readWatch(db, id)!.event_seq, event.seq);
    hub.close();
  });

  it("the secret dies with the watch, and opens no other watch", () => {
    const { hub } = setup();
    const a = arm(hub);
    const b = arm(hub);
    assert.equal(hub.output(b.id, a.secret, { tail: "x" }).status, 403);
    assert.equal(hub.report(a.id, b.secret, { end: "exit", exit_code: 0 }).status, 403);
    assert.equal(hub.report(a.id, a.secret, { end: "exit", exit_code: 0 }).status, 200);
    // Its own process, late: told it has ended, not refused as a stranger.
    const late = hub.output(a.id, a.secret, { tail: "x" });
    assert.equal(late.status, 410);
    assert.deepEqual(late.body, { ended: true, end: "exit", by: null });
    assert.equal(hub.report(a.id, a.secret, { end: "exit", exit_code: 0 }).status, 410);
    hub.close();
  });

  it("a process may not report that it was stopped, or an end it made up", () => {
    const { hub } = setup();
    const { id, secret } = arm(hub);
    assert.equal(hub.report(id, secret, { end: "stopped" }).status, 400);
    assert.equal(hub.report(id, secret, { end: "exploded" }).status, 400);
    hub.close();
  });

  it("an end's text is never scanned for mentions: announce is all it gets", () => {
    const { db, hub, announced } = setup();
    const { id, secret } = arm(hub);
    hub.report(id, secret, { end: "until", last_line: `ping @${OTHER} and [x](http://e.test) \`code\`` });
    const [event] = eventsOf(db, AGENT);
    // Quoted as code, so the app renders no link and no image from it.
    assert.equal(event.content, `watch ${id} (ci) matched --until after 0ms: \`\` ping @${OTHER} and [x](http://e.test) \`code\` \`\` · more: \`brane watch log ${id}\``);
    assert.equal(announced.length, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM mentions").get() as { n: number }).n, 0);
    hub.close();
  });
});

// A watch's process presents its secret and no token, and on a daemon without
// daemon.sock it comes over loopback TCP, where a request that reached the
// bearer check would be a 401 and the watch would be reported as timed out.
// Starting a daemon here would reach for Tailscale and tmux on every
// `brane doctor`, so this reads the source.
const serverSource = fileURLToPath(new URL("../../src/daemon/server.ts", import.meta.url));
describe("the routes a watch's process calls", { skip: existsSync(serverSource) ? false : "src not shipped" }, () => {
  it("are answered on the secret, over loopback only, before the bearer check", () => {
    const source = readFileSync(serverSource, "utf8");
    const start = source.indexOf("const requestHandler = ");
    const bearer = source.indexOf("const auth = authenticate(presented, req)", start);
    assert.ok(start !== -1 && bearer !== -1, "found the request handler and its bearer check");
    const before = source.slice(start, bearer);
    const routes = before.indexOf("(output|wake|finish|hold)$/");
    assert.notEqual(routes, -1, "the four routes come before the bearer check");
    const block = before.slice(routes);
    const loopback = block.indexOf("if (!isLoopbackRequest(req))");
    assert.notEqual(loopback, -1, "they check for loopback");
    for (const call of ["watches.hold(", "watches.output(", "watches.wake(", "watches.report("]) {
      assert.ok(block.indexOf(call) > loopback, `${call}…) comes after the loopback check`);
    }
  });
});

describe("the excerpt a watch's process sends", () => {
  it("lands in the event's words and its meta, numbered", () => {
    const { db, hub } = setup();
    const { id, secret } = arm(hub);
    const answer = hub.report(id, secret, {
      end: "exit",
      exit_code: 1,
      last_line: "FAIL x",
      excerpt: { lines: [{ n: 41, text: "FAIL x" }], first_error: { n: 7, text: "error: nope" } },
    });
    assert.equal(answer.status, 200);
    const event = eventsOf(db, AGENT).find((e) => e.type === "watch")!;
    assert.equal(event.content, `watch ${id} (ci) exited 1 after 0ms\n\`\`\`\n 7: error: nope\n    …\n41: FAIL x\n\`\`\`\nmore: \`brane watch log ${id}\``);
    const meta = event.meta as { watch: { lines: unknown } };
    assert.deepEqual(meta.watch.lines, [
      { n: 7, text: "error: nope" },
      { n: 41, text: "FAIL x" },
    ]);
    hub.close();
  });

  it("is cut to its bounds, and a malformed one costs the watch nothing", () => {
    assert.equal(validateExcerpt(null), null);
    assert.equal(validateExcerpt({ lines: [] }), null);
    assert.equal(validateExcerpt({ lines: [{ n: 0, text: "x" }] }), null);
    assert.equal(validateExcerpt({ lines: [{ n: 1, text: 5 }] }), null);
    const many = { lines: Array.from({ length: 9 }, (_, i) => ({ n: i + 1, text: "y".repeat(500), repeat: 1 })) };
    const kept = validateExcerpt(many)!;
    assert.equal(kept.lines.length, EXCERPT_LINES);
    assert.equal(kept.lines[0].n, 5);
    assert.equal(kept.lines[0].text, `${"y".repeat(EXCERPT_LINE_CHARS)}…`);
    assert.equal(kept.lines[0].repeat, undefined);

    const { db, hub } = setup();
    const { id, secret } = arm(hub);
    assert.equal(hub.report(id, secret, { end: "exit", exit_code: 1, last_line: "boom", excerpt: "garbage" }).status, 200);
    assert.equal(eventsOf(db, AGENT).find((e) => e.type === "watch")!.content, `watch ${id} (ci) exited 1 after 0ms: \`boom\` · more: \`brane watch log ${id}\``);
    hub.close();
  });

  // The lines from review (claude-vim63yig:25): a suite's own passing
  // tests, named after errors, must never be quoted as its failure.
  const errorLines: Array<[string, boolean]> = [
    ["error[E0308]: mismatched types", true],
    ["FAILED tests/a.rs", true],
    ["FAIL src/app.test.ts", true],
    ["thread 'main' panicked at src/main.rs:2:5", true],
    ["Traceback (most recent call last):", true],
    ["fatal: not a git repository", true],
    ["1 failed", true],
    ["AssertionError [ERR_ASSERTION]: x", true],
    ["TypeError: undefined is not a function", true],
    ["✖ quoted lines (3ms)", true],
    ["  ✗ renders", true],
    ["not ok 3 - foo", true],
    ["npm ERR! code ELIFECYCLE", true],
    ["Segmentation fault (core dumped)", true],
    ["test result: ok. 5 passed; 0 failed; 0 ignored", false],
    ["no errors", false],
    ["0 errors, 2 warnings", false],
    ["error_handling.rs ... ok", false],
    ["compiling", false],
    ["  ✔ MCP tool errors use sendToolError (1.2ms)", false],
    ["✓ fails over to the backup", false],
    ["ok 12 - reports an error on bad input", false],
    ["PASS src/errors.test.ts", false],
    ["test parse::rejects_error_input ... ok", false],
    ["ℹ fail 0", false],
    ["errors: 0", false],
    ["Failed: 0, Passed: 12", false],
    ["Downloaded error-chain v0.12", false],
    // From the second review (claude-vim63yig:34): other runners' passes,
    // and numbers that are not zero counts.
    ["=== RUN   TestParseError", false],
    ["--- PASS: TestParseError (0.00s)", false],
    ["tests/test-error.py::test_x PASSED   [ 50%]", false],
    ["tests/test_errors.py::test_y PASSED", false],
    ["--- FAIL: TestParseError (0.01s)", true],
    ["test foo failed 0.5s", true],
    ["error: 0 is not a valid id", true],
    ["errors: 0; warnings: 2", false],
  ];
  for (const [line, want] of errorLines) {
    it(`${want ? "an error" : "not an error"}: ${line}`, () => assert.equal(looksLikeError(line), want));
  }

  it("a failed watch's row shows its end in one line, never the fenced block", () => {
    const { pushed, hub } = setup();
    const { id, secret } = arm(hub);
    hub.report(id, secret, { end: "exit", exit_code: 1, last_line: "FAIL x", excerpt: { lines: [{ n: 4, text: "FAIL x" }] } });
    const row = pushed.at(-1)!;
    assert.equal(row.error, `watch ${id} (ci) exited 1 after 0ms: \`FAIL x\``);
    hub.close();
  });

  it("the meta says where the log stopped, when a quoted line is past it", () => {
    const { db, hub } = setup();
    const { id, secret } = arm(hub);
    hub.report(id, secret, { end: "exit", exit_code: 1, excerpt: { lines: [{ n: 9, text: "FAIL" }], log_stopped_at: 5 } });
    const meta = eventsOf(db, AGENT).find((e) => e.type === "watch")!.meta as { watch: Record<string, unknown> };
    assert.equal(meta.watch.log_stopped_at, 5);
    hub.close();
  });
});

describe("--fail", () => {
  it("is armed, listed, and shown in the row's input", () => {
    const { hub, pushed } = setup();
    const { id } = arm(hub, agent, { until: "passed", fail: "FAIL|✗" });
    const listed = (hub.list(agent).body as { running: Array<Record<string, unknown>> }).running.find((w) => w.id === id)!;
    assert.equal(listed.fail, "FAIL|✗");
    assert.equal(listed.until, "passed");
    assert.equal(JSON.parse(pushed.at(-1)!.input!).fail, "FAIL|✗");
    assert.equal(hub.arm(agent, { command: ["x"], fail: "(" }).status, 400);
    hub.close();
  });

  it("a match ends the watch failed: a red row, the quote with the matched line first, and its end in meta", () => {
    const { db, hub, pushed } = setup();
    const { id, secret } = arm(hub, agent, { fail: "FAIL" });
    const answer = hub.report(id, secret, {
      end: "fail",
      last_line: "FAIL tests/x.rs",
      excerpt: { lines: [{ n: 40, text: "running 3 tests" }, { n: 42, text: "FAIL tests/x.rs" }], first_error: { n: 42, text: "FAIL tests/x.rs" } },
    });
    assert.equal(answer.status, 200);
    const event = eventsOf(db, AGENT).find((e) => e.type === "watch")!;
    assert.equal(
      event.content,
      `watch ${id} (ci) matched --fail after 0ms\n\`\`\`\n40: running 3 tests\n42: FAIL tests/x.rs\n\`\`\`\nmore: \`brane watch log ${id}\``,
    );
    assert.equal((event.meta as { watch: { end: string } }).watch.end, "fail");
    const row = pushed.at(-1)!;
    assert.equal(row.status, "failed");
    assert.equal(row.error, `watch ${id} (ci) matched --fail after 0ms: \`FAIL tests/x.rs\``);
    hub.close();
  });

  it("a fail end needs a watch armed with --fail", () => {
    const { hub } = setup();
    const { id, secret } = arm(hub);
    assert.equal(hub.report(id, secret, { end: "fail", last_line: "x" }).status, 400);
    hub.close();
  });
});

describe("an older database", () => {
  it("gains the fail_re column", () => {
    const db = createTestDb();
    db.exec("ALTER TABLE watches DROP COLUMN fail_re");
    assert.ok(!(db.pragma("table_info(watches)") as Array<{ name: string }>).some((c) => c.name === "fail_re"));
    applyMigrations(db);
    assert.ok((db.pragma("table_info(watches)") as Array<{ name: string }>).some((c) => c.name === "fail_re"));
  });

  it("gains the --ongoing and resume columns", () => {
    const db = createTestDb();
    const added = ["ongoing", "cwd", "wakes", "last_woke", "resumed_from"];
    for (const c of added) db.exec(`ALTER TABLE watches DROP COLUMN ${c}`);
    applyMigrations(db);
    const now = (db.pragma("table_info(watches)") as Array<{ name: string }>).map((c) => c.name);
    assert.ok(added.every((c) => now.includes(c)), now.join());
  });

  it("gains the excerpt column", () => {
    const db = createTestDb();
    db.exec("ALTER TABLE watches DROP COLUMN excerpt");
    assert.ok(!(db.pragma("table_info(watches)") as Array<{ name: string }>).some((c) => c.name === "excerpt"));
    applyMigrations(db);
    assert.ok((db.pragma("table_info(watches)") as Array<{ name: string }>).some((c) => c.name === "excerpt"));
  });
});

describe("--ongoing: waking mid-run", () => {
  const line = (n: number, text: string) => ({ n, text });
  const wake = (batch: number, ...texts: string[]) => ({ batch, lines: texts.map((t, i) => line(i + 1, t)), last: texts.at(-1)! });

  it("writes an event and runs on; a batch sent twice is written once", () => {
    const { db, hub, announced } = setup();
    const { id, secret } = arm(hub, agent, { ongoing: true, label: "pr" });
    assert.deepEqual(hub.wake(id, secret, wake(1, "OPEN checks=SUCCESS")), { status: 200, body: { ok: true } });
    assert.equal(hub.wake(id, secret, wake(1, "OPEN checks=SUCCESS")).status, 200);
    assert.deepEqual(eventsOf(db, AGENT).map((e) => [e.type, e.source, e.content]), [
      ["watch", `watch:${id}`, `watch ${id} (pr): \`OPEN checks=SUCCESS\``],
    ]);
    assert.equal(announced.length, 1);
    const row = readWatch(db, id)!;
    assert.deepEqual([row.ended_at, row.wakes, row.last_woke], [null, 1, "OPEN checks=SUCCESS"]);
    hub.wake(id, secret, { ...wake(2, "a", "b"), dropped: 3 });
    assert.equal(
      eventsOf(db, AGENT)[1].content,
      `watch ${id} (pr): 5 new lines\n\`\`\`\n1: a\n2: b\n\`\`\`\n3 earlier not shown; more: \`brane watch log ${id}\``,
    );
    hub.close();
  });

  it("is refused to a one-shot watch, a wrong secret, a malformed body, and once ended", () => {
    const { db, hub } = setup();
    const once = arm(hub);
    assert.equal(hub.wake(once.id, once.secret, wake(1, "x")).status, 400);
    const { id, secret } = arm(hub, agent, { ongoing: true });
    assert.equal(hub.wake(id, once.secret, wake(1, "x")).status, 403);
    for (const bad of [{}, { batch: 0, lines: [line(1, "x")], last: "x" }, { batch: 1, lines: [], last: "x" }, { batch: 1, lines: ["x"], last: "x" }]) {
      assert.equal(hub.wake(id, secret, bad).status, 400, JSON.stringify(bad));
    }
    hub.stop(agent, id);
    assert.equal(hub.wake(id, secret, wake(1, "x")).status, 410);
    assert.equal(eventsOf(db, AGENT).length, 1);
    hub.close();
  });

  it("is never muted, however often it wakes", () => {
    const { db, hub, announced } = setup();
    const { id, secret } = arm(hub, agent, { ongoing: true });
    for (let b = 1; b <= 100; b++) hub.wake(id, secret, wake(b, `line ${b}`));
    assert.deepEqual(
      eventsOf(db, AGENT).map((e) => e.content),
      Array.from({ length: 100 }, (_, i) => `watch ${id} (ci): \`line ${i + 1}\``),
    );
    assert.equal(announced.length, 100);
    hub.report(id, secret, { end: "exit", exit_code: 0 });
    assert.match(eventsOf(db, AGENT).at(-1)!.content!, /exited 0/);
    hub.close();
  });

  it("output not yet reported is written with the end, before it, and only once", () => {
    const { db, hub, announced } = setup();
    const { id, secret } = arm(hub, agent, { ongoing: true });
    hub.wake(id, secret, wake(1, "one"));
    hub.report(id, secret, { end: "exit", exit_code: 0, wakes: [wake(1, "one"), wake(2, "two")] });
    assert.deepEqual(
      eventsOf(db, AGENT).map((e) => e.content!.replace(/^watch \d+ \(ci\):? /, "").slice(0, 8)),
      ["`one`", "`two`", "exited 0"],
    );
    assert.equal(announced.length, 3);
    hub.close();
  });
});

describe("WakeQueue: what is news", () => {
  const lines = (...texts: string[]) => texts.map((text, i) => ({ n: i + 1, text }));

  it("a repeated line is none, and a resumed watch starts from the line it last woke on", () => {
    const q = new WakeQueue("open");
    assert.equal(q.add(lines("open", "open")), false);
    assert.equal(q.next(), null);
    assert.equal(q.add(lines("open", "merged", "merged")), true);
    assert.deepEqual(q.next()!.lines.map((l) => l.text), ["merged"]);
  });

  it("keeps an unanswered batch as it was while more arrives", () => {
    const q = new WakeQueue();
    q.add(lines("a"));
    const first = structuredClone(q.next()!);
    q.add(lines("b"));
    assert.deepEqual(q.next(), first);
    q.accepted();
    assert.deepEqual([q.next()!.batch, q.next()!.last], [2, "b"]);
  });

  it("keeps the last lines of a burst and counts the rest", () => {
    const q = new WakeQueue();
    q.add(lines(...Array.from({ length: WAKE_LINES + 5 }, (_, i) => `l${i}`)));
    const w = q.next()!;
    assert.deepEqual([w.lines.length, w.dropped, w.lines[0].text], [WAKE_LINES, 5, "l5"]);
  });

  it("at the end, hands over what is left, less the line the end quotes", () => {
    const q = new WakeQueue();
    q.add(lines("a"));
    q.next();
    q.add(lines("b", "MERGED"));
    assert.deepEqual(q.rest("MERGED").map((w) => [w.batch, w.lines.map((l) => l.text)]), [[1, ["a"]], [2, ["b"]]]);
  });

  it("only stdout's lines are news", () => {
    const t = new OutputTail();
    t.push("out\n", true);
    t.push("err\n");
    assert.deepEqual(t.takeFresh(), [{ n: 1, text: "out" }]);
    assert.deepEqual(t.takeFresh(), []);
  });
});

describe("a watch whose process went away", () => {
  const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

  it("is lost once its line has been down for the grace", async () => {
    const { db, hub } = setup({ lostGraceMs: 10 });
    const { id, secret } = arm(hub);
    const withdraw = hub.hold(id, secret, () => {})!;
    await settle();
    assert.equal(readWatch(db, id)!.ended_at, null);
    withdraw();
    await settle();
    const row = readWatch(db, id)!;
    assert.deepEqual([row.end_kind, row.ended_by], ["lost", "daemon"]);
    assert.match(eventsOf(db, AGENT)[0].content!, /was lost after 0ms: its process went away without reporting\. To run it again: `brane watch resume \d+`/);
    assert.equal(readToolUse(db, AGENT, watchToolUseKey(id))!.status, "failed");
    hub.close();
  });

  it("is kept if it dials again in time, and is never lost because the daemon is leaving", async () => {
    const { db, hub } = setup({ lostGraceMs: 25 });
    const { id, secret } = arm(hub);
    hub.hold(id, secret, () => {})!();
    const answers: Array<{ status: number }> = [];
    const withdraw = hub.hold(id, secret, (a) => answers.push(a))!;
    await settle(60);
    assert.equal(readWatch(db, id)!.ended_at, null);
    // Let go, so its process dials the next daemon and this one can exit.
    hub.close();
    assert.deepEqual(answers.map((a) => a.status), [503]);
    withdraw();
    await settle(60);
    assert.equal(readWatch(db, id)!.ended_at, null);
  });

  it("is noticed by the daemon that starts after a reboot", async () => {
    const { db, hub } = setup();
    const { id } = arm(hub);
    hub.close();
    const next = new WatchHub(db, { pushToolUse: () => {}, announce: () => {}, logDir: "/x", enabled: () => true, maxRunning: () => 8, lostGraceMs: 5, now: () => T0 + 1000 });
    next.start();
    await settle();
    assert.equal(readWatch(db, id)!.end_kind, "lost");
    next.close();
  });

  it("only the daemon may say lost", () => {
    const { hub } = setup();
    const { id, secret } = arm(hub);
    assert.equal(hub.report(id, secret, { end: "lost" }).status, 400);
    hub.close();
  });
});

describe("brane watch resume", () => {
  it("arms the same command again, from the line it last woke on, once", () => {
    const { db, hub } = setup();
    const { id, secret } = arm(hub, agent, { ongoing: true, until: "MERGED", cwd: "/work/fold", timeout_ms: 5000 });
    assert.equal(hub.arm(agent, { resume: id }).status, 409);
    hub.wake(id, secret, { batch: 1, lines: [{ n: 1, text: "open" }], last: "open" });
    hub.report(id, secret, { end: "interrupted", signal: "SIGTERM" });
    assert.deepEqual(resumableWatches(db, AGENT, T0).map((w) => w.id), [id]);
    assert.equal(hub.arm(other, { resume: id }).status, 403);
    assert.equal(hub.arm(device, { resume: id }).status, 403);
    const answer = hub.arm(shell, { resume: id });
    assert.equal(answer.status, 200);
    const body = answer.body as Record<string, unknown>;
    assert.notEqual(body.id, id);
    assert.deepEqual(
      [body.command, body.cwd, body.until, body.ongoing, body.last_woke, body.timeout_ms, body.narrative],
      [["gh", "run", "watch", "1234"], "/work/fold", "MERGED", true, "open", 5000, AGENT],
    );
    // Still its agent's, so the agent can stop it.
    assert.equal(readWatch(db, body.id as number)!.armed_by, AGENT);
    assert.deepEqual(resumableWatches(db, AGENT, T0), []);
    assert.match((hub.arm(agent, { resume: id }).body as { error: string }).error, /already resumed, as watch/);
    assert.equal(hub.arm(agent, { resume: 999 }).status, 404);
    hub.close();
  });
});

describe("stop, and the line held open for it", () => {
  it("an agent stops its own watch; the hold is answered and the event says who", () => {
    const { db, hub } = setup();
    const { id, secret } = arm(hub);
    const answers: unknown[] = [];
    const withdraw = hub.hold(id, secret, (a) => answers.push(a));
    assert.ok(withdraw);
    assert.equal(hub.stop(other, id).status, 403);
    assert.equal(answers.length, 0);
    assert.equal(hub.stop(agent, id).status, 200);
    assert.deepEqual(answers, [{ status: 200, body: { ended: true, end: "stopped", by: AGENT } }]);
    assert.equal(eventsOf(db, AGENT)[0].content, `watch ${id} (ci) was stopped by ${AGENT} after 0ms · more: \`brane watch log ${id}\``);
    assert.equal(readToolUse(db, AGENT, watchToolUseKey(id))!.status, "completed");
    // Its process's own report now arrives late.
    assert.equal(hub.report(id, secret, { end: "interrupted", signal: "SIGTERM" }).status, 410);
    assert.equal(hub.stop(agent, id).status, 409);
    hub.close();
  });

  it("the shell stops any watch; a hold on an ended watch is answered at once", () => {
    const { hub } = setup();
    const { id, secret } = arm(hub);
    assert.equal(hub.stop(shell, id).status, 200);
    const answers: Array<{ status: number }> = [];
    assert.equal(hub.hold(id, secret, (a) => answers.push(a)), null);
    assert.equal(answers[0].status, 410);
    assert.equal(hub.stop(shell, 999).status, 404);
    hub.close();
  });

  it("a withdrawn hold is not answered", () => {
    const { hub } = setup();
    const { id, secret } = arm(hub);
    const answers: unknown[] = [];
    hub.hold(id, secret, (a) => answers.push(a))!();
    hub.stop(agent, id);
    assert.equal(answers.length, 0);
    hub.close();
  });
});

describe("the daemon's deadline", () => {
  it("ends a watch whose process stopped reporting, as a timeout, once", async () => {
    const { db, hub: first } = setup();
    const { id } = arm(first, agent, { timeout_ms: 60_000 });
    first.close();
    // A restart after the deadline and its grace: the new daemon ends it.
    const later = T0 + 60_000 + WATCH_DEADLINE_GRACE_MS + 1;
    const announced: string[] = [];
    const hub = new WatchHub(db, {
      pushToolUse: () => {},
      announce: (nid) => announced.push(nid),
      logDir: "/x",
      enabled: () => true,
      maxRunning: () => 8,
      now: () => later,
    });
    hub.start();
    await new Promise((r) => setTimeout(r, 5));
    const row = readWatch(db, id)!;
    assert.equal(row.end_kind, "timeout");
    assert.equal(row.ended_by, "daemon");
    assert.match(eventsOf(db, AGENT)[0].content!, /timed out after 1m 30s; its process had stopped reporting · more: `brane watch log \d+`$/);
    assert.deepEqual(announced, [AGENT]);
    assert.deepEqual(runningWatches(db), []);
    hub.close();
  });

  it("leaves a watch alone before its deadline", async () => {
    const { db, hub } = setup();
    const { id } = arm(hub, agent, { timeout_ms: 60_000 });
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(readWatch(db, id)!.ended_at, null);
    hub.close();
  });
});

describe("whoami and list show running watches", () => {
  it("whoami lists the caller's running watches, and drops them when they end", () => {
    const { db, hub } = setup();
    assert.equal(whoamiResult(db, AGENT, "brane-test", "/opt/brane").watches, undefined);
    const { id, secret } = arm(hub);
    const watches = whoamiResult(db, AGENT, "brane-test", "/opt/brane").watches as Array<Record<string, unknown>>;
    assert.deepEqual(watches, [
      { id, label: "ci", command: "gh run watch 1234", running_since: new Date(T0).toISOString() },
    ]);
    assert.equal(whoamiResult(db, OTHER, "brane-test", "/opt/brane").watches, undefined);
    hub.report(id, secret, { end: "exit", exit_code: 0 });
    assert.equal(whoamiResult(db, AGENT, "brane-test", "/opt/brane").watches, undefined);
    hub.close();
  });

  it("an agent lists its own; the shell lists all; neither sees a secret", () => {
    const { hub } = setup();
    arm(hub);
    arm(hub, other);
    const mine = hub.list(agent).body as { running: Array<Record<string, unknown>> };
    assert.equal(mine.running.length, 1);
    assert.equal((hub.list(shell).body as { running: unknown[] }).running.length, 2);
    assert.ok(!JSON.stringify(hub.list(shell).body).includes("secret"));
    hub.close();
  });
});

describe("brane watch log: one watch and its log", () => {
  it("an agent reads the watches list shows it; the shell reads any; a device none", () => {
    const { hub } = setup();
    const mine = arm(hub);
    const theirs = arm(hub, other);
    const shown = hub.show(agent, mine.id);
    assert.equal(shown.status, 200);
    const watch = (shown.body as { watch: Record<string, unknown> }).watch;
    assert.equal(watch.log, mine.log);
    assert.equal(watch.id, mine.id);
    assert.ok(!JSON.stringify(shown.body).includes("secret"));
    assert.equal(hub.show(agent, theirs.id).status, 403);
    assert.equal(hub.show(shell, theirs.id).status, 200);
    assert.equal(hub.show(device, mine.id).status, 403);
    assert.equal(hub.show(shell, 999).status, 404);
    hub.close();
  });

  it("a watch the shell aimed --into an agent's narrative is that agent's to read", () => {
    const { hub } = setup();
    const { id } = arm(hub, shell, { into: AGENT });
    assert.equal(hub.show(agent, id).status, 200);
    assert.equal(hub.show(other, id).status, 403);
    hub.close();
  });

  it("an ended watch is still readable", () => {
    const { hub } = setup();
    const { id, secret } = arm(hub);
    hub.report(id, secret, { end: "exit", exit_code: 1 });
    const watch = (hub.show(agent, id).body as { watch: Record<string, unknown> }).watch;
    assert.equal(watch.exit_code, 1);
    assert.ok(watch.log);
    hub.close();
  });
});

describe("brane watch log: what it prints", () => {
  const log = ["\x1b[32mcompiling\x1b[0m", "50%\r100%", "test a ... ok", "test b ... FAILED", "", "error: 1 test failed", "done"].join("\n") + "\n";

  it("numbers every line from 1, cleaned as the row is", () => {
    const { lines, note } = renderWatchLog(log);
    assert.deepEqual(lines, ["1:compiling", "2:100%", "3:test a ... ok", "4:test b ... FAILED", "5:", "6:error: 1 test failed", "7:done"]);
    assert.equal(note, null);
  });

  it("shows the last 100 lines unless told, and says what it left out", () => {
    const big = Array.from({ length: 250 }, (_, i) => `line ${i + 1}`).join("\n");
    const { lines, note } = renderWatchLog(big);
    assert.equal(lines.length, 100);
    assert.equal(lines[0], "151:line 151");
    assert.match(note!, /lines 151–250 of 250/);
    assert.deepEqual(renderWatchLog(big, { head: 2 }).lines, ["1:line 1", "2:line 2"]);
    assert.equal(renderWatchLog(big, { all: true }).lines.length, 250);
  });

  it("greps grep's way: n: a match, n- context, -- between runs", () => {
    assert.deepEqual(renderWatchLog(log, { grep: ["FAIL|error"] }).lines, ["4:test b ... FAILED", "6:error: 1 test failed"]);
    assert.deepEqual(renderWatchLog(log, { grep: ["compiling", "^done$"], context: 1 }).lines, [
      "1:compiling",
      "2-100%",
      "--",
      "6-error: 1 test failed",
      "7:done",
    ]);
    assert.deepEqual(renderWatchLog(log, { grep: ["ok|FAIL"], context: 1 }).lines, [
      "2-100%",
      "3:test a ... ok",
      "4:test b ... FAILED",
      "5-",
    ]);
  });

  it("--head and --tail count matches when grepping; no match says so", () => {
    const r = renderWatchLog(log, { grep: ["test"], tail: 1 });
    assert.deepEqual(r.lines, ["6:error: 1 test failed"]);
    assert.match(r.note!, /1 of 3 matching lines \(the last\)/);
    assert.deepEqual(renderWatchLog(log, { grep: ["test"], head: 1 }).lines, ["3:test a ... ok"]);
    assert.match(renderWatchLog(log, { grep: ["nothing"] }).note!, /no line of 7 matches/);
  });

  it("marks every matching line as a match, counted or not (claude-vim63yig:19)", () => {
    const three = "FAIL 1\nFAIL 2\nFAIL 3\n";
    assert.deepEqual(renderWatchLog(three, { grep: ["FAIL"], tail: 1, context: 1 }).lines, ["2:FAIL 2", "3:FAIL 3"]);
  });

  it("-i ignores case; -A and -B take one side, over -C", () => {
    assert.deepEqual(renderWatchLog(log, { grep: ["fail"] }).lines, ["6:error: 1 test failed"]);
    assert.deepEqual(renderWatchLog(log, { grep: ["fail"], ignoreCase: true }).lines, ["4:test b ... FAILED", "6:error: 1 test failed"]);
    assert.deepEqual(renderWatchLog(log, { grep: ["^done$"], before: 2 }).lines, ["5-", "6-error: 1 test failed", "7:done"]);
    assert.deepEqual(renderWatchLog(log, { grep: ["compiling"], after: 1 }).lines, ["1:compiling", "2-100%"]);
    assert.deepEqual(renderWatchLog(log, { grep: ["compiling"], context: 2, after: 0 }).lines, ["1:compiling"]);
  });

  it("--head 0 shows nothing and says so plainly", () => {
    assert.match(renderWatchLog(log, { head: 0 }).note!, /^no lines shown of 7/);
    assert.match(renderWatchLog(log, { grep: ["test"], head: 0 }).note!, /^0 of 3 matching lines;/);
  });

  it("--raw is the bytes as written", () => {
    assert.deepEqual(renderWatchLog(log, { raw: true }).lines[1], "50%\r100%");
  });

  it("parses its flags, and refuses what makes no sense", () => {
    assert.deepEqual(parseWatchArgv(["log", "7"]), { mode: "log", id: 7 });
    assert.deepEqual(parseWatchArgv(["log", "7", "--grep", "FAIL", "-e", "error", "-C", "2", "--tail=5"]), {
      mode: "log",
      id: 7,
      grep: ["FAIL", "error"],
      context: 2,
      tail: 5,
    });
    assert.deepEqual(parseWatchArgv(["log", "--all", "3"]), { mode: "log", id: 3, all: true });
    assert.deepEqual(parseWatchArgv(["log", "7", "-e", "x", "-C2", "-A3", "-B1", "-i"]), {
      mode: "log",
      id: 7,
      grep: ["x"],
      context: 2,
      after: 3,
      before: 1,
      ignoreCase: true,
    });
    assert.deepEqual(parseWatchArgv(["log", "7", "-E", "-e", "a|b"]), { mode: "log", id: 7, grep: ["a|b"] });
    assert.deepEqual(parseWatchArgv(["log", "7", "-eFAIL", "--ignore-case", "--after-context=2"]), {
      mode: "log",
      id: 7,
      grep: ["FAIL"],
      ignoreCase: true,
      after: 2,
    });
    for (const bad of [["log"], ["log", "x"], ["log", "7", "--grep"], ["log", "7", "--grep", "("], ["log", "7", "-C", "x"], ["log", "7", "-Cx"], ["log", "7", "--head", "1", "--tail", "1"], ["log", "7", "--raw", "--grep", "x"], ["log", "7", "--bogus"], ["log", "7", "-C", "2"], ["log", "7", "-i"], ["log", "7", "-n", "20"], ["log", "7", "--raw", "-i"]]) {
      assert.ok("error" in parseWatchArgv(bad), JSON.stringify(bad));
    }
    // A program called log is still watchable, after --.
    assert.deepEqual(parseWatchArgv(["--", "log", "stream"]), { mode: "arm", command: ["log", "stream"] });
  });
});

describe("the event's words", () => {
  const base: WatchRow = {
    ongoing: 0,
    cwd: null,
    wakes: 0,
    last_woke: null,
    resumed_from: null,
    id: 7,
    narrative_id: AGENT,
    armed_by: AGENT,
    label: null,
    command: "[]",
    until_re: null,
    fail_re: null,
    timeout_ms: 1,
    secret_hash: "",
    log_path: null,
    armed_at: T0,
    deadline_at: T0,
    ended_at: T0 + 3_600_000 + 120_000,
    end_kind: "exit",
    exit_code: 0,
    signal: null,
    ended_by: null,
    last_line: null,
    event_seq: null,
    excerpt: null,
  };
  it("says what happened and how long it took", () => {
    assert.equal(watchEventText(base), "watch 7 exited 0 after 1h 2m");
    assert.equal(watchEventText({ ...base, exit_code: null, signal: "SIGKILL" }), "watch 7 was killed by SIGKILL after 1h 2m");
    assert.equal(watchEventText({ ...base, end_kind: "timeout", ended_by: null }), "watch 7 timed out after 1h 2m");
    assert.equal(watchEventText({ ...base, end_kind: "stopped", ended_by: "operator" }), "watch 7 was stopped by the operator after 1h 2m");
    assert.equal(watchEventText({ ...base, end_kind: "interrupted", signal: "SIGINT" }), "watch 7 was interrupted (SIGINT) after 1h 2m");
    assert.equal(watchEventText({ ...base, end_kind: "error", last_line: "spawn nope ENOENT" }), "watch 7 could not start: `spawn nope ENOENT`");
  });
  const excerpt = (e: unknown) => JSON.stringify(e);
  const failing = {
    lines: [
      { n: 1016, text: "test result: FAILED. 41 passed; 1 failed" },
      { n: 1018, text: "error: test failed, to rerun pass `--lib`" },
    ],
    first_error: { n: 812, text: "error[E0308]: mismatched types" },
  };

  it("a failure quotes its first error and its last lines, numbered as watch log numbers them", () => {
    const text = watchEventText({ ...base, exit_code: 101, last_line: "error: test failed", excerpt: excerpt(failing) });
    assert.equal(
      text,
      [
        "watch 7 exited 101 after 1h 2m",
        "```",
        " 812: error[E0308]: mismatched types",
        "      …",
        "1016: test result: FAILED. 41 passed; 1 failed",
        "1018: error: test failed, to rerun pass `--lib`",
        "```",
      ].join("\n"),
    );
  });

  it("a timeout, a kill and an interruption quote too; success, --until and a stop stay one line", () => {
    const e = excerpt({ lines: [{ n: 3, text: "waiting" }] });
    for (const row of [
      { end_kind: "timeout" as const },
      { exit_code: null, signal: "SIGKILL" },
      { end_kind: "interrupted" as const, signal: "SIGHUP" },
      { end_kind: "fail" as const },
    ]) {
      assert.match(watchEventText({ ...base, ...row, excerpt: e }), /\n```\n3: waiting\n```$/, JSON.stringify(row));
    }
    for (const row of [{}, { end_kind: "until" as const }, { end_kind: "stopped" as const, ended_by: "operator" }]) {
      const text = watchEventText({ ...base, ...row, last_line: "done", excerpt: e });
      assert.ok(!text.includes("\n"), text);
      assert.ok(text.endsWith(": `done`"), text);
    }
  });

  it("no ellipsis when the first error runs straight into the last lines, and none quoted twice", () => {
    const adjacent = { lines: [{ n: 5, text: "b" }], first_error: { n: 4, text: "error a" } };
    assert.equal(watchEventText({ ...base, exit_code: 1, excerpt: excerpt(adjacent) }), "watch 7 exited 1 after 1h 2m\n```\n4: error a\n5: b\n```");
    const among = { lines: [{ n: 4, text: "error a" }, { n: 5, text: "b" }], first_error: { n: 4, text: "error a" } };
    assert.equal(watchEventText({ ...base, exit_code: 1, excerpt: excerpt(among) }), "watch 7 exited 1 after 1h 2m\n```\n4: error a\n5: b\n```");
  });

  it("marks a repeated line, and its fence outruns the output's backticks", () => {
    const e = excerpt({ lines: [{ n: 9, text: "waiting for checks", repeat: 40 }, { n: 49, text: "a ``` b" }] });
    assert.equal(
      watchEventText({ ...base, exit_code: 1, excerpt: e }),
      "watch 7 exited 1 after 1h 2m\n````\n 9: waiting for checks  ×40\n49: a ``` b\n````",
    );
  });

  it("says so when a quoted line is past where the log stopped", () => {
    const cut = excerpt({ lines: [{ n: 900, text: "FAIL" }], first_error: { n: 10, text: "error x" }, log_stopped_at: 500 });
    assert.equal(
      watchEventText({ ...base, exit_code: 1, excerpt: cut }),
      "watch 7 exited 1 after 1h 2m\n```\n 10: error x\n     …\n900: FAIL\n```\nThe log stopped at its size cap after line 500; later lines are not in it.",
    );
    const before = excerpt({ lines: [{ n: 400, text: "FAIL" }], log_stopped_at: 500 });
    assert.ok(!watchEventText({ ...base, exit_code: 1, excerpt: before }).includes("size cap"));
  });

  it("ends with the command that reads the rest, when there is a rest to read", () => {
    const log = { log_path: "/home/u/.brane/watches/7.log" };
    assert.equal(watchEventText({ ...base, ...log, last_line: "ok" }), "watch 7 exited 0 after 1h 2m: `ok` · more: `brane watch log 7`");
    assert.equal(
      watchEventText({ ...base, ...log, exit_code: 1, excerpt: excerpt({ lines: [{ n: 2, text: "FAIL" }] }) }),
      "watch 7 exited 1 after 1h 2m\n```\n2: FAIL\n```\nmore: `brane watch log 7`",
    );
    // Ended from outside, with no report of its output: the log may still hold it.
    assert.equal(
      watchEventText({ ...base, ...log, end_kind: "timeout", ended_by: "daemon" }),
      "watch 7 timed out after 1h 2m; its process had stopped reporting · more: `brane watch log 7`",
    );
    assert.equal(
      watchEventText({ ...base, ...log, end_kind: "stopped", ended_by: "operator" }),
      "watch 7 was stopped by the operator after 1h 2m · more: `brane watch log 7`",
    );
    // No output, no log to read, or a command that never started: no hint.
    assert.equal(watchEventText({ ...base, ...log }), "watch 7 exited 0 after 1h 2m");
    assert.equal(watchEventText({ ...base, last_line: "ok" }), "watch 7 exited 0 after 1h 2m: `ok`");
    assert.equal(watchEventText({ ...base, ...log, end_kind: "error", last_line: "spawn nope ENOENT" }), "watch 7 could not start: `spawn nope ENOENT`");
  });

  it("a failure with nothing to quote falls back to its last line", () => {
    assert.equal(watchEventText({ ...base, exit_code: 2, last_line: "boom" }), "watch 7 exited 2 after 1h 2m: `boom`");
    assert.equal(watchEventText({ ...base, exit_code: 2, last_line: "boom", excerpt: "not json" }), "watch 7 exited 2 after 1h 2m: `boom`");
  });

  it("formats durations", () => {
    assert.equal(formatElapsed(850), "850ms");
    assert.equal(formatElapsed(59_400), "59s");
    assert.equal(formatElapsed(120_000), "2m");
    assert.equal(formatElapsed(7_200_000), "2h");
  });
  it("cuts a tail on a line", () => {
    const tail = clipTail("a".repeat(MAX_WATCH_TAIL_BYTES) + "\nlast");
    assert.equal(tail, "last");
  });
});

describe("brane watch: parsing", () => {
  it("reads flags up to -- and leaves the command alone", () => {
    assert.deepEqual(parseWatchArgv(["--label", "ci", "--until=PASS|FAIL", "--timeout", "30m", "--", "grep", "-h", "--label", "x"]), {
      mode: "arm",
      label: "ci",
      until: "PASS|FAIL",
      timeoutMs: 30 * 60_000,
      command: ["grep", "-h", "--label", "x"],
    });
    assert.deepEqual(parseWatchArgv(["--ongoing", "--label", "pr", "make"]), { mode: "arm", ongoing: true, label: "pr", command: ["make"] });
    assert.deepEqual(parseWatchArgv(["resume", "7"]), { mode: "resume", id: 7 });
    assert.ok("error" in parseWatchArgv(["resume"]));
    assert.deepEqual(parseWatchArgv(["--until", "passed", "--fail=FAIL|✗", "--", "make"]), {
      mode: "arm",
      until: "passed",
      fail: "FAIL|✗",
      command: ["make"],
    });
    assert.deepEqual(parseWatchArgv(["sleep", "5"]), { mode: "arm", command: ["sleep", "5"] });
    assert.deepEqual(parseWatchArgv(["--into", OTHER, "--", "true"]), { mode: "arm", into: OTHER, command: ["true"] });
  });
  it("list, stop, help and the refusals", () => {
    assert.deepEqual(parseWatchArgv([]), { mode: "help" });
    assert.deepEqual(parseWatchArgv(["--help"]), { mode: "help" });
    assert.deepEqual(parseWatchArgv(["list"]), { mode: "list" });
    assert.deepEqual(parseWatchArgv(["stop", "7"]), { mode: "stop", id: 7 });
    for (const bad of [["stop"], ["stop", "x"], ["--label"], ["--until", "(", "--", "x"], ["--fail", "(", "--", "x"], ["--fail"], ["--fail", "", "--", "x"], ["--fail=", "--", "x"], ["--until=", "--", "x"], ["--bogus", "--", "x"], ["--label", "ci"], ["--timeout", "soon", "--", "x"]]) {
      assert.ok("error" in parseWatchArgv(bad), JSON.stringify(bad));
    }
  });
  it("takes a timeout with a unit, or bare seconds", () => {
    assert.equal(parseTimeout("90"), 90_000);
    assert.equal(parseTimeout("2h"), 7_200_000);
    assert.throws(() => parseTimeout("soon"));
  });
  it("parses a watch id from a path", () => {
    assert.equal(parseWatchId("7"), 7);
    for (const bad of [undefined, "", "0", "07", "x", "-1", "1e3"]) assert.equal(parseWatchId(bad), null, String(bad));
  });
});

describe("brane watch: the output tail", () => {
  it("keeps whole lines, the last non-empty one, and finds --until", () => {
    const tail = new OutputTail(/PASS|FAIL/);
    assert.equal(tail.push("building\nstep 1"), null);
    assert.equal(tail.push(" done\n\n"), null);
    assert.equal(tail.last, "step 1 done");
    assert.equal(tail.push("test: FA"), null);
    assert.equal(tail.push("IL x\nmore\n"), "test: FAIL x");
    assert.equal(tail.text(), "building\nstep 1 done\n\ntest: FAIL x\nmore");
  });
  it("keeps only the last lines", () => {
    const tail = new OutputTail();
    for (let i = 0; i < 100; i++) tail.push(`line ${i}\n`);
    const lines = tail.text().split("\n");
    assert.equal(lines.length, 40);
    assert.equal(lines.at(-1), "line 99");
  });
  it("numbers lines as the log does, collapses repeats, and keeps the first error", () => {
    const tail = new OutputTail();
    tail.push("compiling\n\ntest result: ok. 5 passed; 0 failed\n");
    tail.push("no errors here\n");
    tail.push("error[E0308]: mismatched types\n");
    for (let i = 0; i < 3; i++) tail.push("waiting\n");
    tail.push("a\nb\nc\nd\ne");
    tail.flush();
    assert.deepEqual(tail.excerpt(), {
      lines: [
        { n: 9, text: "a" },
        { n: 10, text: "b" },
        { n: 11, text: "c" },
        { n: 12, text: "d" },
        { n: 13, text: "e" },
      ],
      first_error: { n: 5, text: "error[E0308]: mismatched types" },
    });
    const rep = new OutputTail();
    for (let i = 0; i < 3; i++) rep.push("waiting\n");
    assert.deepEqual(rep.excerpt(), { lines: [{ n: 1, text: "waiting", repeat: 3 }] });
    assert.equal(new OutputTail().excerpt(), null);
  });

  it("records where the log stopped, once", () => {
    const tail = new OutputTail();
    tail.push("a\nb\n");
    tail.logStopped();
    tail.push("c\n");
    tail.logStopped();
    assert.equal(tail.excerpt()!.log_stopped_at, 2);
  });

  it("a long line cut early for the tail keeps its own number", () => {
    const tail = new OutputTail();
    tail.push("one\n");
    tail.push("x".repeat(7 * 1024));
    tail.push("y\nthree\n");
    const lines = tail.excerpt()!.lines;
    assert.deepEqual(lines.map((l) => l.n), [1, 2, 2, 3]);
    assert.deepEqual(renderWatchLog("one\n" + "x".repeat(7 * 1024) + "y\nthree\n").lines.map((l) => l.split(":")[0]), ["1", "2", "3"]);
  });

  it("--fail: its line is the verdict and the first error, and wins a line that matches both", () => {
    const tail = new OutputTail(/passed/, /FAIL/);
    assert.equal(tail.push("error: a warning that reads like one\nrunning\n"), null);
    assert.equal(tail.matchedBy, null);
    assert.equal(tail.push("FAIL x\nafter\n"), "FAIL x");
    assert.equal(tail.matchedBy, "fail");
    // The line after the match moves `last`, never the matched line.
    assert.equal(tail.last, "after");
    assert.equal(tail.matchedLine, "FAIL x");
    tail.push("FAIL again\n");
    assert.equal(tail.matchedLine, "FAIL x");
    assert.deepEqual(tail.excerpt()!.first_error, { n: 3, text: "FAIL x" });

    const both = new OutputTail(/x/, /x/);
    assert.equal(both.push("x\n"), "x");
    assert.equal(both.matchedBy, "fail");

    const pass = new OutputTail(/passed/, /FAIL/);
    assert.equal(pass.push("all passed\nmore\n"), "all passed");
    assert.equal(pass.matchedBy, "until");
    assert.equal(pass.excerpt()!.first_error, undefined);

    const blank = new OutputTail(null, /^$/);
    assert.equal(blank.push("error: earlier\n\n"), "");
    assert.equal(blank.matchedBy, "fail");
    assert.deepEqual(blank.excerpt()!.first_error, { n: 1, text: "error: earlier" });

    const last = new OutputTail(null, /FAIL/);
    last.push("FAIL at the end");
    assert.equal(last.flush(), "FAIL at the end");
    assert.equal(last.matchedBy, "fail");
  });

  it("flushes a last line with no newline", () => {
    const tail = new OutputTail(/^ok$/);
    tail.push("ok");
    assert.equal(tail.flush(), "ok");
    assert.equal(tail.last, "ok");
  });
});

describe("brane watch list: what it prints", () => {
  it("names each watch, where it lands, and how it ended", () => {
    const out = formatWatchListing({
      running: [{ id: 3, label: "ci", narrative: AGENT, armed_at: Date.now() - 125_000, command: "gh run watch 1" }],
      recent: [{ id: 2, narrative: AGENT, event: `${AGENT}:9`, end: "exit", exit_code: 1, command: "make" }],
    });
    assert.equal(out, `Running:\n  3 (ci)  ${AGENT}  for 2m  gh run watch 1\nRecently ended:\n  2  ${AGENT}:9  exit 1  make`);
    assert.equal(formatWatchListing({ running: [], recent: [] }), "No watches running.");
  });
});

describe("armWatch", () => {
  it("never reuses an id and stores the deadline", () => {
    const db = createTestDb();
    const a = armWatch(db, { narrativeId: AGENT, armedBy: AGENT, command: ["true"], logDir: "/l", now: T0, timeoutMs: 5 });
    const b = armWatch(db, { narrativeId: AGENT, armedBy: AGENT, command: ["true"], logDir: "/l", now: T0 });
    assert.ok("row" in a && "row" in b);
    assert.ok(b.row.id > a.row.id);
    assert.equal(a.row.deadline_at, T0 + 5);
    assert.notEqual(a.secret, b.secret);
  });
});

describe("an end is atomic", () => {
  it("if its event cannot be written, nothing is: the watch runs on, and the process is told to report again", () => {
    const { db, hub, announced } = setup();
    const { id, secret } = arm(hub);
    db.exec(`CREATE TRIGGER no_watch_events BEFORE INSERT ON events WHEN NEW.type = 'watch'
             BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const answer = hub.report(id, secret, { end: "exit", exit_code: 0 });
    assert.equal(answer.status, 500);
    assert.equal(readWatch(db, id)!.ended_at, null);
    assert.equal(readToolUse(db, AGENT, watchToolUseKey(id))!.status, "pending");
    assert.equal(announced.length, 0);
    assert.equal(hub.stop(agent, id).status, 500);
    // The retry lands once the append can.
    db.exec("DROP TRIGGER no_watch_events");
    assert.equal(hub.report(id, secret, { end: "exit", exit_code: 0 }).status, 200);
    assert.equal(eventsOf(db, AGENT).length, 1);
    hub.close();
  });
});

describe("a parked listen wakes on a watch's end", () => {
  it("the event is an arrival for the narrative it lands in", () => {
    const { db } = setup();
    const waiters = new Map<string, Set<() => void>>();
    const sent: Array<{ result: any }> = [];
    const ws = {
      readyState: 1,
      send: (raw: string) => {
        const msg = JSON.parse(raw);
        if (msg.type === "tool_result") sent.push({ result: msg.result });
      },
    };
    const client: McpBridgeClient = { ws: ws as any, narrativeId: AGENT, agentType: "claude", pendingListens: new Map() };
    const hub = new WatchHub(db, {
      pushToolUse: () => {},
      // As server.ts wires it: announceEvent with no recorder, then wake.
      announce: (nid) => wakeListenWaiters(waiters, nid),
      logDir: "/x",
      enabled: () => true,
      maxRunning: () => 8,
      now: () => T0,
    });
    const { id, secret } = arm(hub);
    startMcpListen(client, db, "1", { after: 0 }, waiters, () => {}, "brane-test");
    assert.equal(sent.length, 0, "parked: arming writes no event");
    hub.report(id, secret, { end: "exit", exit_code: 0, last_line: "ok" });
    assert.equal(sent.length, 1, "woken by the end");
    const events = sent[0].result.events.self;
    assert.deepEqual(events.map((e: any) => [e.type, e.source]), [["watch", `watch:${id}`]]);
    hub.close();
  });
});

describe("brane watch: argv reaches the right parser", () => {
  it("help after -- belongs to the command; brane watch handles its own --help", () => {
    assert.equal(bypassesCittyHelp(["watch", "--help"]), true);
    assert.equal(bypassesCittyHelp(["watch", "--", "grep", "-h", "x"]), true);
    assert.equal(bypassesCittyHelp(["spawn", "--", "--help"]), true);
    assert.equal(bypassesCittyHelp(["spawn", "--help", "--", "x"]), false);
    assert.equal(bypassesCittyHelp(["list", "--help"]), false);
    assert.equal(bypassesCittyHelp(["list"]), false);
  });
});

describe("brane watch: what a line says", () => {
  it("drops ANSI escapes and keeps a progress bar's final state", () => {
    assert.equal(displayLine("\x1b[32mPASS\x1b[0m test/x"), "PASS test/x");
    assert.equal(displayLine("  0%\r 50%\r100% done\r"), "100% done");
    assert.equal(displayLine("\x1b]8;;http://e.test\x07link\x1b]8;;\x07"), "link");
    const tail = new OutputTail(/^100%/);
    assert.equal(tail.push("10%\r60%\r100% done\n"), "100% done");
    assert.equal(tail.last, "100% done");
  });
});

describe("the guardian", () => {
  const gone = (pid: number) => {
    try {
      process.kill(-pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  const until = async (cond: () => boolean, ms: number) => {
    const end = Date.now() + ms;
    while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    return cond();
  };

  it("stops the command's process group when its pipe closes, as it does when the watch's process dies", async () => {
    const child = spawn("sh", ["-c", "sleep 30 & sleep 30; wait"], { stdio: "ignore", detached: true });
    const pid = child.pid!;
    const guardian = spawnGuardian(pid);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(gone(pid), false);
    guardian.stdin!.end();
    assert.ok(await until(() => gone(pid), 4000), "the whole group, the backgrounded sleep included");
  });

  it("does nothing while the pipe is open", async () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
    const guardian = spawnGuardian(child.pid!);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(gone(child.pid!), false);
    guardian.kill("SIGKILL");
    process.kill(-child.pid!, "SIGKILL");
  });
});

describe("an end reported late", () => {
  it("keeps the command's own end time, within arming and now", () => {
    let now = T0;
    const { db, hub } = setup({ now: () => now });
    const a = arm(hub);
    const b = arm(hub);
    now = T0 + 60_000;
    // The command ended at 3s; the report waited out a daemon restart.
    hub.report(a.id, a.secret, { end: "exit", exit_code: 0, ended_at: T0 + 3_000 });
    assert.equal(readWatch(db, a.id)!.ended_at, T0 + 3_000);
    // A time from the future, or before arming, is not believed.
    hub.report(b.id, b.secret, { end: "exit", exit_code: 0, ended_at: T0 + 10 * 60_000 });
    assert.equal(readWatch(db, b.id)!.ended_at, now);
    hub.close();
  });
});

describe("after the commit", () => {
  it("a throw while waking still ends the watch for everyone, and answers its hold", () => {
    const db = createTestDb();
    db.prepare("INSERT INTO narratives (id, brane_id, created_at, status) VALUES (?, 'brane-test', 0, 'active')").run(AGENT);
    const hub = new WatchHub(db, {
      pushToolUse: () => {
        throw new Error("socket gone");
      },
      announce: () => {
        throw new Error("listener blew up");
      },
      logDir: "/x",
      enabled: () => true,
      maxRunning: () => 8,
      now: () => T0,
    });
    const { id, secret } = arm(hub);
    const answers: unknown[] = [];
    hub.hold(id, secret, (a) => answers.push(a));
    assert.equal(hub.stop(agent, id).status, 200);
    assert.equal(answers.length, 1);
    assert.equal(eventsOf(db, AGENT).length, 1);
    hub.close();
  });
});
