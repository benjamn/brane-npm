/**
 * Whether a spawned agent is live is its tmux session's answer, not its
 * bridges'.
 *
 * A narrative's bridges used to decide it between them: the daemon looked at
 * tmux only when the *last* one closed. But a process the agent's harness
 * leaves behind inherits the agent's environment, identity and secret
 * included, and can start a bridge of its own. Claude Code does exactly that
 * when a session is exited with its background jobs kept: it starts a
 * service with a spare Claude process, whose `brane mcp` connects as the
 * agent and stays connected, so the exited agent looked live for as long as
 * the spare ran (claude-b6tlke46:55, :57).
 *
 * So every bridge close asks tmux, whoever else is connected, and a bridge
 * that dials for a session that is gone is refused. Externals have no tmux
 * session and are judged by their bridges alone, as before.
 */
import { execFileSync } from "node:child_process";
import { resolveTmux } from "../tmux.js";

/** `unknown` is never a reason to cut off a connected bridge. */
export type SessionState = "alive" | "gone" | "unknown";

/** What tmux said: which server answered (null: none is running) and the
 *  sessions it has. Null when tmux could not answer: not installed, timed
 *  out, its socket file swept from /tmp under a running server. */
export type TmuxAnswer = { server: number | null; sessions: ReadonlySet<string> } | null;

/** The server's pid comes from a command of its own, not from the session
 *  lines: with `exit-empty off` a server outlives its last session, and has
 *  no lines to read it from. */
export const ASK_TMUX_ARGS: readonly string[] = ["display-message", "-p", "#{pid}", ";", "list-sessions", "-F", "#{session_name}"];

/** Parse what `ASK_TMUX_ARGS` prints: the pid, then a session name a line. */
export function parseTmuxSessions(stdout: string): TmuxAnswer {
  const [pid, ...names] = stdout.split("\n");
  if (!pid || !/^\d+$/.test(pid)) return null;
  return { server: Number(pid), sessions: new Set(names.filter(Boolean)) };
}

/** Only tmux saying there is no server is an answer. */
export function tmuxAnswerFromError(err: unknown): TmuxAnswer {
  const { status, stderr } = (err ?? {}) as { status?: number | null; stderr?: Buffer | string };
  return status === 1 && /no server running/.test(String(stderr ?? "")) ? { server: null, sessions: new Set() } : null;
}

export function askTmux(): TmuxAnswer {
  try {
    return parseTmuxSessions(
      execFileSync(resolveTmux(), [...ASK_TMUX_ARGS], {
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf-8",
        timeout: 5_000,
      }),
    );
  } catch (err) {
    return tmuxAnswerFromError(err);
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** An exiting agent closes its bridge a moment before its pane, and with it
 *  the session, is gone, so a close that finds tmux alive looks again. */
export const RECHECK_MS: readonly number[] = [1_000, 5_000, 30_000];

export interface BridgeLivenessDeps {
  /** True for an agent brane launched in tmux; false for an external. */
  spawned: (nid: string) => boolean;
  /** The session is gone: close what is still connected, mark it ended. */
  onGone: (nid: string) => void;
  /** The tmux server `nid`'s session was last seen on. Kept in the database:
   *  a daemon restart, when every bridge dials again, is when it matters. */
  serverOf: (nid: string) => number | null;
  rememberServer: (nid: string, pid: number) => void;
  ask?: () => TmuxAnswer;
  processAlive?: (pid: number) => boolean;
  recheckMs?: readonly number[];
}

export class BridgeLiveness {
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly deps: BridgeLivenessDeps) {}

  /** Whether `nid`'s tmux session is running.
   *
   *  "Not here" from one server says nothing about a session on another. When
   *  tmux's socket file is swept, the next spawn starts a second server at the
   *  same path, and that one knows none of the first one's sessions, all still
   *  running. So it counts as gone only if the server the session was last
   *  seen on is the one answering, or has itself exited (claude-9mblxjpo:6). */
  state(nid: string): SessionState {
    const answer = (this.deps.ask ?? askTmux)();
    const seenOn = this.deps.serverOf(nid);
    const running = this.deps.processAlive ?? processAlive;
    // No answer, but the session can't have outlived its server.
    if (!answer) return seenOn !== null && !running(seenOn) ? "gone" : "unknown";
    if (answer.sessions.has(nid)) {
      if (answer.server !== null && answer.server !== seenOn) this.deps.rememberServer(nid, answer.server);
      return "alive";
    }
    if (seenOn !== null && seenOn !== answer.server && running(seenOn)) return "unknown";
    return "gone";
  }

  private gone(nid: string): boolean {
    return this.deps.spawned(nid) && this.state(nid) === "gone";
  }

  /** Whether to refuse a bridge dialing as `nid`. */
  refuses(nid: string): boolean {
    return this.gone(nid);
  }

  /** One of `nid`'s bridges closed. A newer close restarts the rechecks. */
  bridgeClosed(nid: string): void {
    if (!this.deps.spawned(nid)) return;
    clearTimeout(this.timers.get(nid));
    this.timers.delete(nid);
    this.check(nid, 0);
  }

  private check(nid: string, attempt: number): void {
    if (this.gone(nid)) {
      this.deps.onGone(nid);
      return;
    }
    const delay = (this.deps.recheckMs ?? RECHECK_MS)[attempt];
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      this.timers.delete(nid);
      this.check(nid, attempt + 1);
    }, delay);
    timer.unref();
    this.timers.set(nid, timer);
  }

  close(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
