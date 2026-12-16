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
 *   wakes the agent. An ongoing watch (`--ongoing`) also writes one each
 *   time its output says something new, up to a cap.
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
  /** `--fail`: a line matching it ends the watch as failed. */
  fail_re: string | null;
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
  /** The lines a failed watch's event quotes, as JSON (`WatchExcerpt`). */
  excerpt: string | null;
  /** 1 for `--ongoing`: new output wakes the agent and the watch runs on. */
  ongoing: number;
  /** Where the command runs, so `resume` can run it there again. */
  cwd: string | null;
  /** How many mid-run events it has written: also the number of the last
   *  batch accepted, which is what makes a retried report harmless. */
  wakes: number;
  /** The last line it woke on, so a resumed watch stays quiet until its
   *  output says something else. */
  last_woke: string | null;
  /** When it passed its cap on wakes; only its end wakes after that. */
  muted_at: number | null;
  /** The ended watch this one carries on from (`brane watch resume`). */
  resumed_from: number | null;
}

/** New output from an ongoing watch, as its process reports it. `batch`
 *  counts up from 1 and is kept across retries, so a report whose answer
 *  was lost is not written twice. `dropped` is how many earlier lines of
 *  the batch were left out. */
export interface WatchWake {
  batch: number;
  lines: ExcerptLine[];
  dropped: number;
  /** The batch's last line, for `last_woke`. */
  last: string;
}

/** One quoted line of output, with its line number in the log (what
 *  `brane watch log` numbers it) and, for a line repeated back to back,
 *  how many times it came. */
export interface ExcerptLine {
  n: number;
  text: string;
  repeat?: number;
}

/** What a watch's process quotes from its output for the end event: the
 *  last few non-empty lines, and the first that reads like an error, which
 *  is often the cause where the last lines are the summary. */
export interface WatchExcerpt {
  lines: ExcerptLine[];
  first_error?: ExcerptLine;
  /** The log stopped at its size cap after this many whole lines; a
   *  quoted line past it is not in the log. */
  log_stopped_at?: number;
}

/** How many lines an excerpt keeps from the end of the output, and how
 *  long each may be: shorter than `last_line`, so the worst case of six
 *  lines stays near a kilobyte. The log has the rest. */
export const EXCERPT_LINES = 5;
export const EXCERPT_LINE_CHARS = 200;

/** A line a test runner prints for a pass, or to start a test: `✔ name`,
 *  `ok 12 - name`, jest's `PASS`, Go's `=== RUN` and `--- PASS:`,
 *  cargo's `test name ... ok`, pytest's `name PASSED [ 50%]`. Its name may
 *  say "error" (`✔ MCP tool errors use sendToolError`, `TestParseError`),
 *  and it is still a pass. */
const PASS_LINE_RE =
  /^\s*(?:[✔✓√]|ok\b|PASS(?:ED)?\b|=== RUN\b|--- PASS\b)|\.\.\. ok\s*$|\bPASSED(?:\s+\[\s*\d+%\])?\s*$/;
/** Markers that open a failure, whatever words follow them. */
const FAIL_MARK_RE = /^\s*(?:[✖✗✘]|not ok\b)|\bERR!|Segmentation fault|\(core dumped\)/;
/** An error type in CamelCase (`AssertionError`, `TypeError`), which the
 *  word test below misses because `Error` is not a word of its own there. */
const ERROR_TYPE_RE = /\b[A-Z][A-Za-z]*Error\b/;
/** An error word, but not as a zero count on either side (cargo's `0
 *  failed`, node's `fail 0`, `errors: 0`, `Failed: 0, Passed: 12`), nor
 *  as part of a hyphenated name (`error-chain`). A count after the word is
 *  a lone `0` that ends the line or a list item: `failed 0.5s` and
 *  `error: 0 is not a valid id` are errors. */
const ERROR_WORD_RE =
  /(?<!\b(?:0|no) )\b(?:errors?|fail(?:s|ed|ure|ures|ing)?|panic(?:s|ked)?|exception|traceback|fatal)\b(?!-)(?!:?\s*0(?=\s*$|[,;)\]]))/i;

/** Whether a line reads like an error, for an excerpt's `first_error`:
 *  the cause, where the last lines are usually the summary. A pass is
 *  never one, whatever its name says, and neither is a zero count, so a
 *  suite's own passing tests cannot be quoted as its failure, which is
 *  the mistake the excerpt exists to stop (claude-zpcyprxx:69). */
