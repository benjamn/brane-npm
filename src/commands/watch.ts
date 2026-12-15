/**
 * `brane watch` (docs/watch.md): run a command for an agent, so it can go
 * back to `listen` and be woken when the command ends, instead of
 * `sleep`-polling for it.
 *
 * This process is the watch's producer. It arms the watch with the
 * caller's credential (an agent's token, or none from the shell), and from
 * then on presents only the secret the daemon handed back, which is good
 * for this one watch and survives the agent's revive. It runs the command
 * in the foreground: the agent starts `brane watch` as a background job,
 * which is what detaches it.
 *
 * The daemon never runs the command itself: a child of the daemon would
 * hold this account's standing over `daemon.sock`, which is why
 * `POST /api/run` is closed to agents.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync, type WriteStream } from "node:fs";
import { dirname } from "node:path";
import { constants as osConstants } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { defineCommand } from "citty";
import {
  daemonRequest,
  resolveDaemonEndpoint,
  sendToDaemon,
  warnIfVersionMismatch,
  type DaemonEndpoint,
} from "../daemon/client.js";
import { parseDuration } from "./memory.js";
import { EXCERPT_LINES, looksLikeError, WATCH_DEADLINE_GRACE_MS, type ExcerptLine, type WatchExcerpt } from "../db/watches.js";

export const WATCH_USAGE = `Usage:
  brane watch [--label <text>] [--until <regex>] [--fail <regex>] [--timeout <duration>] [--into <nid>] -- <command…>
  brane watch list
  brane watch stop <id>
  brane watch log <id> [--grep <regex>]… [-i] [-C|-A|-B <n>] [--head <n> | --tail <n> | --all] [--raw]

Runs <command> and, when it ends, writes one line into your narrative,
which wakes your listen. Start it as a background job and go back to
listen; never sleep-poll for an outside event.

This is not UNIX watch: it never re-runs the command. Give it a command
that blocks until the thing happens (gh run watch --exit-status,
kubectl wait, tail -f with --until), or put the loop inside it:
  brane watch --label deploy -- sh -c 'until <check>; do sleep 5; done'

  --label <text>        names the watch in its line and in the app
  --until <regex>       end at the first output line that matches, and stop the command
  --fail <regex>        the same, but the watch ends failed (exit 1, a red row, the
                        failure quote); a line matching both is a failure.
                        Both are JavaScript regexes, which have no (?i):
                        write [Ff]ail for either case
  --timeout <duration>  stop it after this long (default 1h; e.g. 30m, 2h, 90s)
  --into <nid>          the narrative it wakes; required from the shell, and an
                        agent's watch always lands in its own narrative

Its output is mirrored here, kept whole in ~/.brane/watches/<id>.log, and
its tail is shown beside your conversation in the app.

brane watch log <id> reads that log, running or ended, the way the app
shows it (colours dropped, a progress bar at its final state), one
numbered line each: the numbers its end's line quotes. The last 100 lines
unless told otherwise; --grep (repeatable) keeps matching lines, grep's
way (12: a match, 13- context, -- between runs; -i, -C/-A/-B as grep has
them), and --head / --tail then count matches. --raw is the bytes as
written.

list, stop and log are subcommands: to watch a program of one of those
names, put it after --  (brane watch -- log stream …).`;

export type WatchArgv =
  | { mode: "arm"; label?: string; until?: string; fail?: string; timeoutMs?: number; into?: string; command: string[] }
  | { mode: "list" }
  | { mode: "stop"; id: number }
  | ({ mode: "log"; id: number } & WatchLogOptions)
  | { mode: "help" }
  | { error: string };

/** What `brane watch log` shows of a log. `head` / `tail` count lines, or
 *  with `grep`, matching lines (each with its context); neither, and not
 *  `all`, means the last `DEFAULT_LOG_LINES`. `context` is grep's `-C`;
 *  `before` / `after` (`-B` / `-A`) override it on their side. */
export interface WatchLogOptions {
  grep?: string[];
  ignoreCase?: boolean;
  context?: number;
  before?: number;
  after?: number;
  head?: number;
  tail?: number;
  all?: boolean;
  raw?: boolean;
}

/** What `brane watch log` shows when not told how much. */
export const DEFAULT_LOG_LINES = 100;

