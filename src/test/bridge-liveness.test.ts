import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BridgeLiveness, parseTmuxSessions, tmuxAnswerFromError, type TmuxAnswer } from "../daemon/bridge-liveness.js";

// An agent's harness can leave a process behind that holds a bridge bound as
// the agent (Claude Code's spare, after a session is exited with its jobs
// kept). Whether the agent is live is tmux's answer, not that bridge's
// (claude-b6tlke46:57).

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

const on = (server: number | null, ...sessions: string[]): TmuxAnswer => ({ server, sessions: new Set(sessions) });
const alive = on(100, "claude-a");
const gone = on(null);

function harness(answers: TmuxAnswer[], opts: { spawned?: boolean; seenOn?: number; running?: number[] } = {}) {
  const ended: string[] = [];
  let asked = 0;
  let seenOn: number | null = opts.seenOn ?? null;
  const liveness = new BridgeLiveness({
    spawned: () => opts.spawned ?? true,
    onGone: (nid) => ended.push(nid),
    serverOf: () => seenOn,
    rememberServer: (_nid, pid) => void (seenOn = pid),
    ask: () => answers[Math.min(asked++, answers.length - 1)]!,
    processAlive: (pid) => (opts.running ?? []).includes(pid),
    recheckMs: [5, 5],
  });
  return { liveness, gone: ended, asked: () => asked, seenOn: () => seenOn };
}

describe("reading tmux's answer", () => {
  it("takes the server's pid and every session name", () => {
    assert.deepEqual(parseTmuxSessions("1971\nclaude-a\nmy notes\n"), on(1971, "claude-a", "my notes"));
    assert.deepEqual(parseTmuxSessions("1971\n"), on(1971), "exit-empty off: a server with no sessions");
    assert.equal(parseTmuxSessions(""), null);
  });

  it("takes no server running as an answer, and any other failure as none", () => {
    assert.deepEqual(tmuxAnswerFromError({ status: 1, stderr: "no server running on /tmp/tmux-501/default\n" }), on(null));
    assert.equal(tmuxAnswerFromError({ status: 1, stderr: "error connecting to /tmp/tmux-501/default (No such file or directory)" }), null);
    assert.equal(tmuxAnswerFromError({ status: null, stderr: "" }), null);
    assert.equal(tmuxAnswerFromError(Object.assign(new Error("ENOENT"), { code: "ENOENT" })), null);
  });
});

describe("whether a session is running", () => {
  it("matches the whole name, and remembers the server it was seen on", () => {
    const h = harness([alive]);
    assert.equal(h.liveness.state("claude-a"), "alive");
    assert.equal(h.seenOn(), 100);
    assert.equal(harness([alive]).liveness.state("claude"), "gone");
  });

  // tmux's socket file swept from /tmp, and the next spawn started a second
  // server there, which knows none of the first one's sessions
  // (claude-9mblxjpo:6, finding 2).
  it("is unknown when another server answers while the session's own still runs", () => {
    const h = harness([on(200, "claude-b")], { seenOn: 100, running: [100, 200] });
    assert.equal(h.liveness.state("claude-a"), "unknown");
    assert.equal(h.liveness.refuses("claude-a"), false);
    assert.equal(harness([gone], { seenOn: 100, running: [100] }).liveness.state("claude-a"), "unknown", "the second server has exited since");
  });

  it("when tmux can't answer, is gone only if its server is known to have exited", () => {
    assert.equal(harness([null], { seenOn: 100 }).liveness.state("claude-a"), "gone");
    assert.equal(harness([null], { seenOn: 100, running: [100] }).liveness.state("claude-a"), "unknown");
    assert.equal(harness([null]).liveness.state("claude-a"), "unknown", "no server recorded");
  });

  it("is gone when its own server says so, or has exited", () => {
    assert.equal(harness([on(100)], { seenOn: 100, running: [100] }).liveness.state("claude-a"), "gone", "exit-empty off");
    assert.equal(harness([on(100, "claude-b")], { seenOn: 100, running: [100] }).liveness.state("claude-a"), "gone");
    assert.equal(harness([on(200, "claude-b")], { seenOn: 100, running: [200] }).liveness.state("claude-a"), "gone");
    assert.equal(harness([gone], { seenOn: 100 }).liveness.state("claude-a"), "gone");
  });
});

describe("a bridge closing", () => {
  it("ends the agent at once when its session is already gone", () => {
    const h = harness([gone]);
    h.liveness.bridgeClosed("claude-a");
    assert.deepEqual(h.gone, ["claude-a"]);
  });

  it("looks again, since the bridge closes a moment before the pane does", async () => {
    const h = harness([alive, gone]);
    h.liveness.bridgeClosed("claude-a");
    assert.deepEqual(h.gone, []);
    await tick(40);
    assert.deepEqual(h.gone, ["claude-a"]);
    assert.equal(h.asked(), 2, "and stops asking once it knows");
  });

  it("leaves a session that stays alive, or can't be asked about, alone", async () => {
    for (const answer of [alive, null]) {
      const h = harness([answer]);
      h.liveness.bridgeClosed("claude-a");
      await tick(60);
      assert.deepEqual(h.gone, []);
      assert.equal(h.asked(), 3, "once, then each recheck, then no more");
    }
  });

  it("never asks tmux about an external, which has no session", async () => {
    const h = harness([gone], { spawned: false });
    h.liveness.bridgeClosed("external-a");
    assert.equal(h.liveness.refuses("external-a"), false);
    await tick(20);
    assert.deepEqual(h.gone, []);
    assert.equal(h.asked(), 0);
  });

  it("asks nothing after the daemon shuts down", async () => {
    const h = harness([alive, gone]);
    h.liveness.bridgeClosed("claude-a");
    h.liveness.close();
    await tick(40);
    assert.deepEqual(h.gone, []);
  });
});

describe("a bridge dialing", () => {
  it("is refused only when the session is known to be gone", () => {
    assert.equal(harness([gone]).liveness.refuses("claude-a"), true);
    assert.equal(harness([alive]).liveness.refuses("claude-a"), false);
    assert.equal(harness([null]).liveness.refuses("claude-a"), false);
  });
});