export function looksLikeError(line: string): boolean {
  if (PASS_LINE_RE.test(line)) return false;
  return FAIL_MARK_RE.test(line) || ERROR_TYPE_RE.test(line) || ERROR_WORD_RE.test(line);
}

/** How a watch ended.
 *
 * - `exit`: the command exited (or was killed by a signal it was not sent
 *   by the watch).
 * - `until`: a line matched `--until`, and the command was stopped.
 * - `fail`: a line matched `--fail`, and the command was stopped. A
 *   failure, like a non-zero exit: the verdict the agent asked for.
 * - `timeout`: it outlived `--timeout`. When the daemon is the one that
 *   noticed, the watch's process had stopped reporting.
 * - `stopped`: `brane watch stop`, by the arming agent or the operator.
 * - `interrupted`: the watch's own process was told to stop (the harness
 *   killed the background job, or ^C).
 * - `error`: the command could not be started.
 * - `lost`: the watch's process went away without a word (`kill -9`, a
 *   crash, a reboot): the line it holds open to the daemon dropped and did
 *   not come back. Only the daemon writes it. */
export type WatchEndKind = "exit" | "until" | "fail" | "timeout" | "stopped" | "interrupted" | "error" | "lost";

export const WATCH_END_KINDS: readonly WatchEndKind[] = ["exit", "until", "fail", "timeout", "stopped", "interrupted", "error", "lost"];

/** One hour: ordinary CI runs pass 30 minutes. A default protects every
 *  agent, where a rule protects only the ones that remember it. */
export const DEFAULT_WATCH_TIMEOUT_MS = 60 * 60 * 1000;
/** A week. Past that a watch is a service, not a wait. */
export const MAX_WATCH_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
/** An ongoing watch's default: it is armed to outlast its agent, and what
 *  bounds its cost is the cap on wakes, not its life. */
export const DEFAULT_ONGOING_TIMEOUT_MS = MAX_WATCH_TIMEOUT_MS;
/** How many times an hour an ongoing watch may wake its agent. Past it the
 *  watch is muted for good: each wake re-reads the agent's whole context. */
export const DEFAULT_MAX_WAKES_PER_HOUR = 20;
/** The most lines one wake quotes; the log has the rest. */
export const WAKE_LINES = 10;
/** How much of a line decides whether the next one repeats it. */
export const WAKE_COMPARE_CHARS = 2_000;
/** How long a watch's process may be out of touch before its watch is
 *  `lost`: long enough for a daemon restart, which it re-dials after. */
export const WATCH_LOST_GRACE_MS = 60_000;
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
  fail?: string | null;
  timeoutMs?: number;
  ongoing?: boolean;
  cwd?: string | null;
  resumedFrom?: number | null;
  lastWoke?: string | null;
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
  fail?: unknown;
  timeoutMs?: unknown;
  ongoing?: unknown;
}):
  | { command: string[]; label: string | null; until: string | null; fail: string | null; timeoutMs: number; ongoing: boolean }
  | { error: string } {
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
  const until = validRegex("until", opts.until);
  if (typeof until === "object" && until !== null) return until;
  const fail = validRegex("fail", opts.fail);
  if (typeof fail === "object" && fail !== null) return fail;
  if (opts.ongoing !== undefined && typeof opts.ongoing !== "boolean") return { error: "ongoing must be true or false" };
  const ongoing = opts.ongoing === true;
  let timeoutMs = ongoing ? DEFAULT_ONGOING_TIMEOUT_MS : DEFAULT_WATCH_TIMEOUT_MS;
  if (opts.timeoutMs !== undefined && opts.timeoutMs !== null) {
    if (typeof opts.timeoutMs !== "number" || !Number.isInteger(opts.timeoutMs) || opts.timeoutMs <= 0) {
      return { error: "timeout_ms must be a positive integer" };
    }
    if (opts.timeoutMs > MAX_WATCH_TIMEOUT_MS) return { error: "timeout is longer than a week" };
    timeoutMs = opts.timeoutMs;
  }
  return { command: command as string[], label, until, fail, timeoutMs, ongoing };
}

/** `--until` or `--fail` as arming sends it: absent, or a regex that
 *  compiles. */