const LOG_USAGE =
  "Usage: brane watch log <id> [--grep <regex>]… [-i] [-C|-A|-B <n>] [--head <n> | --tail <n> | --all] [--raw]";

/** Parse what follows `brane watch log`. Grep's spellings, attached
 *  (`-C2`) or not, since those are what an agent reaches for. */
function parseLogArgv(argv: readonly string[]): WatchArgv {
  let id: number | null = null;
  const out: WatchLogOptions = {};
  const count = (name: string, value: string | undefined): number | string => {
    if (value === undefined) return `${name} needs a value`;
    if (!/^\d+$/.test(value)) return `${name} takes a whole number, not ${JSON.stringify(value)}`;
    return Number(value);
  };
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let attached: string | undefined;
    // -C2, -A3, -B1, -efoo: a short option with its value attached.
    const short = arg.match(/^-([ABCe])(.+)$/);
    if (short) {
      arg = `-${short[1]}`;
      attached = short[2];
    }
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const value = () => (attached !== undefined ? attached : eq !== -1 ? arg.slice(eq + 1) : argv[++i]);
    switch (name) {
      case "--grep":
      case "-e": {
        const re = value();
        if (re === undefined || re === "") return { error: `${name} needs a regex` };
        try {
          new RegExp(re);
        } catch (err) {
          return { error: `${name} is not a valid regex: ${err instanceof Error ? err.message : String(err)}` };
        }
        (out.grep ??= []).push(re);
        break;
      }
      case "-E":
      case "--extended-regexp":
        // grep's habit for alternation; a JS regex already is one.
        break;
      case "-i":
      case "--ignore-case":
        out.ignoreCase = true;
        break;
      case "--context":
      case "-C":
      case "--before-context":
      case "-B":
      case "--after-context":
      case "-A":
      case "--head":
      case "--tail": {
        const n = count(name, value());
        if (typeof n === "string") return { error: n };
        if (name === "--head") out.head = n;
        else if (name === "--tail") out.tail = n;
        else if (name === "-B" || name === "--before-context") out.before = n;
        else if (name === "-A" || name === "--after-context") out.after = n;
        else out.context = n;
        break;
      }
      case "--all":
        out.all = true;
        break;
      case "--raw":
        out.raw = true;
        break;
      case "--help":
      case "-h":
        return { mode: "help" };
      case "-n":
        // grep's -n numbers lines, which this always does; head's and
        // tail's -n is a count. Either way, not what it looks like here.
        return { error: "Lines are always numbered; for how many, use --head <n> or --tail <n>" };
      default:
        if (id === null && /^[1-9]\d*$/.test(arg)) id = Number(arg);
        else if (arg.startsWith("-")) return { error: `Unknown option ${name}\n${LOG_USAGE}` };
        else return { error: LOG_USAGE };
    }
  }
  if (id === null) return { error: LOG_USAGE };
  if ([out.head !== undefined, out.tail !== undefined, out.all === true].filter(Boolean).length > 1) {
    return { error: "Give one of --head, --tail and --all" };
  }
  const contextual = out.context !== undefined || out.before !== undefined || out.after !== undefined || out.ignoreCase;
  if (out.raw && (out.grep || contextual)) {
    return { error: "--raw is the log's bytes as written; --grep, -i and -C/-A/-B read it as lines" };
  }
  if (!out.grep && contextual) return { error: "-i and -C/-A/-B qualify --grep; give a --grep <regex> too" };
  return { mode: "log", id, ...out };
}

/** A log as `brane watch log` shows it: each line cleaned as the row's tail
 *  is (`displayLine`) and numbered from 1, the numbers the end event
 *  quotes. With `grep`, only matching lines and their context, in grep's
 *  own form (`12:` a match, `13-` context, `--` between runs); every line
 *  that matches is marked `:`, counted by `head` / `tail` or not. `note`
 *  says what was left out, for stderr; null when nothing was. */
