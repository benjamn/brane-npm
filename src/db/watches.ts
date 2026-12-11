/**
 * Watches (docs/watch.md): a command `brane watch` runs on an agent's
 * behalf, so the agent can return to `listen` and be woken when it ends
 * rather than `sleep`-polling for it.
 *
 * A watch has three records, each with one job:
 *
 * - **this row**, the watch's own state: who armed it, where its end lands,
 *   its deadline, how it ended, and its credential;
 * - **a `tool_uses` row** in the arming narrative, which is what the app
 *   shows: a long-running tool call whose output is a bounded, rolling tail;
 * - **one `watch` event** in that narrative when it ends, which is what
 *   wakes the agent.
 *
 * The credential is a secret minted at arming and stored here by hash only.
 * It is good for this one watch while it runs (its output, its end, and
 * holding the stop line open) and for nothing else: the token ring never
 * sees it, so presented as a bearer token it opens no route at all. It
 * dies when the watch ends. It exists because the producer cannot keep its
 * agent's token: every launch, a revive included, revokes the previous one
 * (docs/token-rotation.md#agent-tokens), and a watch outlives that.
 *
 * Rows are ended, never deleted.
 */

import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import type Database from "better-sqlite3";

export interface WatchRow {
  id: number;
  /** Where the row and the event land: the arming agent's own narrative,
   *  or the one the operator named with `--into`. */
  narrative_id: string;
  /** The arming narrative, or `operator` for this machine's shell. */
  armed_by: string;
  label: string | null;
  /** The command's argv, as JSON. */
  command: string;
  until_re: string | null;
  timeout_ms: number;
  secret_hash: string;
  log_path: string | null;
  armed_at: number;
  deadline_at: number;
  ended_at: number | null;
  end_kind: WatchEndKind | null;
  exit_code: number | null;
  signal: string | null;
  ended_by: string | null;
  last_line: string | null;
  event_seq: number | null;
}

/** How a watch ended.
 *
 * - `exit`: the command exited (or was killed by a signal it was not sent
 *   by the watch).
 * - `until`: a line matched `--until`, and the command was stopped.
 * - `timeout`: it outlived `--timeout`. When the daemon is the one that
 *   noticed, the watch's process had stopped reporting.
 * - `stopped`: `brane watch stop`, by the arming agent or the operator.
 * - `interrupted`: the watch's own process was told to stop (the harness
 *   killed the background job, or ^C).
 * - `error`: the command could not be started. */
export type WatchEndKind = "exit" | "until" | "timeout" | "stopped" | "interrupted" | "error";

export const WATCH_END_KINDS: readonly WatchEndKind[] = ["exit", "until", "timeout", "stopped", "interrupted", "error"];

/** One hour: ordinary CI runs pass 30 minutes. A default protects every
 *  agent, where a rule protects only the ones that remember it. */
export const DEFAULT_WATCH_TIMEOUT_MS = 60 * 60 * 1000;
/** A week. Past that a watch is a service, not a wait. */
export const MAX_WATCH_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
/** How many watches one narrative may have running at once. */
export const DEFAULT_MAX_RUNNING_WATCHES = 8;
/** How long past its deadline the daemon waits for the watch's own process
 *  to report a timeout before ending the watch itself. The process's report
 *  carries the output's last line; the daemon's cannot. */
export const WATCH_DEADLINE_GRACE_MS = 30_000;
/** Caps on what one watch may store, whatever its process sends. */
export const MAX_WATCH_TAIL_BYTES = 8 * 1024;
export const MAX_WATCH_LINE_CHARS = 300;
export const MAX_WATCH_LABEL_CHARS = 60;
export const MAX_WATCH_COMMAND_BYTES = 8 * 1024;

export function hashWatchSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

/** The `tool_uses` key of a watch's row. */
export function watchToolUseKey(id: number): string {
  return `watch:${id}`;
}

/** The `source` stamped on a watch's event: not the arming narrative, so
 *  the event is an arrival that wakes its `listen`, and not the operator. */
export function watchSource(id: number): string {
  return `watch:${id}`;
}

export function watchArgv(row: Pick<WatchRow, "command">): string[] {
  try {
    const argv = JSON.parse(row.command);
    return Array.isArray(argv) ? argv.map(String) : [String(argv)];
  } catch {
    return [row.command];
  }
}