function validRegex(name: string, value: unknown): string | null | { error: string } {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value === "") return { error: `${name} must be a non-empty regex` };
  try {
    new RegExp(value);
  } catch (err) {
    return { error: `${name} is not a valid regex: ${err instanceof Error ? err.message : String(err)}` };
  }
  return value;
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
        `INSERT INTO watches (narrative_id, armed_by, label, command, until_re, fail_re, timeout_ms, secret_hash, armed_at, deadline_at, ongoing, cwd, resumed_from, last_woke)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        opts.narrativeId,
        opts.armedBy,
        opts.label ?? null,
        JSON.stringify(opts.command),
        opts.until ?? null,
        opts.fail ?? null,
        timeoutMs,
        hashWatchSecret(secret),
        now,
        now + timeoutMs,
        opts.ongoing ? 1 : 0,
        opts.cwd ?? null,
        opts.resumedFrom ?? null,
        opts.lastWoke ?? null,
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
  excerpt?: WatchExcerpt | null;
  now?: number;
}

/** End a running watch. The first end wins: returns the ended row, or null
 *  if it had already ended (a stop racing the process's own report). */
export function endWatch(db: Database.Database, id: number, end: WatchEnd): WatchRow | null {
  const now = end.now ?? Date.now();
  const info = db
    .prepare(
      `UPDATE watches SET ended_at = ?, end_kind = ?, exit_code = ?, signal = ?, ended_by = ?, last_line = ?, excerpt = ?
        WHERE id = ? AND ended_at IS NULL`,
    )
    .run(
      now,
      end.kind,
      end.exitCode ?? null,
      end.signal ?? null,
      end.by ?? null,
      end.lastLine === undefined || end.lastLine === null ? null : clipLine(end.lastLine),
      end.excerpt ? JSON.stringify(end.excerpt) : null,
      id,
    );
  return info.changes === 1 ? readWatch(db, id) : null;
}

/** Record a wake: its batch number, and the line it ended on. */
export function noteWake(db: Database.Database, id: number, batch: number, last: string): void {
  db.prepare("UPDATE watches SET wakes = ?, last_woke = ? WHERE id = ?").run(batch, last.slice(0, WAKE_COMPARE_CHARS), id);
}

export function muteWatch(db: Database.Database, id: number, now: number): void {
  db.prepare("UPDATE watches SET muted_at = ? WHERE id = ? AND muted_at IS NULL").run(now, id);
}

/** The watch that carried on from this one, if any did. */
export function resumedAs(db: Database.Database, id: number): number | null {
  const row = db.prepare("SELECT id FROM watches WHERE resumed_from = ? ORDER BY id DESC LIMIT 1").get(id) as { id: number } | undefined;
  return row?.id ?? null;
}

/** Watches that were cut off rather than finished (`lost`, `interrupted`)
 *  and that nothing has carried on from: what an agent coming back may want
 *  to resume. Newest first, and only this week's. */
export function resumableWatches(db: Database.Database, nid: string, now = Date.now()): WatchRow[] {
  return db
    .prepare(
      `SELECT * FROM watches w WHERE end_kind IN ('lost', 'interrupted') AND (narrative_id = ? OR armed_by = ?) AND ended_at > ?
         AND NOT EXISTS (SELECT 1 FROM watches r WHERE r.resumed_from = w.id)
       ORDER BY id DESC LIMIT 8`,
    )
    .all(nid, nid, now - MAX_WATCH_TIMEOUT_MS) as WatchRow[];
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
    ...(row.fail_re ? { fail: row.fail_re } : {}),
    ...(row.ongoing ? { ongoing: true, wakes: row.wakes } : {}),
    ...(row.muted_at !== null ? { muted_at: row.muted_at } : {}),
    ...(row.resumed_from !== null ? { resumed_from: row.resumed_from } : {}),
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

/** One line as a watch's process sent it, clipped; null if malformed. */
function quotableLine(v: unknown): ExcerptLine | null {
  if (typeof v !== "object" || v === null) return null;
  const { n, text, repeat } = v as Record<string, unknown>;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || typeof text !== "string") return null;
  return {
    n,
    text: clipLine(text, EXCERPT_LINE_CHARS),
    ...(typeof repeat === "number" && Number.isInteger(repeat) && repeat > 1 ? { repeat } : {}),
  };
}

/** A wake as a watch's process sent it, checked and cut to its bounds, or
 *  null if malformed. */
export function validateWake(raw: unknown): WatchWake | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { batch, lines, dropped, last } = raw as Record<string, unknown>;
  if (typeof batch !== "number" || !Number.isInteger(batch) || batch < 1) return null;
  if (!Array.isArray(lines) || lines.length === 0 || typeof last !== "string") return null;
  const kept = lines.slice(-WAKE_LINES).map(quotableLine);
  if (kept.some((l) => l === null)) return null;
  const before = typeof dropped === "number" && Number.isInteger(dropped) && dropped > 0 ? dropped : 0;
  return { batch, lines: kept as ExcerptLine[], dropped: before + (lines.length - kept.length), last };
}

/** What an ongoing watch writes mid-run: the new line, or a block of them. */
export function watchWakeText(row: WatchRow, wake: WatchWake): string {
  const name = watchName(row);
  if (wake.lines.length === 1 && wake.dropped === 0) return `${name}: ${codeSpan(wake.lines[0].text)}`;
  const more = wake.dropped > 0 ? `\n${wake.dropped} earlier not shown; more: ${codeSpan(`brane watch log ${row.id}`)}` : "";
  return `${name}: ${wake.lines.length + wake.dropped} new lines\n${quoteBlock({ first: null, last: wake.lines })}${more}`;
}

/** What it writes instead, once, on passing its cap. */
export function watchMutedText(row: WatchRow, cap: number): string {
  return (
    `${watchName(row)} is muted: it woke you ${cap} times within an hour. It runs on, and its end will still wake you. ` +
    `Read it with ${codeSpan(`brane watch log ${row.id}`)}, or stop it with ${codeSpan(`brane watch stop ${row.id}`)}`
  );
}

/** `watch 7 (ci)`. */
export function watchName(row: Pick<WatchRow, "id" | "label">): string {
  return `watch ${row.id}${row.label ? ` (${row.label})` : ""}`;
}

/** An excerpt as a watch's process sent it, checked and cut to what one
 *  may hold: at most `EXCERPT_LINES` lines, each clipped as `last_line`
 *  is. Null for anything malformed or empty; an excerpt is a courtesy, and
 *  a bad one never costs the watch its end. */
export function validateExcerpt(raw: unknown): WatchExcerpt | null {
  const line = quotableLine;
  if (typeof raw !== "object" || raw === null) return null;
  const { lines, first_error, log_stopped_at } = raw as Record<string, unknown>;
  const kept = Array.isArray(lines) ? lines.slice(-EXCERPT_LINES).map(line) : [];
  if (kept.some((l) => l === null)) return null;
  const first = first_error === undefined || first_error === null ? null : line(first_error);
  if (kept.length === 0 && !first) return null;
  const stopped = typeof log_stopped_at === "number" && Number.isInteger(log_stopped_at) && log_stopped_at >= 0 ? log_stopped_at : null;
  return {
    lines: kept as ExcerptLine[],
    ...(first ? { first_error: first } : {}),
    ...(stopped !== null ? { log_stopped_at: stopped } : {}),
  };
}

/** A stored excerpt, or null. */
export function readExcerpt(row: Pick<WatchRow, "excerpt">): WatchExcerpt | null {
  if (!row.excerpt) return null;
  try {
    return validateExcerpt(JSON.parse(row.excerpt));
  } catch {
    return null;
  }
}

/** Whether a watch's end is one its agent has to look into: the command
 *  failed, matched `--fail`, ran out of time, or was cut short. A clean
 *  exit, `--until` and a deliberate stop are not. */
export function watchFailed(row: Pick<WatchRow, "end_kind" | "exit_code">): boolean {
  switch (row.end_kind) {
    case "exit":
      return row.exit_code !== 0;
    case "fail":
    case "timeout":
    case "interrupted":
    case "lost":
      return true;
    default:
      return false;
  }
}

/** What a failed watch's event quotes: its first error, when that is not
 *  already among the last lines, then the last lines. Null when there is
 *  nothing to quote, or the watch did not fail. */
export function quotedLines(
  row: WatchRow,
): { first: ExcerptLine | null; last: ExcerptLine[]; logStoppedAt: number | null } | null {
  if (!watchFailed(row)) return null;
  const excerpt = readExcerpt(row);
  if (!excerpt) return null;
  const { lines, first_error } = excerpt;
  const first = first_error && !lines.some((l) => l.n === first_error.n) ? first_error : null;
  const all = first ? [first, ...lines] : lines;
  // Said only when it matters: when a quoted line is past it.
  const cut = excerpt.log_stopped_at;
  const logStoppedAt = cut !== undefined && all.some((l) => l.n > cut) ? cut : null;
  return { first, last: lines, logStoppedAt };
}

/** Quoted lines as a fenced block: right-aligned numbers, `…` between the
 *  first error and the last lines when lines lie between them, `×n` on a
 *  line repeated back to back. The fence outruns any backticks in the
 *  output, which is content, never markdown. */
function quoteBlock({ first, last }: { first: ExcerptLine | null; last: ExcerptLine[] }): string {
  const all = first ? [first, ...last] : last;
  const width = String(Math.max(...all.map((l) => l.n))).length;
  const row = (l: ExcerptLine) => `${String(l.n).padStart(width)}: ${l.text}${l.repeat ? `  ×${l.repeat}` : ""}`;
  const body: string[] = [];
  if (first) {
    body.push(row(first));
    if (last.length > 0 && last[0].n > first.n + 1) body.push(`${" ".repeat(width)}  …`);
  }
  body.push(...last.map(row));
  const text = body.join("\n");
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

/** Cut one line of output to what a stored line may hold. */
export function clipLine(line: string, max = MAX_WATCH_LINE_CHARS): string {
  const flat = line.replace(/[\r\n]+/g, " ").trimEnd();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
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

/** `12m 3s`, `1h 2m`, `3d 4h`, `850ms`. */
export function formatElapsed(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  if (h >= 48) return h % 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${h / 24}d`;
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