export function renderWatchLog(text: string, opts: WatchLogOptions = {}): { lines: string[]; note: string | null } {
  const raw = text.split("\n");
  if (raw.at(-1) === "") raw.pop();
  const total = raw.length;
  const limit = (n: number): { from: number; to: number } => {
    if (opts.all) return { from: 0, to: n };
    if (opts.head !== undefined) return { from: 0, to: Math.min(n, opts.head) };
    const t = opts.tail ?? DEFAULT_LOG_LINES;
    return { from: Math.max(0, n - t), to: n };
  };
  const more = "--head, --tail, --all or --grep for the rest";
  const span = (from: number, to: number) =>
    from === 0 && to === total ? null : to === from ? `no lines shown of ${total}; ${more}` : `lines ${from + 1}–${to} of ${total}; ${more}`;

  if (opts.raw) {
    const { from, to } = limit(total);
    return { lines: raw.slice(from, to), note: span(from, to) };
  }

  const lines = raw.map(displayLine);
  if (!opts.grep?.length) {
    const { from, to } = limit(total);
    return { lines: lines.slice(from, to).map((l, i) => `${from + i + 1}:${l}`), note: span(from, to) };
  }

  const res = opts.grep.map((g) => new RegExp(g, opts.ignoreCase ? "i" : ""));
  const matches = lines.map((l) => res.some((re) => re.test(l)));
  const hits: number[] = [];
  matches.forEach((m, i) => m && hits.push(i));
  const { from, to } = limit(hits.length);
  const shown = hits.slice(from, to);
  const before = opts.before ?? opts.context ?? 0;
  const after = opts.after ?? opts.context ?? 0;
  const keep = new Set<number>();
  for (const h of shown) for (let i = Math.max(0, h - before); i <= Math.min(total - 1, h + after); i++) keep.add(i);
  const out: string[] = [];
  let prev = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if ((before > 0 || after > 0) && prev >= 0 && i !== prev + 1) out.push("--");
    out.push(`${i + 1}${matches[i] ? ":" : "-"}${lines[i]}`);
    prev = i;
  }
  const note =
    hits.length === 0
      ? `no line of ${total} matches`
      : from === 0 && to === hits.length
        ? null
        : `${shown.length} of ${hits.length} matching lines${shown.length ? (opts.head !== undefined ? " (the first)" : " (the last)") : ""}; --head, --tail or --all for the rest`;
  return { lines: out, note };
}

/** A `--timeout` value: a duration with a unit (`30m`, `2h`), or bare
 *  seconds. */
export function parseTimeout(value: string): number {
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  return parseDuration(value);
}

/** Parse what follows `brane watch`. Pure, so the CLI's surface is pinned
 *  by tests. Flags end at `--` or at the first word that is not one; the
 *  rest is the command, untouched. */
export function parseWatchArgv(argv: readonly string[]): WatchArgv {
  if (argv.length === 0) return { mode: "help" };
  if (argv[0] === "list") return argv.length === 1 ? { mode: "list" } : { error: "brane watch list takes no arguments" };
  if (argv[0] === "stop") {
    if (argv.length !== 2 || !/^[1-9]\d*$/.test(argv[1])) return { error: "Usage: brane watch stop <id>" };
    return { mode: "stop", id: Number(argv[1]) };
  }
  if (argv[0] === "log") return parseLogArgv(argv.slice(1));
  const out: { label?: string; until?: string; fail?: string; timeoutMs?: number; into?: string } = {};
  let i = 0;
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      i++;
      break;
    }
    if (arg === "--help" || arg === "-h") return { mode: "help" };
    if (!arg.startsWith("-")) break;
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (!["--label", "--until", "--fail", "--timeout", "--into"].includes(name)) return { error: `Unknown option ${name}` };
    let value: string;
    if (eq !== -1) value = arg.slice(eq + 1);
    else {
      if (i + 1 >= argv.length) return { error: `${name} needs a value` };
      value = argv[++i];
    }
    switch (name) {
      case "--label":
        out.label = value;
        break;
      case "--until":
      case "--fail":
        // An empty one would be dropped on the way to the daemon, and a
        // watch meant to fail on a line would arm with no check at all.
        if (value === "") return { error: `${name} needs a non-empty regex` };
        try {
          new RegExp(value);
        } catch (err) {
          return { error: `${name} is not a valid regex: ${err instanceof Error ? err.message : String(err)}` };
        }
        out[name === "--until" ? "until" : "fail"] = value;
        break;
      case "--timeout":
        try {
          out.timeoutMs = parseTimeout(value);
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
        if (out.timeoutMs <= 0) return { error: "--timeout must be longer than zero" };
        break;
      case "--into":
        out.into = value;
        break;
    }
  }
  const command = argv.slice(i);
  if (command.length === 0) return { error: "No command to watch: brane watch [options] -- <command…>" };
  return { mode: "arm", ...out, command };
}