/** A single argv word as a shell would want it typed. */
function shellWord(arg: string): string {
  if (arg !== "" && !/[\s'"$`\\|&;<>()*?!#~]/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function commandLine(argv: readonly string[]): string {
  return argv.map(shellWord).join(" ");
}

export interface ArmWatchOpts {
  narrativeId: string;
  armedBy: string;
  command: string[];
  label?: string | null;
  until?: string | null;
  timeoutMs?: number;
  /** Where the full output is written: `<logDir>/<id>.log`. */
  logDir: string;
  maxRunning?: number;
  now?: number;
}

/** Validate what arming asks for, before anything is written. Pure, so the
 *  route's refusals are pinned by tests. */
export function validateArm(opts: {
  command: unknown;
  label?: unknown;
  until?: unknown;
  timeoutMs?: unknown;
}): { command: string[]; label: string | null; until: string | null; timeoutMs: number } | { error: string } {
  const { command } = opts;
  if (!Array.isArray(command) || command.length === 0 || !command.every((a) => typeof a === "string")) {
    return { error: "command must be a non-empty array of strings (brane watch -- <command…>)" };
  }
  if (command[0] === "") return { error: "command must name a program" };
  if (Buffer.byteLength(JSON.stringify(command)) > MAX_WATCH_COMMAND_BYTES) {
    return { error: `command is longer than ${MAX_WATCH_COMMAND_BYTES} bytes` };
  }
  let label: string | null = null;
  if (opts.label !== undefined && opts.label !== null) {
    if (typeof opts.label !== "string") return { error: "label must be a string" };
    label = opts.label.replace(/\s+/g, " ").trim() || null;
    if (label && label.length > MAX_WATCH_LABEL_CHARS) {
      return { error: `label is longer than ${MAX_WATCH_LABEL_CHARS} characters` };
    }
  }
  let until: string | null = null;
  if (opts.until !== undefined && opts.until !== null) {
    if (typeof opts.until !== "string" || opts.until === "") return { error: "until must be a non-empty regex" };
    try {
      new RegExp(opts.until);
    } catch (err) {
      return { error: `until is not a valid regex: ${err instanceof Error ? err.message : String(err)}` };
    }
    until = opts.until;
  }
  let timeoutMs = DEFAULT_WATCH_TIMEOUT_MS;
  if (opts.timeoutMs !== undefined && opts.timeoutMs !== null) {
    if (typeof opts.timeoutMs !== "number" || !Number.isInteger(opts.timeoutMs) || opts.timeoutMs <= 0) {
      return { error: "timeout_ms must be a positive integer" };
    }
    if (opts.timeoutMs > MAX_WATCH_TIMEOUT_MS) return { error: "timeout is longer than a week" };
    timeoutMs = opts.timeoutMs;
  }
  return { command: command as string[], label, until, timeoutMs };
}

/** Arm a watch: its row, and the secret its process will present. The
 *  secret is returned once and never stored. */
export function armWatch(
  db: Database.Database,
  opts: ArmWatchOpts,
): { row: WatchRow; secret: string } | { error: string; status: number } {
  const now = opts.now ?? Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_WATCH_TIMEOUT_MS;
  const maxRunning = opts.maxRunning ?? DEFAULT_MAX_RUNNING_WATCHES;
  const secret = randomBytes(32).toString("base64url");
  const txn = db.transaction(() => {
    const running = (
      db.prepare("SELECT COUNT(*) AS n FROM watches WHERE ended_at IS NULL AND narrative_id = ?").get(opts.narrativeId) as {
        n: number;
      }
    ).n;
    if (running >= maxRunning) {
      return {
        error: `${opts.narrativeId} already has ${running} watches running (watch.max_running is ${maxRunning}); stop one first (brane watch list, brane watch stop <id>)`,
        status: 429,
      };
    }
    const info = db
      .prepare(
        `INSERT INTO watches (narrative_id, armed_by, label, command, until_re, timeout_ms, secret_hash, armed_at, deadline_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        opts.narrativeId,
        opts.armedBy,
        opts.label ?? null,
        JSON.stringify(opts.command),
        opts.until ?? null,
        timeoutMs,
        hashWatchSecret(secret),
        now,
        now + timeoutMs,
      );
    const id = Number(info.lastInsertRowid);
    db.prepare("UPDATE watches SET log_path = ? WHERE id = ?").run(join(opts.logDir, `${id}.log`), id);
    return { row: readWatch(db, id)!, secret };
  });
  return txn();
}

export function readWatch(db: Database.Database, id: number): WatchRow | null {
  return (db.prepare("SELECT * FROM watches WHERE id = ?").get(id) as WatchRow | undefined) ?? null;
}

/** The running watch this secret was minted for, or null: wrong id, wrong
 *  secret, or the watch has ended and its secret with it. */
export function runningWatchBySecret(db: Database.Database, id: number, secret: string): WatchRow | null {
  const row = db
    .prepare("SELECT * FROM watches WHERE id = ? AND secret_hash = ? AND ended_at IS NULL")
    .get(id, hashWatchSecret(secret)) as WatchRow | undefined;
  return row ?? null;
}

/** Whether this secret was ever this watch's, ended or not: tells a late
 *  report from its own process ("already ended") apart from a stranger's. */
export function watchSecretMatches(db: Database.Database, id: number, secret: string): boolean {
  return db.prepare("SELECT 1 FROM watches WHERE id = ? AND secret_hash = ?").get(id, hashWatchSecret(secret)) !== undefined;
}

export interface WatchEnd {
  kind: WatchEndKind;
  exitCode?: number | null;
  signal?: string | null;
  /** Who ended it, for `stopped`: a narrative id or `operator`. */
  by?: string | null;
  lastLine?: string | null;
  now?: number;
}

/** End a running watch. The first end wins: returns the ended row, or null
 *  if it had already ended (a stop racing the process's own report). */
export function endWatch(db: Database.Database, id: number, end: WatchEnd): WatchRow | null {
  const now = end.now ?? Date.now();
  const info = db
    .prepare(
      `UPDATE watches SET ended_at = ?, end_kind = ?, exit_code = ?, signal = ?, ended_by = ?, last_line = ?
        WHERE id = ? AND ended_at IS NULL`,
    )
    .run(
      now,
      end.kind,
      end.exitCode ?? null,
      end.signal ?? null,
      end.by ?? null,
      end.lastLine === undefined || end.lastLine === null ? null : clipLine(end.lastLine),
      id,
    );
  return info.changes === 1 ? readWatch(db, id) : null;
}

export function setWatchEventSeq(db: Database.Database, id: number, seq: number): void {
  db.prepare("UPDATE watches SET event_seq = ? WHERE id = ?").run(seq, id);
}

/** Running watches, oldest first: all of them, or those that land in, or
 *  were armed by, one narrative. */
export function runningWatches(db: Database.Database, nid?: string): WatchRow[] {
  if (nid === undefined) {
    return db.prepare("SELECT * FROM watches WHERE ended_at IS NULL ORDER BY id").all() as WatchRow[];
  }
  return db
    .prepare("SELECT * FROM watches WHERE ended_at IS NULL AND (narrative_id = ? OR armed_by = ?) ORDER BY id")
    .all(nid, nid) as WatchRow[];
}

/** The most recent watches, running or ended, newest first. */
export function recentWatches(db: Database.Database, opts: { nid?: string; limit?: number } = {}): WatchRow[] {
  const limit = opts.limit ?? 20;
  if (opts.nid === undefined) {
    return db.prepare("SELECT * FROM watches ORDER BY id DESC LIMIT ?").all(limit) as WatchRow[];
  }
  return db
    .prepare("SELECT * FROM watches WHERE narrative_id = ? OR armed_by = ? ORDER BY id DESC LIMIT ?")
    .all(opts.nid, opts.nid, limit) as WatchRow[];
}

/** A watch as `whoami`, `GET /api/watches` and `brane watch list` show it:
 *  never its secret's hash. */
export function watchSummary(row: WatchRow): Record<string, unknown> {
  return {
    id: row.id,
    ...(row.label ? { label: row.label } : {}),
    command: commandLine(watchArgv(row)),
    narrative: row.narrative_id,
    armed_by: row.armed_by,
    armed_at: row.armed_at,
    deadline_at: row.deadline_at,
    ...(row.until_re ? { until: row.until_re } : {}),
    ...(row.log_path ? { log: row.log_path } : {}),
    ...(row.ended_at !== null
      ? {
          ended_at: row.ended_at,
          end: row.end_kind,
          ...(row.exit_code !== null ? { exit_code: row.exit_code } : {}),
          ...(row.signal ? { signal: row.signal } : {}),
          ...(row.event_seq !== null ? { event: `${row.narrative_id}:${row.event_seq}` } : {}),
        }
      : {}),
  };
}

/** Cut one line of output to what a stored line may hold. */
export function clipLine(line: string): string {
  const flat = line.replace(/[\r\n]+/g, " ").trimEnd();
  return flat.length > MAX_WATCH_LINE_CHARS ? `${flat.slice(0, MAX_WATCH_LINE_CHARS)}…` : flat;
}

/** Keep the last `MAX_WATCH_TAIL_BYTES` of a tail, starting on a line. */
export function clipTail(tail: string): string {
  const buf = Buffer.from(tail, "utf-8");
  if (buf.length <= MAX_WATCH_TAIL_BYTES) return tail;
  let start = buf.length - MAX_WATCH_TAIL_BYTES;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  const cut = buf.subarray(start).toString("utf-8");
  const nl = cut.indexOf("\n");
  return nl >= 0 && nl < cut.length - 1 ? cut.slice(nl + 1) : cut;
}

/** `12m 3s`, `1h 2m`, `850ms`. */
export function formatElapsed(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

/** Text as an inline code span, whatever backticks it holds: output is
 *  content, never markdown the app should render (a link, an image). */
function codeSpan(text: string): string {
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** Who ended a watch, in words. */
function byWhom(by: string | null): string {
  if (!by || by === "operator") return "the operator";
  return by;
}

/** The one line a watch's end writes into its narrative. It is what an
 *  agent wakes to, so it says what happened, how long it took, and the
 *  output's last line, which is often all a clean exit needs. */
export function watchEventText(row: WatchRow): string {
  const name = `watch ${row.id}${row.label ? ` (${row.label})` : ""}`;
  const elapsed = formatElapsed((row.ended_at ?? row.armed_at) - row.armed_at);
  let what: string;
  switch (row.end_kind) {
    case "exit":
      what =
        row.exit_code !== null
          ? `exited ${row.exit_code} after ${elapsed}`
          : `was killed by ${row.signal ?? "a signal"} after ${elapsed}`;
      break;
    case "until":
      what = `matched --until after ${elapsed}`;
      break;
    case "timeout":
      what = row.ended_by === "daemon"
        ? `timed out after ${elapsed}; its process had stopped reporting`
        : `timed out after ${elapsed}`;
      break;
    case "stopped":
      what = `was stopped by ${byWhom(row.ended_by)} after ${elapsed}`;
      break;
    case "interrupted":
      what = `was interrupted${row.signal ? ` (${row.signal})` : ""} after ${elapsed}`;
      break;
    case "error":
      what = "could not start";
      break;
    default:
      what = `ended after ${elapsed}`;
  }
  const line = row.last_line ? `: ${codeSpan(row.last_line)}` : "";
  return `${name} ${what}${line}`;
}

/** The `tool_uses` row's name and input for a watch. The app's arg line
 *  shows `command` (expo/components/ToolUseGroup.tsx, argSummary). */
export function watchToolUseInput(row: WatchRow): { name: string; input: Record<string, unknown> } {
  return {
    name: row.label ? `watch (${row.label})` : "watch",
    input: {
      command: commandLine(watchArgv(row)),
      watch: row.id,
      ...(row.label ? { label: row.label } : {}),
      ...(row.until_re ? { until: row.until_re } : {}),
      timeout_ms: row.timeout_ms,
      ...(row.log_path ? { log: row.log_path } : {}),
      ...(row.armed_by !== row.narrative_id ? { armed_by: row.armed_by } : {}),
    },
  };
}

/** The status a watch's row ends in. A watch that ran and was stopped on
 *  purpose did not fail; one whose command failed, ran out of time, or
 *  never started did. */
export function watchToolUseStatus(row: WatchRow): "pending" | "completed" | "failed" {
  if (row.ended_at === null) return "pending";
  switch (row.end_kind) {
    case "exit":
      return row.exit_code === 0 ? "completed" : "failed";
    case "until":
    case "stopped":
      return "completed";
    default:
      return "failed";
  }
}