/** Which watch, and how it ended after how long: `watch 7 (ci) exited 1
 *  after 12m`. */
export function watchHeadline(row: WatchRow): string {
  const name = watchName(row);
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
    case "fail":
      what = `matched --fail after ${elapsed}`;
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
    case "lost":
      what = `was lost after ${elapsed}: its process went away without reporting. To run it again: ${codeSpan(`brane watch resume ${row.id}`)}`;
      break;
    case "error":
      what = "could not start";
      break;
    default:
      what = `ended after ${elapsed}`;
  }
  return `${name} ${what}`;
}

/** Where to read the rest: the command itself, at the moment an agent
 *  needs it, which is the cheapest way to teach it. Only when there is a
 *  log that may have something in it: a command that never started has
 *  none, and one whose process reported no output left it empty. A watch
 *  ended from outside (a stop, or the daemon's deadline after its process
 *  went quiet) carries no report of its output, and its log may hold an
 *  hour of it, so it always gets one (claude-vim63yig:30). */
function moreHint(row: WatchRow): string | null {
  if (!row.log_path || row.end_kind === "error") return null;
  const endedOutside = row.ended_by !== null;
  if (!endedOutside && !row.last_line && !row.excerpt) return null;
  return `more: ${codeSpan(`brane watch log ${row.id}`)}`;
}