/** Lines of output kept for the row's tail, and its size; the daemon caps
 *  what it stores again. */
const TAIL_LINES = 40;
const TAIL_BYTES = 6 * 1024;
/** How often, at most, the tail is sent while output is arriving. */
const TAIL_FLUSH_MS = 1_000;
/** How long the command gets to exit after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 5_000;
/** Pause before re-dialling the stop line after it drops (a daemon
 *  restart): a reconnect, not a poll. */
const HOLD_REDIAL_MS = 2_000;

/** A bounded tail of output lines, the last non-empty one, `--until` and
 *  `--fail`, and the excerpt a failed watch's event quotes. */
export class OutputTail {
  private lines: string[] = [];
  private partial = "";
  last: string | null = null;
  /** Newlines seen: the log's line count so far. A line's number is the
   *  one `brane watch log` gives it, so it counts newlines only: a long
   *  line cut early for the tail keeps the number of the line it is part
   *  of. */
  private newlines = 0;
  /** The last few non-empty lines, a run of the same line as one. */
  private recent: ExcerptLine[] = [];
  private firstError: ExcerptLine | null = null;
  /** Where the log stopped, at its size cap: the lines it holds whole. */
  private logCutAt: number | null = null;

  /** Which of `--until` and `--fail` the first matching line matched, and
   *  that line: what the end quotes as its line, though output that came
   *  after it in the same moment moves `last` on. */
  matchedBy: "until" | "fail" | null = null;
  matchedLine: string | null = null;

  constructor(
    private until: RegExp | null = null,
    private fail: RegExp | null = null,
  ) {}

  /** Feed a chunk; returns the first line that matched `--until` or
   *  `--fail`, if one completed in this chunk (`matchedBy` says which). */
  push(chunk: string): string | null {
    const text = this.partial + chunk;
    const parts = text.split(/\r?\n/);
    this.partial = parts.pop() ?? "";
    let matched: string | null = null;
    // Every line is kept, matched or not: `??=` would skip `add` once
    // something had matched.
    for (const line of parts) {
      const m = this.add(line);
      this.newlines++;
      matched ??= m;
    }
    // A long line with no newline yet is still output worth showing.
    if (this.partial.length > TAIL_BYTES) {
      const m = this.add(this.partial);
      matched ??= m;
      this.partial = "";
    }
    return matched;
  }

  /** The partial last line, as a line: the command has ended. */
  flush(): string | null {
    if (this.partial === "") return null;
    const matched = this.add(this.partial);
    this.partial = "";
    return matched;
  }

  private add(raw: string): string | null {
    const line = displayLine(raw);
    this.lines.push(line);
    if (this.lines.length > TAIL_LINES) this.lines.shift();
    if (line.trim() !== "") {
      this.last = line;
      this.note(line);
    }
    // `--fail` first: a line that matches both is a failure, because a
    // false pass costs more than a false failure.
    const verdict = this.fail?.test(line) ? "fail" : this.until?.test(line) ? "until" : null;
    if (verdict === null) return null;
    if (this.matchedBy === null) {
      this.matchedBy = verdict;
      this.matchedLine = line;
      // The line the agent named as its failure is the first error, not
      // whatever the heuristic guessed earlier.
      if (verdict === "fail" && line.trim() !== "") this.firstError = { n: this.newlines + 1, text: line };
    }
    return line;
  }

  private note(text: string): void {
    const n = this.newlines + 1;
    const prev = this.recent.at(-1);
    if (prev && prev.text === text) prev.repeat = (prev.repeat ?? 1) + 1;
    else {
      this.recent.push({ n, text });
      if (this.recent.length > EXCERPT_LINES) this.recent.shift();
    }
    if (!this.firstError && looksLikeError(text)) this.firstError = { n, text };
  }

