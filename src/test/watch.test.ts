import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type Database from "better-sqlite3";
import { createTestDb } from "./helpers.js";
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
  DEFAULT_WATCH_TIMEOUT_MS,
  MAX_WATCH_TAIL_BYTES,
  WATCH_DEADLINE_GRACE_MS,
  type WatchRow,
} from "../db/watches.js";
import { WatchHub, parseWatchId, WATCH_DEVICE_REFUSAL, type WatchCaller } from "../daemon/watch-routes.js";
import { spawn } from "node:child_process";
import { OutputTail, displayLine, formatWatchListing, parseTimeout, parseWatchArgv, spawnGuardian } from "../commands/watch.js";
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

function setup(opts: { now?: () => number; enabled?: boolean; maxRunning?: number } = {}) {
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
      timeoutMs: DEFAULT_WATCH_TIMEOUT_MS,
    });
  });

  it("checks the regex, the timeout and the label", () => {
    assert.ok("error" in validateArm({ command: ["x"], until: "(" }));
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
    assert.equal(event.content, `watch ${id} (ci) exited 1 after 12m 3s: \`FAIL test/x\``);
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
    assert.equal(event.content, `watch ${id} (ci) matched --until after 0ms: \`\` ping @${OTHER} and [x](http://e.test) \`code\` \`\``);
    assert.equal(announced.length, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM mentions").get() as { n: number }).n, 0);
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
    assert.equal(eventsOf(db, AGENT)[0].content, `watch ${id} (ci) was stopped by ${AGENT} after 0ms`);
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
    assert.match(eventsOf(db, AGENT)[0].content!, /timed out after 1m 30s; its process had stopped reporting$/);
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

describe("the event's words", () => {
  const base: WatchRow = {
    id: 7,
    narrative_id: AGENT,
    armed_by: AGENT,
    label: null,
    command: "[]",
    until_re: null,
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
  };
  it("says what happened and how long it took", () => {
    assert.equal(watchEventText(base), "watch 7 exited 0 after 1h 2m");
    assert.equal(watchEventText({ ...base, exit_code: null, signal: "SIGKILL" }), "watch 7 was killed by SIGKILL after 1h 2m");
    assert.equal(watchEventText({ ...base, end_kind: "timeout", ended_by: null }), "watch 7 timed out after 1h 2m");
    assert.equal(watchEventText({ ...base, end_kind: "stopped", ended_by: "operator" }), "watch 7 was stopped by the operator after 1h 2m");
    assert.equal(watchEventText({ ...base, end_kind: "interrupted", signal: "SIGINT" }), "watch 7 was interrupted (SIGINT) after 1h 2m");
    assert.equal(watchEventText({ ...base, end_kind: "error", last_line: "spawn nope ENOENT" }), "watch 7 could not start: `spawn nope ENOENT`");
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
    assert.deepEqual(parseWatchArgv(["sleep", "5"]), { mode: "arm", command: ["sleep", "5"] });
    assert.deepEqual(parseWatchArgv(["--into", OTHER, "--", "true"]), { mode: "arm", into: OTHER, command: ["true"] });
  });
  it("list, stop, help and the refusals", () => {
    assert.deepEqual(parseWatchArgv([]), { mode: "help" });
    assert.deepEqual(parseWatchArgv(["--help"]), { mode: "help" });
    assert.deepEqual(parseWatchArgv(["list"]), { mode: "list" });
    assert.deepEqual(parseWatchArgv(["stop", "7"]), { mode: "stop", id: 7 });
    for (const bad of [["stop"], ["stop", "x"], ["--label"], ["--until", "(", "--", "x"], ["--bogus", "--", "x"], ["--label", "ci"], ["--timeout", "soon", "--", "x"]]) {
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