/** The one line a watch's end writes into its narrative. It is what an
 *  agent wakes to, so it says what happened, how long it took, and the
 *  output's last line, which is often all a clean exit needs. */
export function watchEventText(row: WatchRow): string {
  // A failure quotes its lines, the last among them, so the headline
  // need not repeat it.
  const quoted = quotedLines(row);
  const more = moreHint(row);
  if (quoted) {
    const cut =
      quoted.logStoppedAt !== null
        ? `\nThe log stopped at its size cap after line ${quoted.logStoppedAt}; later lines are not in it.`
        : "";
    return `${watchHeadline(row)}\n${quoteBlock(quoted)}${cut}${more ? `\n${more}` : ""}`;
  }
  return `${watchEndLine(row)}${more ? ` · ${more}` : ""}`;
}

/** The end in one line: the headline and the output's last line. What a
 *  failed watch's row shows as its error, where a fenced block would be
 *  drawn as plain text beside a tail that already has those lines. */
export function watchEndLine(row: WatchRow): string {
  const line = row.last_line ? `: ${codeSpan(row.last_line)}` : "";
  return `${watchHeadline(row)}${line}`;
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
      ...(row.fail_re ? { fail: row.fail_re } : {}),
      timeout_ms: row.timeout_ms,
      ...(row.ongoing ? { ongoing: true } : {}),
      ...(row.resumed_from !== null ? { resumed_from: row.resumed_from } : {}),
      ...(row.log_path ? { log: row.log_path } : {}),
      ...(row.armed_by !== row.narrative_id ? { armed_by: row.armed_by } : {}),
    },
  };
}

/** The status a watch's row ends in. A watch that ran and was stopped on
 *  purpose did not fail; one whose command failed, matched `--fail`, ran
 *  out of time, or never started did. */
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