  /** The log has stopped at its size cap: a line numbered past what it
   *  holds whole is one `brane watch log` cannot show. */
  logStopped(): void {
    this.logCutAt ??= this.newlines;
  }

  /** What the end event may quote; null when there was no output. */
  excerpt(): WatchExcerpt | null {
    if (this.recent.length === 0) return null;
    return {
      lines: this.recent.map((l) => ({ ...l })),
      ...(this.firstError ? { first_error: { ...this.firstError } } : {}),
      ...(this.logCutAt !== null ? { log_stopped_at: this.logCutAt } : {}),
    };
  }

  text(): string {
    let out = this.lines.join("\n") + (this.partial ? `\n${this.partial}` : "");
    if (Buffer.byteLength(out) > TAIL_BYTES) out = out.slice(-TAIL_BYTES);
    return out;
  }
}

/** ANSI escapes: CSI sequences (colours, cursor moves) and OSC strings
 *  (titles, hyperlinks). */
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** A line as a terminal would leave it: escapes gone, and for a line that
 *  rewrites itself with `\r` (a progress bar), only its final state. */
export function displayLine(raw: string): string {
  const text = raw.replace(ANSI_RE, "");
  if (!text.includes("\r")) return text;
  const states = text.split("\r").filter((seg) => seg.trim() !== "");
  return states.at(-1) ?? "";
}

/** The most of a watch's output its log keeps. Past it the log says so
 *  and stops growing; the tail and the end are unaffected. */
export const MAX_WATCH_LOG_BYTES = 64 * 1024 * 1024;

/** The guardian: a small process per watch that holds a pipe from the
 *  watch's process and, when that pipe closes, stops the command's process
 *  group. The pipe closes however the watch's process ends, `kill -9`
 *  included, so the command never outlives it. It sits in its own process
 *  group, out of reach of whatever kills the watch's. After SIGTERM it
 *  checks, briefly, that the group is gone before any SIGKILL, so it never
 *  signals a group id that has since been reused. */
export const GUARDIAN_SOURCE = `
const pg = Number(process.argv[1]);
const alive = () => { try { process.kill(-pg, 0); return true; } catch { return false; } };
process.stdin.on("data", () => {});
process.stdin.on("end", () => {
  if (!alive()) process.exit(0);
  try { process.kill(-pg, "SIGTERM"); } catch {}
  const started = Date.now();
  const check = setInterval(() => {
    if (!alive()) process.exit(0);
    if (Date.now() - started > 5000) {
      try { process.kill(-pg, "SIGKILL"); } catch {}
      process.exit(0);
    }
  }, 100);
});
`;

/** Start the guardian for a command whose process group is `pgid`. The
 *  caller keeps `stdin` open for as long as the command should live, and
 *  kills the guardian outright once the command has ended. */
export function spawnGuardian(pgid: number): ChildProcess {
  const guardian = spawn(process.execPath, ["-e", GUARDIAN_SOURCE, String(pgid)], {
    stdio: ["pipe", "ignore", "ignore"],
    detached: true,
  });
  guardian.on("error", () => {});
  guardian.stdin?.on("error", () => {});
  guardian.unref();
  return guardian;
}

interface Armed {
  id: number;
  secret: string;
  narrative: string;
  log: string | null;
  deadline_at: number;
  timeout_ms: number;
}

interface EndedAnswer {
  ended?: boolean;
  end?: string | null;
  by?: string | null;
}

/** One request with the watch's secret and nothing else: never the
 *  agent's token, which a revive will have revoked. */
async function watchCall(
  endpoint: DaemonEndpoint,
  armed: Armed,
  route: "output" | "finish" | "hold",
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await sendToDaemon(
    { ...endpoint, token: null },
    `/api/watches/${armed.id}/${route}`,
    {
      method: route === "hold" ? "GET" : "POST",
      headers: {
        "X-Brane-Watch-Secret": armed.secret,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    },
  );
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {}
  return { status: res.status, data };
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function signalNumber(signal: NodeJS.Signals): number {
  return (osConstants.signals as Record<string, number>)[signal] ?? 1;
}

type Finishing = { end: "until" | "fail" | "timeout" | "interrupted" | "stopped"; signal?: string; by?: string | null } | null;

/** Run the watch: arm it, run the command, report its end. Resolves to the
 *  exit code `brane watch` should leave with. */
async function runArmedWatch(argv: Extract<WatchArgv, { mode: "arm" }>): Promise<number> {
  const endpoint = await resolveDaemonEndpoint();
  warnIfVersionMismatch(endpoint);
  const armed = await daemonRequest<Armed>(endpoint, "/api/watches", {
    method: "POST",
    body: {
      command: argv.command,
      ...(argv.label ? { label: argv.label } : {}),
      ...(argv.until ? { until: argv.until } : {}),
      ...(argv.fail ? { fail: argv.fail } : {}),
      ...(argv.timeoutMs ? { timeout_ms: argv.timeoutMs } : {}),
      ...(argv.into ? { into: argv.into } : {}),
    },
  });
  const name = `watch ${armed.id}${argv.label ? ` (${argv.label})` : ""}`;
  const own = process.env.BRANE_NARRATIVE_ID === armed.narrative;
  console.log(
    own
      ? `armed ${name}; return to listen; its end will wake you`
      : `armed ${name} into ${armed.narrative}; its end will wake whoever listens there`,
  );

  let log: WriteStream | null = null;
  let logged = 0;
  if (armed.log) {
    try {
      mkdirSync(dirname(armed.log), { recursive: true, mode: 0o700 });
      log = createWriteStream(armed.log, { flags: "a", mode: 0o600 });
      log.on("error", () => (log = null));
    } catch {
      log = null;
    }
  }

  const tail = new OutputTail(argv.until ? new RegExp(argv.until) : null, argv.fail ? new RegExp(argv.fail) : null);
  let finishing: Finishing = null;
  let endedByDaemon: EndedAnswer | null = null;
  let done = false;
  let child: ChildProcess | undefined;

  const killGroup = (signal: NodeJS.Signals) => {
    if (!child?.pid) return;
    try {
      // Its own process group (detached below), so a pipeline under
      // `sh -c` goes with it.
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {}
    }
  };
  let killTimer: NodeJS.Timeout | null = null;
  const stopCommand = () => {
    killGroup("SIGTERM");
    killTimer ??= setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
    killTimer.unref();
  };

  // The tail, at most once a second while output arrives.
  let dirty = false;
  let flushTimer: NodeJS.Timeout | null = null;
  const sendTail = () => {
    flushTimer = null;
    if (!dirty || done) return;
    dirty = false;
    watchCall(endpoint, armed, "output", { tail: tail.text() })
      .then(({ status, data }) => {
        if (status === 410) onEndedElsewhere(data as EndedAnswer);
      })
      .catch(() => {});
  };
  const markDirty = () => {
    dirty = true;
    flushTimer ??= setTimeout(sendTail, TAIL_FLUSH_MS);
  };

  const onEndedElsewhere = (answer: EndedAnswer) => {
    if (done || endedByDaemon) return;
    endedByDaemon = answer;
    finishing ??= { end: "stopped", by: answer.by ?? null };
    process.stderr.write(`brane watch: ${name} was ${answer.end === "stopped" ? `stopped by ${answer.by ?? "the operator"}` : `ended by the daemon (${answer.end})`}\n`);
    stopCommand();
  };

  const writeLog = (chunk: Buffer) => {
    if (!log) return;
    if (logged + chunk.length > MAX_WATCH_LOG_BYTES) {
      log.write(`\n[brane watch: the log stops here, at ${MAX_WATCH_LOG_BYTES} bytes; the command ran on]\n`);
      tail.logStopped();
      log.end();
      log = null;
      return;
    }
    logged += chunk.length;
    log.write(chunk);
  };
  const decoders = new Map<NodeJS.WriteStream, StringDecoder>();
  const onOutput = (chunk: Buffer, mirror: NodeJS.WriteStream) => {
    mirror.write(chunk);
    writeLog(chunk);
    let decoder = decoders.get(mirror);
    if (!decoder) decoders.set(mirror, (decoder = new StringDecoder("utf8")));
    const matched = tail.push(decoder.write(chunk));
    markDirty();
    if (matched !== null && !finishing) {
      finishing = { end: tail.matchedBy ?? "until" };
      stopCommand();
    }
  };

  // The stop line: held open, answered when the watch is ended by anyone
  // else. Re-dialled if it drops, which a daemon restart does.
  const holdLine = async () => {
    while (!done) {
      try {
        const { status, data } = await watchCall(endpoint, armed, "hold");
        if (done) return;
        if (status === 200 || status === 410) {
          onEndedElsewhere(data as EndedAnswer);
          return;
        }
        if (status === 403 || status === 401) return;
      } catch {}
      await delay(HOLD_REDIAL_MS);
    }
  };

  const timeout = setTimeout(() => {
    if (finishing) return;
    finishing = { end: "timeout" };
    stopCommand();
  }, armed.timeout_ms);
  timeout.unref();

  const onSignal = (signal: NodeJS.Signals) => {
    if (!finishing) finishing = { end: "interrupted", signal };
    stopCommand();
  };
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, onSignal);

  let guardian: ChildProcess | null = null;
  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: string }>((resolve) => {
    try {
      child = spawn(argv.command[0], argv.command.slice(1), { stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (err) {
      resolve({ code: null, signal: null, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    if (child.pid) guardian = spawnGuardian(child.pid);
    child.stdout!.on("data", (c: Buffer) => onOutput(c, process.stdout));
    child.stderr!.on("data", (c: Buffer) => onOutput(c, process.stderr));
    child.once("error", (err) => resolve({ code: null, signal: null, error: err.message }));
    child.once("close", (code, signal) => resolve({ code, signal }));
    void holdLine();
  });
  done = true;
  const endedAt = Date.now();
  // The command has ended: the guardian has nothing left to guard, and must
  // not outlive it holding a group id that may be reused.
  if (guardian) {
    try {
      (guardian as ChildProcess).kill("SIGKILL");
    } catch {}
  }
  clearTimeout(timeout);
  if (killTimer) clearTimeout(killTimer);
  if (flushTimer) clearTimeout(flushTimer);
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(s, onSignal);
  const flushed = tail.flush();
  if (flushed !== null && !finishing) {
    finishing = { end: tail.matchedBy ?? "until" };
  }
  await new Promise<void>((r) => (log ? log.end(r) : r()));

  // Exit codes as timeout(1) and the shell have them.
  let exitCode: number;
  let report: Record<string, unknown>;
  const f = finishing as Finishing;
  if (outcome.error) {
    exitCode = 127;
    report = { end: "error", last_line: outcome.error };
  } else if (f?.end === "until") {
    exitCode = 0;
    report = { end: "until", last_line: tail.matchedLine ?? tail.last };
  } else if (f?.end === "fail") {
    exitCode = 1;
    report = { end: "fail", last_line: tail.matchedLine ?? tail.last };
  } else if (f?.end === "timeout") {
    exitCode = 124;
    report = { end: "timeout", last_line: tail.last };
  } else if (f?.end === "interrupted") {
    exitCode = 128 + signalNumber((f.signal as NodeJS.Signals) ?? "SIGTERM");
    report = { end: "interrupted", signal: f.signal, last_line: tail.last };
  } else if (f?.end === "stopped") {
    exitCode = 143;
    report = { end: "interrupted", signal: "SIGTERM", last_line: tail.last };
  } else {
    exitCode = outcome.code ?? 128 + signalNumber(outcome.signal ?? "SIGTERM");
    report = { end: "exit", exit_code: outcome.code, signal: outcome.signal, last_line: tail.last };
  }

  if (!endedByDaemon) {
    // The end is the one report that must land: it is what wakes the
    // agent. Retried while the daemon is away or failing (a stop and start,
    // a crash), for as long as it could still matter: until the daemon
    // would end the watch itself, at its deadline and grace. Giving up
    // sooner would have the daemon report a clean exit as a timeout.
    const giveUpAt = armed.deadline_at + WATCH_DEADLINE_GRACE_MS;
    for (let attempt = 0; ; attempt++) {
      let failure: string;
      try {
        const excerpt = tail.excerpt();
        const { status, data } = await watchCall(endpoint, armed, "finish", {
          ...report,
          ended_at: endedAt,
          tail: tail.text(),
          ...(excerpt ? { excerpt } : {}),
        });
        if (status === 200) {
          process.stderr.write(`brane watch: ${name} ended (${report.end}${report.exit_code !== undefined && report.exit_code !== null ? ` ${report.exit_code}` : ""}); its line is in ${armed.narrative}\n`);
          break;
        }
        if (status === 410) break;
        failure = `${status}: ${data.error ?? ""}`;
        if (status < 500) {
          process.stderr.write(`brane watch: reporting the end was refused (${failure})\n`);
          break;
        }
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      }
      const wait = Math.min(1000 * 2 ** attempt, 15_000);
      if (Date.now() + wait > giveUpAt) {
        process.stderr.write(`brane watch: could not report the end (${failure}); the daemon will end ${name} at its deadline\n`);
        break;
      }
      if (attempt === 0) process.stderr.write(`brane watch: reporting the end failed (${failure}); retrying until the deadline\n`);
      await delay(wait);
    }
  }
  return exitCode;
}

interface WatchListing {
  running: Array<Record<string, unknown>>;
  recent: Array<Record<string, unknown>>;
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export function formatWatchListing(listing: WatchListing): string {
  const lines: string[] = [];
  const name = (w: Record<string, unknown>) => `${w.id}${w.label ? ` (${w.label})` : ""}`;
  if (listing.running.length === 0) lines.push("No watches running.");
  else {
    lines.push("Running:");
    for (const w of listing.running) {
      lines.push(`  ${name(w)}  ${w.narrative}  for ${ago(w.armed_at as number)}  ${w.command}`);
    }
  }
  if (listing.recent.length > 0) {
    lines.push("Recently ended:");
    for (const w of listing.recent) {
      const how = w.end === "exit" && w.exit_code !== undefined ? `exit ${w.exit_code}` : String(w.end);
      lines.push(`  ${name(w)}  ${w.event ?? w.narrative}  ${how}  ${w.command}`);
    }
  }
  return lines.join("\n");
}

export const watchCommand = defineCommand({
  meta: {
    name: "watch",
    description: "Run a command and wake your listen when it ends (not UNIX watch: it never re-runs it)",
  },
  async run({ rawArgs }) {
    const parsed = parseWatchArgv(rawArgs);
    if ("error" in parsed) {
      console.error(parsed.error);
      console.error(WATCH_USAGE);
      process.exit(2);
    }
    try {
      switch (parsed.mode) {
        case "help":
          console.log(WATCH_USAGE);
          return;
        case "list": {
          const endpoint = await resolveDaemonEndpoint();
          warnIfVersionMismatch(endpoint);
          console.log(formatWatchListing(await daemonRequest<WatchListing>(endpoint, "/api/watches")));
          return;
        }
        case "stop": {
          const endpoint = await resolveDaemonEndpoint();
          warnIfVersionMismatch(endpoint);
          const result = await daemonRequest<{ watch: Record<string, unknown> }>(endpoint, `/api/watches/${parsed.id}/stop`, {
            method: "POST",
            body: {},
          });
          console.log(`Stopped watch ${parsed.id}${result.watch.event ? `; its line is ${result.watch.event}` : ""}`);
          return;
        }
        case "log": {
          const endpoint = await resolveDaemonEndpoint();
          warnIfVersionMismatch(endpoint);
          const { watch } = await daemonRequest<{ watch: Record<string, unknown> }>(endpoint, `/api/watches/${parsed.id}`);
          const path = typeof watch.log === "string" ? watch.log : null;
          let text: string;
          try {
            if (!path) throw new Error("it has no log");
            text = readFileSync(path, "utf-8");
          } catch (err) {
            const why = (err as NodeJS.ErrnoException).code === "ENOENT" ? "nothing was written to it" : err instanceof Error ? err.message : String(err);
            console.error(`brane watch: no log for watch ${parsed.id}${path ? ` at ${path}` : ""}: ${why}`);
            process.exit(1);
          }
          const { lines, note } = renderWatchLog(text, parsed);
          if (lines.length > 0) process.stdout.write(lines.join("\n") + "\n");
          const running = watch.ended_at === undefined ? "watch still running; " : "";
          if (note || running) console.error(`brane watch: ${running}${note ?? `all of ${path}`}`);
          return;
        }
        case "arm":
          process.exit(await runArmedWatch(parsed));
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  },
});
